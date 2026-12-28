-- CxP-10.17: Validación controlada en PostgreSQL remoto (ROLLBACK obligatorio)
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

\i supabase/migrations/20261209140000_cxp_manual_recognize_obligations.sql

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor_id uuid;
    v_bsale_ids bigint[];
    v_existing_inv_bsale_id bigint;
    v_res jsonb;
    v_inv_count_before integer;
    v_inv_count_after integer;
    v_pay_count_before integer;
    v_pay_count_after integer;
    v_sched_count_before integer;
    v_sched_count_after integer;
    v_audit_count integer;
    v_anon_exec boolean;
    v_auth_exec boolean;
    v_sqlstate text;
    v_res_repeat jsonb;
    v_audit_count_repeat integer;
BEGIN
    SELECT u.id INTO v_actor_id FROM auth.users u ORDER BY u.created_at ASC LIMIT 1;

    -- 1. Verificar permisos
    SELECT has_function_privilege('anon', 'public.cxp_recognize_manual_obligations(bigint[])', 'EXECUTE'),
           has_function_privilege('authenticated', 'public.cxp_recognize_manual_obligations(bigint[])', 'EXECUTE')
    INTO v_anon_exec, v_auth_exec;

    IF v_anon_exec OR NOT v_auth_exec THEN
        RAISE EXCEPTION 'FALLO Permisos: anon=%, auth=%', v_anon_exec, v_auth_exec;
    END IF;

    -- Usuario sin acceso debe ser rechazado específicamente con SQLSTATE 42501
    PERFORM set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid()::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
    v_sqlstate := NULL;
    BEGIN
        PERFORM set_config('role', 'authenticated', true);
        PERFORM public.cxp_recognize_manual_obligations(ARRAY[9219]::bigint[]);
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    END;
    RESET ROLE;
    IF v_sqlstate IS DISTINCT FROM '42501' THEN
        RAISE EXCEPTION 'FALLO Seguridad: esperado SQLSTATE 42501, obtenido %', v_sqlstate;
    END IF;

    -- Restaurar sesión autorizada
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor_id::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_actor_id::text, true);

    -- 2. Seleccionar hasta 2 facturas válidas sin clasificar (de distintos proveedores si hay)
    SELECT array_agg(sub.bsale_document_id)
    INTO v_bsale_ids
    FROM (
        SELECT DISTINCT ON (d.issuer_rut_normalized) d.bsale_document_id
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
              SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hpd
              WHERE hpd.company_id = v_company_id
                AND hpd.issuer_rut_normalized = d.issuer_rut_normalized
                AND hpd.document_folio = regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1')
          )
        ORDER BY d.issuer_rut_normalized, d.emission_date DESC
        LIMIT 2
    ) sub;

    IF v_bsale_ids IS NULL OR array_length(v_bsale_ids, 1) < 1 THEN
        RAISE EXCEPTION 'No se encontraron facturas sin clasificar para prueba';
    END IF;

    -- Obtener también 1 factura ya reconocida para probar idempotencia / no duplicación
    SELECT i.source_bsale_document_id INTO v_existing_inv_bsale_id
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND i.validation_status = 'VALIDATED'
      AND i.source_bsale_document_id IS NOT NULL
    LIMIT 1;

    SELECT count(*) INTO v_inv_count_before FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;
    SELECT count(*) INTO v_pay_count_before FROM cuentas_por_pagar.invoice_payments WHERE company_id = v_company_id;
    SELECT count(*) INTO v_sched_count_before FROM cuentas_por_pagar.invoice_payment_schedules WHERE company_id = v_company_id;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_recognize_manual_obligations(
        CASE WHEN v_existing_inv_bsale_id IS NOT NULL
             THEN v_bsale_ids || ARRAY[v_existing_inv_bsale_id]
             ELSE v_bsale_ids END
    );
    RESET ROLE;

    SELECT count(*) INTO v_inv_count_after FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id;
    SELECT count(*) INTO v_pay_count_after FROM cuentas_por_pagar.invoice_payments WHERE company_id = v_company_id;
    SELECT count(*) INTO v_sched_count_after FROM cuentas_por_pagar.invoice_payment_schedules WHERE company_id = v_company_id;

    IF v_inv_count_after <> v_inv_count_before + array_length(v_bsale_ids, 1) THEN
        RAISE EXCEPTION 'FALLO: Esperado +% filas en invoices (% -> %)', array_length(v_bsale_ids, 1), v_inv_count_before, v_inv_count_after;
    END IF;

    IF v_pay_count_after <> v_pay_count_before OR v_sched_count_after <> v_sched_count_before THEN
        RAISE EXCEPTION 'FALLO: Creó pagos o programaciones inesperadamente';
    END IF;

    SELECT count(*) INTO v_audit_count
    FROM cuentas_por_pagar.auto_recognition_events
    WHERE company_id = v_company_id
      AND trigger_source = 'MANUAL_RECOGNITION'
      AND outcome = 'RECOGNIZED'
      AND (evidence ->> 'actor_id')::uuid = v_actor_id;

    IF v_audit_count <> array_length(v_bsale_ids, 1) THEN
        RAISE EXCEPTION 'FALLO Auditoría: eventos MANUAL_RECOGNITION=% (esperado %)', v_audit_count, array_length(v_bsale_ids, 1);
    END IF;

    -- 3. Repetir reconocimiento sobre las mismas facturas: NO debe duplicar obligaciones ni eventos
    PERFORM set_config('role', 'authenticated', true);
    v_res_repeat := public.cxp_recognize_manual_obligations(v_bsale_ids);
    RESET ROLE;

    IF (v_res_repeat ->> 'recognized_count')::integer <> 0
       OR (v_res_repeat ->> 'already_recognized_count')::integer <> array_length(v_bsale_ids, 1) THEN
        RAISE EXCEPTION 'FALLO Idempotencia: res_repeat=%', v_res_repeat;
    END IF;

    SELECT count(*) INTO v_audit_count_repeat
    FROM cuentas_por_pagar.auto_recognition_events
    WHERE company_id = v_company_id
      AND trigger_source = 'MANUAL_RECOGNITION'
      AND outcome = 'RECOGNIZED';

    IF v_audit_count_repeat <> v_audit_count THEN
        RAISE EXCEPTION 'FALLO Idempotencia: duplicó eventos (% -> %)', v_audit_count, v_audit_count_repeat;
    END IF;
END;
$$;

ROLLBACK;

SELECT
    (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'cxp_recognize_manual_obligations') AS fn_exists_after_rollback,
    (SELECT count(*) FROM cuentas_por_pagar.auto_recognition_events WHERE trigger_source = 'MANUAL_RECOGNITION') AS events_after_rollback;
