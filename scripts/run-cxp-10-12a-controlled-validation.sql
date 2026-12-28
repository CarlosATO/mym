-- CxP-10.12A: Validación transaccional en sesión única controlada (migración + pruebas + ROLLBACK obligatorio)
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

\i supabase/migrations/20261209120000_cxp_manual_due_date_all_pending.sql

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor_id uuid;
    v_inv_count_before integer;
    v_inv_count_after integer;
    v_total_inv_before integer;
    v_total_inv_after integer;
    v_res jsonb;
    v_pending_due date;
    v_audit_count integer;
    v_excel_balance numeric(18,2);

    v_unclassified_bsale_id bigint;
    v_unclassified_rut text;
    v_unclassified_folio text;
    v_unclassified_emission date;

    v_rec_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_rec_target_due date;

    v_sched_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_sched_count_before integer;
    v_sched_sum_before numeric(18,2);
    v_sched_count_after integer;
    v_sched_sum_after numeric(18,2);
    v_rejected boolean := false;
BEGIN
    -- Seleccionar un actor real autorizado para CxP (sin modificar permisos).
    SELECT u.id INTO v_actor_id
    FROM auth.users u
    WHERE cuentas_por_pagar.can_access(v_company_id) IS NOT NULL
    ORDER BY u.created_at ASC
    LIMIT 1;

    -- Simular sesión autenticada para auth.uid() dentro de la transacción.
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'No se encontró usuario en auth.users para simular sesión.';
    END IF;

    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor_id::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_actor_id::text, true);

    IF NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        -- Buscar un usuario que sí tenga can_access = true
        SELECT u.id INTO v_actor_id
        FROM auth.users u
        WHERE EXISTS (
            SELECT 1 FROM public.user_company_roles r
            WHERE r.user_id = u.id AND r.company_id = v_company_id
        )
        LIMIT 1;
        IF v_actor_id IS NOT NULL THEN
            PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor_id::text, 'role', 'authenticated')::text, true);
            PERFORM set_config('request.jwt.claim.sub', v_actor_id::text, true);
        END IF;
    END IF;

    SELECT count(*) INTO v_total_inv_before FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;

    -- CASO 1: FA 5246, Distribuidora Mercosur, Bsale ID 9219 (Excel pendiente sin fila en invoices)
    SELECT count(*) INTO v_inv_count_before
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND document_folio = '5246';
    IF v_inv_count_before <> 0 THEN
        RAISE EXCEPTION 'Precondición fallida: FA 5246 ya tiene % filas en invoices', v_inv_count_before;
    END IF;

    SELECT pending_balance_clp INTO v_excel_balance
    FROM cuentas_por_pagar.historical_pending_excel_records
    WHERE company_id = v_company_id AND document_folio = '5246'
    LIMIT 1;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_candidate_id => NULL,
        p_invoice_id => NULL,
        p_bsale_document_id => 9219,
        p_due_date => '2026-09-15'::date
    );
    RESET ROLE;

    IF (v_res ->> 'invoice_id') IS NOT NULL THEN
        RAISE EXCEPTION 'FALLO SEGURIDAD: FA 5246 creó o devolvió invoice_id (%)', v_res ->> 'invoice_id';
    END IF;

    SELECT count(*) INTO v_inv_count_after
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND document_folio = '5246';
    IF v_inv_count_after <> 0 THEN
        RAISE EXCEPTION 'FALLO SEGURIDAD: FA 5246 insertó obligación en invoices';
    END IF;

    SELECT d.due_date INTO v_pending_due
    FROM cuentas_por_pagar.pending_due_dates d
    WHERE d.company_id = v_company_id AND d.document_folio = '5246' AND d.document_type = 'FA';
    IF v_pending_due IS DISTINCT FROM '2026-09-15'::date THEN
        RAISE EXCEPTION 'FALLO: pending_due_dates para FA 5246 tiene % en vez de 2026-09-15', v_pending_due;
    END IF;

    SELECT count(*) INTO v_audit_count
    FROM cuentas_por_pagar.due_date_audit a
    WHERE a.company_id = v_company_id AND a.document_folio = '5246' AND a.new_due_date = '2026-09-15'::date AND a.source = 'MANUAL';
    IF v_audit_count < 1 THEN
        RAISE EXCEPTION 'FALLO: No se registró auditoría MANUAL para FA 5246';
    END IF;

    -- Verificar rechazo fecha anterior a emisión (2026-08-07)
    BEGIN
        PERFORM set_config('role', 'authenticated', true);
        PERFORM public.cxp_set_due_date(p_bsale_document_id => 9219, p_due_date => '2026-08-06'::date);
    EXCEPTION WHEN OTHERS THEN
        v_rejected := true;
    END;
    RESET ROLE;
    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FALLO: Permitió vencimiento anterior a la emisión en FA 5246';
    END IF;

    RAISE NOTICE 'PASS Caso 1 (FA 5246 Excel pendiente): 0 filas nuevas en invoices, pending_due_dates=2026-09-15, audit=%, saldo Excel=%', v_audit_count, v_excel_balance;

    -- CASO 2: Factura sin clasificar (Bsale SII 33/34 sin fila en invoices ni en historical_pending_excel_records)
    SELECT d.bsale_document_id,
           d.issuer_rut_normalized,
           regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1'),
           d.emission_date
    INTO v_unclassified_bsale_id, v_unclassified_rut, v_unclassified_folio, v_unclassified_emission
    FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = v_company_id
      AND d.code_sii IN ('33', '34')
      AND coalesce(d.canceled, 0) = 0
      AND d.emission_date IS NOT NULL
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
    ORDER BY d.emission_date DESC
    LIMIT 1;

    IF v_unclassified_bsale_id IS NULL THEN
        RAISE EXCEPTION 'No se encontró factura sin clasificar para Caso 2';
    END IF;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_bsale_document_id => v_unclassified_bsale_id,
        p_due_date => v_unclassified_emission + 30
    );
    RESET ROLE;

    SELECT count(*) INTO v_total_inv_after FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;
    IF v_total_inv_after <> v_total_inv_before THEN
        RAISE EXCEPTION 'FALLO SEGURIDAD: Caso 2 creó fila en invoices (% vs %)', v_total_inv_before, v_total_inv_after;
    END IF;

    SELECT d.due_date INTO v_pending_due
    FROM cuentas_por_pagar.pending_due_dates d
    WHERE d.company_id = v_company_id AND d.issuer_rut = v_unclassified_rut AND d.document_folio = v_unclassified_folio;
    IF v_pending_due IS DISTINCT FROM v_unclassified_emission + 30 THEN
        RAISE EXCEPTION 'FALLO: pending_due_dates no guardó fecha para factura sin clasificar';
    END IF;

    RAISE NOTICE 'PASS Caso 2 (Sin clasificar Bsale % / FA %): 0 filas nuevas en invoices, pending_due_dates=%', v_unclassified_bsale_id, v_unclassified_folio, v_pending_due;

    -- CASO 3: Factura reconocida (sin programación) - confirmar/editar fecha preservando estado y saldos
    SELECT i.* INTO v_rec_inv
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND i.validation_status = 'VALIDATED'
      AND NOT EXISTS (
          SELECT 1 FROM cuentas_por_pagar.invoice_payment_schedules s
          WHERE s.invoice_id = i.id AND s.company_id = v_company_id
      )
    ORDER BY i.created_at DESC
    LIMIT 1;

    IF v_rec_inv.id IS NULL THEN
        RAISE EXCEPTION 'No se encontró factura reconocida para Caso 3';
    END IF;

    v_rec_target_due := coalesce(v_rec_inv.due_date, v_rec_inv.issue_date + 20);
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_invoice_id => v_rec_inv.id,
        p_due_date => v_rec_target_due
    );
    RESET ROLE;

    PERFORM 1 FROM cuentas_por_pagar.invoices i
    WHERE i.id = v_rec_inv.id
      AND i.due_date = v_rec_target_due
      AND i.validation_status = v_rec_inv.validation_status
      AND i.total_amount = v_rec_inv.total_amount;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'FALLO: Caso 3 alteró validation_status o total_amount o no guardó due_date';
    END IF;

    RAISE NOTICE 'PASS Caso 3 (Reconocida %): due_date=%, validation_status=%, total_amount=% intactos', v_rec_inv.id, v_rec_target_due, v_rec_inv.validation_status, v_rec_inv.total_amount;

    -- CASO 4: Factura programada - conservar todas sus programaciones y montos
    SELECT i.* INTO v_sched_inv
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND EXISTS (
          SELECT 1 FROM cuentas_por_pagar.invoice_payment_schedules s
          WHERE s.invoice_id = i.id AND s.company_id = v_company_id AND s.status = 'ACTIVE'
      )
    ORDER BY i.created_at DESC
    LIMIT 1;

    IF v_sched_inv.id IS NULL THEN
        RAISE EXCEPTION 'No se encontró factura programada para Caso 4';
    END IF;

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
        RAISE EXCEPTION 'FALLO: Caso 4 alteró programaciones (% -> %, % -> %)', v_sched_count_before, v_sched_count_after, v_sched_sum_before, v_sched_sum_after;
    END IF;

    RAISE NOTICE 'PASS Caso 4 (Programada %): programaciones=% (monto=%) intactas tras editar due_date', v_sched_inv.id, v_sched_count_after, v_sched_sum_after;
END;
$$;

ROLLBACK;

-- Verificación post-ROLLBACK: 0 registros residuales de prueba en pending_due_dates / due_date_audit para FA 5246
SELECT
    (SELECT count(*) FROM cuentas_por_pagar.invoices WHERE document_folio = '5246') AS invoices_5246,
    (SELECT count(*) FROM cuentas_por_pagar.pending_due_dates WHERE document_folio = '5246') AS pending_due_5246,
    (SELECT count(*) FROM cuentas_por_pagar.due_date_audit WHERE document_folio = '5246') AS audit_5246,
    (SELECT pg_get_function_identity_arguments(p.oid)
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'cxp_set_due_date') AS cxp_set_due_date_args_after_rollback;
