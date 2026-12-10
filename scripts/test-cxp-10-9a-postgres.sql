-- CxP-10.9A: Pruebas SQL ejecutables en PostgreSQL (transacción controlada con ROLLBACK)
-- Uso en entorno con esquema Caylo + migración 20261209100000_cxp_decouple_reception_from_financial_ops.sql cargada:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/test-cxp-10-9a-postgres.sql
-- No modifica datos persistentes: todo se ejecuta dentro de BEGIN ... ROLLBACK.

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_test_user_id uuid;
    v_supplier_id uuid;
    v_bsale_no_rcpt bigint := 990164860;
    v_bsale_pag_sii bigint := 990164861;
    v_bsale_with_nc bigint := 990164862;
    v_bsale_nc_ref bigint := 990164863;
    v_bsale_pending_hist bigint := 990164864;
    v_bsale_atomic_fail bigint := 990164865;
    v_bsale_grouped bigint := 990164866;
    v_existing_pending_inv_id uuid;
    v_recognized_id uuid;
    v_origin_account_id uuid;
    v_op_sched uuid := gen_random_uuid();
    v_op_abono uuid := gen_random_uuid();
    v_op_full uuid := gen_random_uuid();
    v_op_compat5 uuid := gen_random_uuid();
    v_op_atomic uuid := gen_random_uuid();
    v_op_grouped uuid := gen_random_uuid();
    v_res jsonb;
    v_sched_res jsonb;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_count integer;
    v_err_caught boolean;
BEGIN
    -- 0. Preparar actor autenticado con acceso a CxP y registro en portal.users
    FOR v_test_user_id IN
        SELECT u.id
        FROM auth.users u
        JOIN portal.users pu ON pu.id = u.id
        WHERE coalesce(pu.is_active, true) = true
    LOOP
        PERFORM set_config('request.jwt.claim.sub', v_test_user_id::text, true);
        PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
        EXIT WHEN coalesce(cuentas_por_pagar.can_access(v_company_id), false);
        v_test_user_id := NULL;
    END LOOP;

    IF v_test_user_id IS NULL THEN
        RAISE EXCEPTION 'No se encontró un usuario activo en portal.users con acceso a Cuentas por Pagar';
    END IF;

    -- Asegurar proveedor activo de prueba
    INSERT INTO adquisiciones.suppliers (
        id, company_id, business_name, rut, rut_normalized, supplier_kind, is_active, status
    ) VALUES (
        gen_random_uuid(), v_company_id, 'Proveedor Test CxP-10.9A', '76999888-1', '769998881', 'REAL', true, 'ACTIVE'
    )
    ON CONFLICT DO NOTHING;

    SELECT id INTO v_supplier_id
    FROM adquisiciones.suppliers
    WHERE (company_id IS NULL OR company_id = v_company_id)
      AND rut_normalized = '769998881'
      AND coalesce(is_active, true) = true
    LIMIT 1;

    -- Insertar fixtures en espejo Bsale (sin recepción en Bodega)
    INSERT INTO integraciones.bsale_third_party_documents (
        company_id, bsale_document_id, code_sii, document_number, document_folio,
        emission_date, emission_timestamp, book_type, tax_month, tax_year,
        client_code, client_activity, issuer_rut_normalized, total_amount, net_amount, iva_amount,
        canceled, sii_status, raw_json
    ) VALUES
    (
        v_company_id, v_bsale_no_rcpt, '33', 99164860, '99164860',
        '2026-12-07', 1765110000, 'COMPRAS', 12, 2026,
        '76999888-1', 'Comercio Test', '769998881', 959051, 805925, 153126,
        0, NULL, '{}'::jsonb
    ),
    (
        v_company_id, v_bsale_pag_sii, '33', 99164861, '99164861',
        '2026-12-07', 1765110000, 'COMPRAS', 12, 2026,
        '76999888-1', 'Comercio Test', '769998881', 500000, 420168, 79832,
        0, ARRAY['PAG'], '{}'::jsonb
    ),
    (
        v_company_id, v_bsale_with_nc, '33', 99164862, '99164862',
        '2026-12-07', 1765110000, 'COMPRAS', 12, 2026,
        '76999888-1', 'Comercio Test', '769998881', 300000, 252101, 47899,
        0, NULL, '{}'::jsonb
    ),
    (
        v_company_id, v_bsale_nc_ref, '61', 99000100, '99000100',
        '2026-12-08', 1765196400, 'COMPRAS', 12, 2026,
        '76999888-1', 'Comercio Test', '769998881', 50000, 42017, 7983,
        0, NULL, jsonb_build_object('references', jsonb_build_array(jsonb_build_object('codeSii', '33', 'number', '99164862')))
    ),
    (
        v_company_id, v_bsale_pending_hist, '33', 99164864, '99164864',
        '2026-11-10', 1762777200, 'COMPRAS', 11, 2026,
        '76999888-1', 'Comercio Test', '769998881', 400000, 336134, 63866,
        0, NULL, '{}'::jsonb
    ),
    (
        v_company_id, v_bsale_atomic_fail, '33', 99164865, '99164865',
        '2026-12-07', 1765110000, 'COMPRAS', 12, 2026,
        '76999888-1', 'Comercio Test', '769998881', 100000, 84034, 15966,
        0, NULL, '{}'::jsonb
    ),
    (
        v_company_id, v_bsale_grouped, '33', 99164866, '99164866',
        '2026-12-07', 1765110000, 'COMPRAS', 12, 2026,
        '76999888-1', 'Comercio Test', '769998881', 200000, 168067, 31933,
        0, NULL, '{}'::jsonb
    );

    -- 1. Atomicidad ante errores: si el pago falla por sobrepago al reconocer + pagar,
    --    NO debe quedar obligación creada en cuentas_por_pagar.invoices.
    v_err_caught := false;
    BEGIN
        PERFORM public.cxp_register_invoice_payment(
            p_invoice_id := NULL,
            p_payment_date := '2026-12-09',
            p_amount := 150000,
            p_operation_id := v_op_atomic,
            p_reference := 'Sobrepago atomico',
            p_bsale_document_id := v_bsale_atomic_fail
        );
    EXCEPTION WHEN OTHERS THEN
        v_err_caught := true;
    END;
    IF NOT v_err_caught THEN
        RAISE EXCEPTION 'Prueba 1 fallida: sobrepago debió lanzar excepción';
    END IF;
    SELECT count(*) INTO v_count
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND source_bsale_document_id = v_bsale_atomic_fail;
    IF v_count <> 0 THEN
        RAISE EXCEPTION 'Prueba 1 fallida: quedaron registros parciales tras error (% filas)', v_count;
    END IF;

    -- 2. Programación parcial + reconocimiento transaccional sin recepción
    SELECT public.cxp_save_obligation_payment_schedules(
        p_invoice_id := NULL,
        p_bsale_document_id := v_bsale_no_rcpt,
        p_items := jsonb_build_array(
            jsonb_build_object('scheduled_payment_date', '2026-12-15', 'scheduled_amount', 400000)
        ),
        p_operation_id := v_op_sched
    ) INTO v_sched_res;

    SELECT * INTO v_inv
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id AND source_bsale_document_id = v_bsale_no_rcpt;
    IF v_inv.id IS NULL OR v_inv.validation_status <> 'VALIDATED' THEN
        RAISE EXCEPTION 'Prueba 2 fallida: programación debió reconocer obligación VALIDATED';
    END IF;

    -- 3. Abono parcial directo + reintento idempotente + rechazo de mismatch de bsale_document_id
    SELECT public.cxp_register_invoice_payment(
        p_invoice_id := NULL,
        p_payment_date := '2026-12-09',
        p_amount := 300000,
        p_operation_id := v_op_abono,
        p_reference := 'Abono 1',
        p_bsale_document_id := v_bsale_no_rcpt
    ) INTO v_res;

    IF (v_res -> 'balance' ->> 'current_balance')::numeric <> 659051 THEN
        RAISE EXCEPTION 'Prueba 3 fallida: saldo esperado 659051, obtenido %', v_res -> 'balance' ->> 'current_balance';
    END IF;

    -- Reintento idempotente con mismo operation_id y mismo bsale_document_id
    SELECT public.cxp_register_invoice_payment(
        p_invoice_id := NULL,
        p_payment_date := '2026-12-09',
        p_amount := 300000,
        p_operation_id := v_op_abono,
        p_reference := 'Abono 1',
        p_bsale_document_id := v_bsale_no_rcpt
    ) INTO v_res;
    IF coalesce((v_res ->> 'idempotent_replay')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Prueba 3 fallida: se esperaba idempotent_replay = true';
    END IF;

    -- Reintento idempotente con otro bsale_document_id debe fallar
    v_err_caught := false;
    BEGIN
        PERFORM public.cxp_register_invoice_payment(
            p_invoice_id := NULL,
            p_payment_date := '2026-12-09',
            p_amount := 300000,
            p_operation_id := v_op_abono,
            p_reference := 'Abono 1',
            p_bsale_document_id := v_bsale_pag_sii
        );
    EXCEPTION WHEN OTHERS THEN
        v_err_caught := true;
    END;
    IF NOT v_err_caught THEN
        RAISE EXCEPTION 'Prueba 3 fallida: reintento idempotente con distinto bsale_document_id debió rechazarse';
    END IF;

    -- 4. Compatibilidad con firma de 5 argumentos del frontend desplegado en producción
    SELECT public.cxp_register_invoice_payment(
        p_invoice_id := v_inv.id,
        p_payment_date := '2026-12-09',
        p_amount := 659051,
        p_operation_id := v_op_compat5,
        p_reference := 'Saldo final compat 5 args'
    ) INTO v_res;
    IF coalesce((v_res -> 'balance' ->> 'is_fully_paid')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Prueba 4 fallida: pago completo con 5 args debió dejar is_fully_paid = true';
    END IF;

    -- 5. Estado SII PAG no bloquea operación si no hay pago histórico efectivo
    SELECT public.cxp_register_invoice_payment(
        p_invoice_id := NULL,
        p_payment_date := '2026-12-09',
        p_amount := 500000,
        p_operation_id := v_op_full,
        p_reference := 'Pago factura con marca SII PAG',
        p_bsale_document_id := v_bsale_pag_sii
    ) INTO v_res;
    IF coalesce((v_res -> 'balance' ->> 'is_fully_paid')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Prueba 5 fallida: factura con SII PAG debió permitir pago completo';
    END IF;

    -- 6. Descuento correcto de Nota de Crédito (300.000 - 50.000 = 250.000)
    v_recognized_id := cuentas_por_pagar.ensure_sii_obligation_recognized(v_company_id, v_bsale_with_nc, 'TEST_NC');
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = v_recognized_id;
    IF v_inv.credit_note_amount_clp <> 50000 THEN
        RAISE EXCEPTION 'Prueba 6 fallida: NC esperada 50000, obtenida %', v_inv.credit_note_amount_clp;
    END IF;

    -- 7. Preservación íntegra de pagos previos, saldo histórico, fecha de corte y ajustes al validar PENDING existente
    INSERT INTO cuentas_por_pagar.invoices (
        company_id, supplier_id, issuer_rut, document_type, document_folio,
        issue_date, due_date, total_amount, credit_note_amount_clp, debit_note_amount_clp,
        prior_payment_status, historical_initial_balance, historical_balance_cutoff_date,
        origin, validation_status, source_bsale_document_id
    ) VALUES (
        v_company_id, v_supplier_id, '769998881', '33', '99164864',
        '2026-11-10', '2026-11-25', 400000, 20000, 5000,
        'PARTIAL_PRIOR_PAYMENTS', 180000, '2026-11-20',
        'BSALE_SYNC', 'PENDING', v_bsale_pending_hist
    )
    RETURNING id INTO v_existing_pending_inv_id;

    v_recognized_id := cuentas_por_pagar.ensure_sii_obligation_recognized(v_company_id, v_bsale_pending_hist, 'TEST_PRESERVE');
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = v_recognized_id;
    IF v_inv.prior_payment_status <> 'PARTIAL_PRIOR_PAYMENTS'
       OR v_inv.historical_initial_balance <> 180000
       OR v_inv.historical_balance_cutoff_date <> '2026-11-20'
       OR v_inv.credit_note_amount_clp <> 20000
       OR v_inv.debit_note_amount_clp <> 5000 THEN
        RAISE EXCEPTION 'Prueba 7 fallida: no se preservaron saldos históricos/cortes/ajustes en obligación existente';
    END IF;

    -- 8. Pago agrupado sobre factura SII válida sin recepción ni obligación previa
    SELECT id INTO v_origin_account_id
    FROM cuentas_por_pagar.payment_origin_accounts
    WHERE company_id = v_company_id AND is_active = true
    LIMIT 1;

    IF v_origin_account_id IS NULL THEN
        INSERT INTO cuentas_por_pagar.payment_origin_accounts (
            company_id, code, name, account_kind, is_active, sort_order
        ) VALUES (
            v_company_id, 'TEST_CAJA_109B', 'Caja Test 10.9B', 'CASH', true, 999
        )
        RETURNING id INTO v_origin_account_id;
    END IF;

    SELECT public.cxp_register_grouped_payment(
        p_supplier_id := v_supplier_id,
        p_payment_date := '2026-12-09',
        p_origin_account_id := v_origin_account_id,
        p_payment_method := 'TRANSFER',
        p_distributions := jsonb_build_array(
            jsonb_build_object('bsale_document_id', v_bsale_grouped, 'amount', 200000)
        ),
        p_operation_id := v_op_grouped,
        p_bank_reference := 'TEST-109B',
        p_notes := 'Pago agrupado sin recepcion'
    ) INTO v_res;

    IF jsonb_array_length(coalesce(v_res -> 'payments', '[]'::jsonb)) <> 1 THEN
        RAISE EXCEPTION 'Prueba 8 fallida: pago agrupado debió registrar 1 pago';
    END IF;

    RAISE NOTICE 'CxP-10.9A / CxP-10.9B: Todas las validaciones SQL pasaron correctamente.';
END $$;

ROLLBACK;
