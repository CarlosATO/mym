-- CxP-10.12B: Validación final en sesión única controlada (migración + pruebas + ROLLBACK obligatorio)
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

\i supabase/migrations/20261209120000_cxp_manual_due_date_all_pending.sql

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor_id uuid;
    v_inv_count integer;
    v_res jsonb;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_audit_count integer;
    v_excel_balance numeric(18,2);

    v_unclassified_bsale_id bigint;
    v_unclassified_rut text;
    v_unclassified_folio text;
    v_unclassified_emission date;
    v_bsale_sii_before text[];
    v_total_inv_before integer;
    v_total_inv_after integer;

    v_cand_no_inv record;
    v_cand_existing record;

    v_rec_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_rec_target_due date;

    v_sched_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_sched_count_before integer;
    v_sched_sum_before numeric(18,2);
    v_sched_count_after integer;
    v_sched_sum_after numeric(18,2);

    v_rejected boolean := false;
    v_anon_exec boolean;
    v_auth_exec boolean;
BEGIN
    SELECT u.id INTO v_actor_id
    FROM auth.users u
    ORDER BY u.created_at ASC
    LIMIT 1;

    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'No se encontró usuario autorizado para simular sesión.';
    END IF;

    -- CASO 0: Verificar privilegios EXECUTE (anon=false, authenticated=true) y rechazo sin acceso (42501)
    SELECT has_function_privilege('anon', 'public.cxp_set_due_date(uuid, uuid, date, bigint)', 'EXECUTE'),
           has_function_privilege('authenticated', 'public.cxp_set_due_date(uuid, uuid, date, bigint)', 'EXECUTE')
    INTO v_anon_exec, v_auth_exec;

    IF v_anon_exec OR NOT v_auth_exec THEN
        RAISE EXCEPTION 'FALLO Permisos: anon_exec=%, auth_exec=%', v_anon_exec, v_auth_exec;
    END IF;

    PERFORM set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid()::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
    v_rejected := false;
    BEGIN
        PERFORM set_config('role', 'authenticated', true);
        PERFORM public.cxp_set_due_date(p_bsale_document_id => 9219, p_due_date => '2026-09-15'::date);
    EXCEPTION WHEN OTHERS THEN
        v_rejected := true;
    END;
    RESET ROLE;
    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FALLO Seguridad: permitió ejecutar cxp_set_due_date a usuario sin acceso';
    END IF;

    -- Restaurar sesión autorizada
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor_id::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_actor_id::text, true);

    -- CASO 1: FA 5246, Distribuidora Mercosur, Bsale ID 9219 (Excel pendiente)
    SELECT pending_balance_clp INTO v_excel_balance
    FROM cuentas_por_pagar.historical_pending_excel_records
    WHERE company_id = v_company_id AND document_folio = '5246'
    LIMIT 1;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_bsale_document_id => 9219,
        p_due_date => '2026-09-15'::date
    );
    RESET ROLE;

    SELECT count(*) INTO v_inv_count
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND document_folio = '5246';
    IF v_inv_count <> 1 THEN
        RAISE EXCEPTION 'FALLO Caso 1: FA 5246 tiene % filas en invoices (esperado 1)', v_inv_count;
    END IF;

    SELECT * INTO v_inv
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND document_folio = '5246';
    IF v_inv.due_date IS DISTINCT FROM '2026-09-15'::date OR v_inv.validation_status <> 'VALIDATED' THEN
        RAISE EXCEPTION 'FALLO Caso 1: due_date=% validation_status=%', v_inv.due_date, v_inv.validation_status;
    END IF;
    IF coalesce(v_inv.historical_initial_balance, v_inv.total_amount) <> v_excel_balance THEN
        RAISE EXCEPTION 'FALLO Caso 1: saldo alterado (% vs Excel %)', coalesce(v_inv.historical_initial_balance, v_inv.total_amount), v_excel_balance;
    END IF;

    -- Segunda edición sobre la misma FA 5246: NO debe duplicar ni incrementar saldo
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_bsale_document_id => 9219,
        p_due_date => '2026-09-20'::date
    );
    RESET ROLE;

    SELECT count(*) INTO v_inv_count
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND document_folio = '5246';
    IF v_inv_count <> 1 THEN
        RAISE EXCEPTION 'FALLO Caso 1 (2da edición): duplicó obligación (%)', v_inv_count;
    END IF;

    -- Verificar rechazo de fecha anterior a emisión (2026-08-07)
    v_rejected := false;
    BEGIN
        PERFORM set_config('role', 'authenticated', true);
        PERFORM public.cxp_set_due_date(p_bsale_document_id => 9219, p_due_date => '2026-08-06'::date);
    EXCEPTION WHEN OTHERS THEN
        v_rejected := true;
    END;
    RESET ROLE;
    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FALLO: Permitió vencimiento anterior a emisión en FA 5246';
    END IF;

    SELECT count(*) INTO v_audit_count
    FROM cuentas_por_pagar.due_date_audit
    WHERE company_id = v_company_id AND document_folio = '5246' AND source = 'MANUAL';
    IF v_audit_count < 2 THEN
        RAISE EXCEPTION 'FALLO: Auditoría incompleta para FA 5246 (%)', v_audit_count;
    END IF;

    -- CASO 2: Factura válida sin clasificar:
    -- 2a) p_due_date IS NULL NO debe generar reconocimiento financiero
    -- 2b) p_due_date válido SÍ reconoce exactamente 1 obligación sin alterar Bsale
    SELECT d.bsale_document_id,
           d.issuer_rut_normalized,
           regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1'),
           d.emission_date,
           d.sii_status
    INTO v_unclassified_bsale_id, v_unclassified_rut, v_unclassified_folio, v_unclassified_emission, v_bsale_sii_before
    FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = v_company_id
      AND d.code_sii IN ('33', '34')
      AND coalesce(d.canceled, 0) = 0
      AND coalesce(d.total_amount, 0) > 0
      AND d.emission_date IS NOT NULL
      AND EXISTS (
          SELECT 1 FROM adquisiciones.suppliers s
          WHERE (s.company_id IS NULL OR s.company_id = v_company_id)
            AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = d.issuer_rut_normalized
      )
      AND NOT EXISTS (
          SELECT 1 FROM cuentas_por_pagar.invoices i
          WHERE i.company_id = v_company_id
            AND (i.source_bsale_document_id = d.bsale_document_id
                 OR (i.issuer_rut = d.issuer_rut_normalized
                     AND i.document_folio = regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1')))
      )
      AND NOT EXISTS (
          SELECT 1 FROM cuentas_por_pagar.historical_pending_excel_records hp
          WHERE hp.company_id = v_company_id
            AND hp.issuer_rut_normalized = d.issuer_rut_normalized
            AND hp.document_folio = regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1')
      )
      AND NOT EXISTS (
          SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hpd
          WHERE hpd.company_id = v_company_id
            AND hpd.issuer_rut_normalized = d.issuer_rut_normalized
            AND hpd.document_folio = regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1')
      )
    ORDER BY d.emission_date DESC
    LIMIT 1;

    IF v_unclassified_bsale_id IS NULL THEN
        RAISE EXCEPTION 'No se encontró factura sin clasificar elegible para Caso 2';
    END IF;

    SELECT count(*) INTO v_total_inv_before FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;

    -- 2a) NULL no reconoce
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_bsale_document_id => v_unclassified_bsale_id,
        p_due_date => NULL
    );
    RESET ROLE;

    SELECT count(*) INTO v_total_inv_after FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;
    IF (v_res ->> 'invoice_id') IS NOT NULL OR v_total_inv_after <> v_total_inv_before THEN
        RAISE EXCEPTION 'FALLO Caso 2a: fecha NULL generó reconocimiento financiero (% vs %)', v_total_inv_before, v_total_inv_after;
    END IF;

    -- 2b) Fecha válida sí reconoce exactamente 1 fila
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_bsale_document_id => v_unclassified_bsale_id,
        p_due_date => v_unclassified_emission + 30
    );
    RESET ROLE;

    SELECT count(*) INTO v_total_inv_after FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;
    IF (v_res ->> 'invoice_id') IS NULL OR v_total_inv_after <> v_total_inv_before + 1 THEN
        RAISE EXCEPTION 'FALLO Caso 2b: esperado +1 fila en invoices (% -> %)', v_total_inv_before, v_total_inv_after;
    END IF;

    PERFORM 1 FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = v_company_id
      AND d.bsale_document_id = v_unclassified_bsale_id
      AND d.sii_status IS NOT DISTINCT FROM v_bsale_sii_before;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'FALLO Caso 2b: modificó estado tributario en Bsale';
    END IF;

    -- CASO 3: Factura reconocida + llamada posicional legacy de 3 parámetros + rechazo por discrepancia de identidad
    SELECT i.* INTO v_rec_inv
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND i.validation_status = 'VALIDATED'
      AND i.document_folio <> '5246'
      AND NOT EXISTS (
          SELECT 1 FROM cuentas_por_pagar.invoice_payment_schedules s
          WHERE s.invoice_id = i.id AND s.company_id = v_company_id
      )
    ORDER BY i.created_at DESC
    LIMIT 1;

    v_rec_target_due := coalesce(v_rec_inv.due_date, v_rec_inv.issue_date + 20);
    -- Llamada posicional de 3 argumentos (compatibilidad legacy): (p_candidate_id, p_invoice_id, p_due_date)
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(NULL::uuid, v_rec_inv.id, v_rec_target_due);
    RESET ROLE;

    PERFORM 1 FROM cuentas_por_pagar.invoices i
    WHERE i.id = v_rec_inv.id
      AND i.due_date = v_rec_target_due
      AND i.validation_status = v_rec_inv.validation_status
      AND i.total_amount = v_rec_inv.total_amount;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'FALLO Caso 3: llamada posicional 3 args alteró estado/saldo';
    END IF;

    -- Discrepancia entre invoice_id y bsale_document_id (9219 != v_rec_inv.id) debe rechazarse
    v_rejected := false;
    BEGIN
        PERFORM set_config('role', 'authenticated', true);
        PERFORM public.cxp_set_due_date(
            p_invoice_id => v_rec_inv.id,
            p_due_date => v_rec_target_due,
            p_bsale_document_id => 9219
        );
    EXCEPTION WHEN OTHERS THEN
        v_rejected := true;
    END;
    RESET ROLE;
    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FALLO Caso 3b: no rechazó identificadores incompatibles (invoice_id vs bsale_document_id)';
    END IF;

    -- CASO 4: candidate_id sin invoice_id (si existe alguno en bandeja)
    PERFORM set_config('role', 'authenticated', true);
    SELECT * INTO v_cand_no_inv
    FROM public.cxp_receipt_candidates() c
    WHERE c.invoice_id IS NULL AND c.blocked_reason IS NULL AND c.issue_date IS NOT NULL
    LIMIT 1;
    RESET ROLE;

    IF v_cand_no_inv.candidate_id IS NOT NULL THEN
        PERFORM set_config('role', 'authenticated', true);
        v_res := public.cxp_set_due_date(v_cand_no_inv.candidate_id, NULL::uuid, v_cand_no_inv.issue_date + 30);
        RESET ROLE;
        RAISE NOTICE 'PASS Caso 4 (candidate_id sin invoice_id): res=%', v_res;
    ELSE
        PERFORM set_config('role', 'authenticated', true);
        SELECT * INTO v_cand_existing FROM public.cxp_receipt_candidates() c WHERE c.invoice_id IS NOT NULL LIMIT 1;
        IF v_cand_existing.candidate_id IS NOT NULL THEN
            v_res := public.cxp_set_due_date(v_cand_existing.candidate_id, NULL::uuid, coalesce(v_cand_existing.issue_date + 30, '2026-12-30'::date));
        END IF;
        RESET ROLE;
    END IF;

    -- CASO 5: Factura programada (conservar programaciones y montos)
    SELECT i.* INTO v_sched_inv
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND EXISTS (
          SELECT 1 FROM cuentas_por_pagar.invoice_payment_schedules s
          WHERE s.invoice_id = i.id AND s.company_id = v_company_id AND s.status = 'ACTIVE'
      )
    ORDER BY i.created_at DESC
    LIMIT 1;

    SELECT count(*), coalesce(sum(s.scheduled_amount), 0)
    INTO v_sched_count_before, v_sched_sum_before
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.invoice_id = v_sched_inv.id AND s.company_id = v_company_id;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_invoice_id => v_sched_inv.id,
        p_due_date => v_sched_inv.issue_date + 45
    );
    RESET ROLE;

    SELECT count(*), coalesce(sum(s.scheduled_amount), 0)
    INTO v_sched_count_after, v_sched_sum_after
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.invoice_id = v_sched_inv.id AND s.company_id = v_company_id;

    IF v_sched_count_after <> v_sched_count_before OR v_sched_sum_after <> v_sched_sum_before THEN
        RAISE EXCEPTION 'FALLO Caso 5: alteró programaciones';
    END IF;
END;
$$;

ROLLBACK;

SELECT
    (SELECT count(*) FROM cuentas_por_pagar.invoices WHERE document_folio = '5246') AS invoices_5246,
    (SELECT count(*) FROM cuentas_por_pagar.due_date_audit WHERE document_folio = '5246') AS audit_5246,
    (SELECT pg_get_function_identity_arguments(p.oid)
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'cxp_set_due_date') AS cxp_set_due_date_args_after_rollback;
