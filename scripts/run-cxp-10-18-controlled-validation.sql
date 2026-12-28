-- CxP-10.18: Validación controlada en PostgreSQL remoto (ROLLBACK obligatorio)
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

\i supabase/migrations/20261209150000_cxp_auto_recognition_bsale_accepted_or_erp_received.sql

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor_id uuid;
    v_supplier_id uuid;
    v_supplier_rut text;
    v_po_id uuid;
    v_receipt_id uuid := gen_random_uuid();
    v_manual_inv_id uuid;
    v_manual_due date := '2027-01-15'::date;
    v_res jsonb;

    v_doc_acd bigint := 9910001;
    v_doc_pag bigint := 9910002;
    v_doc_erm bigint := 9910003;
    v_doc_null_rcpt bigint := 9910004;
    v_doc_null_no_rcpt bigint := 9910005;
    v_doc_manual_then_acd bigint := 9910006;
    v_doc_historical bigint := 9910007;
    v_doc_rfx bigint := 9910008;

    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_cnt integer;
BEGIN
    SELECT p.id, p.supplier_id,
           upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')), '[.[:space:]-]', '', 'g'))
    INTO v_po_id, v_supplier_id, v_supplier_rut
    FROM adquisiciones.purchase_orders p
    JOIN adquisiciones.suppliers s ON s.id = p.supplier_id
    WHERE p.company_id = v_company_id
      AND coalesce(p.is_active, true) = true
      AND coalesce(p.po_type, 'PRODUCTOS') <> 'SERVICIOS'
      AND p.status NOT IN ('CANCELADA', 'RECHAZADA', 'BORRADOR')
      AND p.receipt_status IN ('RECEPCION_TOTAL', 'RECEPCION_PARCIAL')
      AND coalesce(s.supplier_kind, 'REAL') = 'REAL'
      AND coalesce(s.is_active, true) = true
      AND coalesce(s.status, 'ACTIVE') = 'ACTIVE'
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')), '[.[:space:]-]', '', 'g')) ~ '^[0-9]{7,8}[0-9K]$'
      AND (SELECT count(*) FROM adquisiciones.suppliers s2
           WHERE (s2.company_id IS NULL OR s2.company_id = v_company_id)
             AND coalesce(s2.supplier_kind, 'REAL') = 'REAL'
             AND coalesce(s2.is_active, true) = true
             AND coalesce(s2.status, 'ACTIVE') = 'ACTIVE'
             AND upper(regexp_replace(coalesce(nullif(btrim(s2.rut), ''), nullif(btrim(s2.rut_normalized), '')), '[.[:space:]-]', '', 'g')) =
                 upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')), '[.[:space:]-]', '', 'g'))) = 1
    LIMIT 1;

    UPDATE cuentas_por_pagar.auto_recognition_settings
    SET enabled = true,
        activation_cutoff_date = '2026-11-23'::date
    WHERE company_id = v_company_id;

    -- Fixtures Bsale temporales
    INSERT INTO integraciones.bsale_third_party_documents (
        company_id, bsale_document_id, code_sii, document_folio, document_number,
        client_code, issuer_rut_normalized, client_activity, emission_timestamp, emission_date,
        book_type, tax_month, tax_year, total_amount, net_amount, iva_amount,
        canceled, sii_status, raw_json
    ) VALUES
        (v_company_id, v_doc_acd, '33', '9910001', 9910001, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 119000, 100000, 19000, 0, ARRAY['ACD'], '{}'::jsonb),
        (v_company_id, v_doc_pag, '33', '9910002', 9910002, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 238000, 200000, 38000, 0, ARRAY['PAG'], '{}'::jsonb),
        (v_company_id, v_doc_erm, '33', '9910003', 9910003, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 357000, 300000, 57000, 0, ARRAY['ERM'], '{}'::jsonb),
        (v_company_id, v_doc_null_rcpt, '33', '9910004', 9910004, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 476000, 400000, 76000, 0, NULL, '{}'::jsonb),
        (v_company_id, v_doc_null_no_rcpt, '33', '9910005', 9910005, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 595000, 500000, 95000, 0, NULL, '{}'::jsonb),
        (v_company_id, v_doc_manual_then_acd, '33', '9910006', 9910006, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 654500, 550000, 104500, 0, ARRAY['ACD','ERM'], '{}'::jsonb),
        (v_company_id, v_doc_historical, '33', '9910007', 9910007, v_supplier_rut, v_supplier_rut, 'Comercio', 1763640000, '2026-11-20', 'PURCHASE', 11, 2026, 714000, 600000, 114000, 0, ARRAY['ACD','ERM'], '{}'::jsonb),
        (v_company_id, v_doc_rfx, '33', '9910008', 9910008, v_supplier_rut, v_supplier_rut, 'Comercio', 1764936000, '2026-12-05', 'PURCHASE', 12, 2026, 833000, 700000, 133000, 0, ARRAY['RFX','ERM'], '{}'::jsonb);

    -- Recepción completada en ERP para v_doc_null_rcpt (9910004, sii_status = NULL)
    INSERT INTO logistica.purchase_receipts (
        id, company_id, purchase_order_id, receipt_number, status, document_type, document_number,
        document_date, receiving_type, receipt_total_gross, received_at
    ) VALUES (
        v_receipt_id, v_company_id, v_po_id, 'RC-TEST-9910004', 'COMPLETED', 'FA', '9910004',
        '2026-12-05', 'WAREHOUSE', 476000, now()
    );

    -- Factura 9910006 ya reconocida manualmente con due_date manual
    SELECT u.id INTO v_actor_id FROM auth.users u ORDER BY u.created_at ASC LIMIT 1;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor_id::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_actor_id::text, true);
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_recognize_manual_obligations(ARRAY[v_doc_manual_then_acd]::bigint[]);
    v_manual_inv_id := (v_res -> 'invoice_ids' ->> 0)::uuid;
    PERFORM public.cxp_set_due_date(p_invoice_id => v_manual_inv_id, p_due_date => v_manual_due);
    RESET ROLE;

    -- 1. Ejecutar sync auto-recognition: debe reconocer exactamente 4 (9910001 ACD, 9910002 PAG, 9910003 ERM, 9910004 NULL+ERP)
    v_res := cuentas_por_pagar.try_auto_recognize_invoices(
        v_company_id,
        ARRAY[v_doc_acd, v_doc_pag, v_doc_erm, v_doc_null_rcpt, v_doc_null_no_rcpt, v_doc_manual_then_acd, v_doc_historical, v_doc_rfx]::bigint[],
        NULL,
        'BSALE_SYNC'
    );

    IF (v_res ->> 'recognized')::integer <> 4 THEN
        RAISE EXCEPTION 'FALLO: esperado recognized=4, obtenido %', v_res;
    END IF;

    -- 2. Verificar 9910005 (NULL sin recepción) NO reconocida inicialmente
    SELECT count(*) INTO v_cnt FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id AND document_folio = '9910005';
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'FALLO: 9910005 (NULL sin recepción) no debió reconocerse';
    END IF;

    -- 3. Simular cambio tributario posterior en Bsale sobre 9910005 (NULL -> ['ACD', 'ERM']) durante nueva sync
    UPDATE integraciones.bsale_third_party_documents
    SET sii_status = ARRAY['ACD', 'ERM']
    WHERE company_id = v_company_id AND bsale_document_id = v_doc_null_no_rcpt;

    v_res := cuentas_por_pagar.try_auto_recognize_invoices(
        v_company_id,
        ARRAY[v_doc_null_no_rcpt]::bigint[],
        NULL,
        'BSALE_SYNC'
    );
    IF (v_res ->> 'recognized')::integer <> 1 THEN
        RAISE EXCEPTION 'FALLO: cambio tributario posterior NULL->ACD en sync no reconoció 9910005 (%)', v_res;
    END IF;

    -- 4. Verificar 9910007 (histórica) y 9910008 (reclamo RFX) NO reconocidas
    SELECT count(*) INTO v_cnt FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id AND document_folio IN ('9910007', '9910008');
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'FALLO: documento histórico o con reclamo RFX fue reconocido (%)', v_cnt;
    END IF;

    -- 5. Verificar 9910006 (manual) NO duplicada y conserva due_date manual
    SELECT count(*) INTO v_cnt FROM cuentas_por_pagar.invoices WHERE company_id = v_company_id AND document_folio = '9910006';
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = v_manual_inv_id;
    IF v_cnt <> 1 OR v_inv.due_date IS DISTINCT FROM v_manual_due OR v_inv.auto_recognized <> false THEN
        RAISE EXCEPTION 'FALLO: 9910006 alterada o duplicada';
    END IF;
END;
$$;

ROLLBACK;

SELECT
    enabled AS cxp05_enabled_after_rollback,
    activation_cutoff_date AS cutoff_after_rollback
FROM cuentas_por_pagar.auto_recognition_settings
WHERE company_id = 'd1000000-0000-0000-0000-000000000001'::uuid;
