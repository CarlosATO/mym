-- CxP-10.24.1: regularización de versionado SQL.
-- Esta migración contiene únicamente las redefiniciones que corrigen el orden
-- de locks. Las migraciones históricas 20261207140000 y 20261122200000 quedan
-- intactas y sus versiones originales siguen siendo reproducibles.

CREATE OR REPLACE FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(
    p_company_id uuid,
    p_invoice_id uuid,
    p_bsale_document_id bigint
)
RETURNS TABLE (
    resolved_invoice_id uuid,
    resolved_bsale_document_id bigint,
    pending_balance numeric(18,2),
    display_label text
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_count integer := 0;
    v_doc record;
    v_folio text;
    v_module_paid numeric(18,2);
    v_balance jsonb;
    v_pending numeric(18,2);
    v_is_hist_paid boolean := false;
    v_hist_pending_clp numeric(18,2);
    v_bsale_id bigint := p_bsale_document_id;
    v_bsale_match_count integer := 0;
    v_bsale_matched_id bigint;
    v_matches_bsale boolean := false;
BEGIN
    IF p_invoice_id IS NULL AND (p_bsale_document_id IS NULL OR p_bsale_document_id <= 0) THEN
        RAISE EXCEPTION 'Debe indicar una obligación financiera válida (factura o gasto directo).' USING ERRCODE = '22023';
    END IF;
    IF p_bsale_document_id IS NOT NULL AND p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'El identificador Bsale indicado no es válido.' USING ERRCODE = '22023';
    END IF;

    IF p_invoice_id IS NOT NULL THEN
        -- Lectura sin lock solo para resolver la identidad y adquirir locks canónicos.
        SELECT * INTO v_inv FROM cuentas_por_pagar.invoices i
        WHERE i.id = p_invoice_id AND i.company_id = p_company_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'La obligación financiera indicada no existe en Caylo.' USING ERRCODE = 'P0002';
        END IF;

        IF p_bsale_document_id IS NOT NULL THEN
            IF v_inv.source_bsale_document_id IS NOT NULL THEN
                v_matches_bsale := v_inv.source_bsale_document_id = p_bsale_document_id;
            ELSE
                SELECT EXISTS (
                    SELECT 1 FROM integraciones.bsale_third_party_documents d
                    WHERE d.company_id = p_company_id AND d.bsale_document_id = p_bsale_document_id
                      AND coalesce(d.canceled, 0) = 0 AND d.code_sii IN ('33', '34')
                      AND d.issuer_rut_normalized = v_inv.issuer_rut
                      AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_inv.document_folio
                      AND ((v_inv.document_type IN ('33', '34') AND d.code_sii = v_inv.document_type)
                        OR (v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE') AND d.code_sii = '33'))
                ) INTO v_matches_bsale;
            END IF;
            IF NOT v_matches_bsale THEN
                RAISE EXCEPTION 'La obligación % no corresponde al documento Bsale #%.', v_inv.id, p_bsale_document_id USING ERRCODE = 'P0001';
            END IF;
        END IF;

        v_bsale_id := coalesce(p_bsale_document_id, v_inv.source_bsale_document_id);
        IF v_bsale_id IS NULL AND v_inv.document_folio IS NOT NULL
           AND v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
            SELECT count(*)::integer, min(d.bsale_document_id)
            INTO v_bsale_match_count, v_bsale_matched_id
            FROM integraciones.bsale_third_party_documents d
            WHERE d.company_id = p_company_id AND coalesce(d.canceled, 0) = 0
              AND d.code_sii IN ('33', '34') AND d.issuer_rut_normalized = v_inv.issuer_rut
              AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_inv.document_folio
              AND ((v_inv.document_type IN ('33', '34') AND d.code_sii = v_inv.document_type)
                OR (v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE') AND d.code_sii = '33'));
            IF v_bsale_match_count > 1 THEN
                RAISE EXCEPTION 'Identidad Bsale ambigua para el documento % en Cuentas por Pagar.', v_inv.document_folio USING ERRCODE = 'P0001';
            ELSIF v_bsale_match_count = 1 THEN
                v_bsale_id := v_bsale_matched_id;
            END IF;
        END IF;

        IF v_bsale_id IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
        END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_inv.issuer_rut || ':' || v_inv.document_folio, 0));
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv.id::text, 0));
        SELECT * INTO v_inv FROM cuentas_por_pagar.invoices i
        WHERE i.id = p_invoice_id AND i.company_id = p_company_id FOR UPDATE;

        IF v_inv.validation_status <> 'VALIDATED' THEN
            RAISE EXCEPTION 'La obligación aún no está validada para programar pagos.' USING ERRCODE = 'P0001';
        END IF;
        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = p_company_id AND p.invoice_id = v_inv.id;
        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
        v_pending := round(coalesce((v_balance->>'current_balance')::numeric, 0), 2);
        IF coalesce((v_balance->>'is_fully_paid')::boolean, false) OR v_pending <= 0
           OR NOT coalesce((v_balance->>'can_register_payment')::boolean, false) THEN
            RAISE EXCEPTION 'La obligación % ya se encuentra pagada o sin saldo pendiente.', coalesce(nullif(v_inv.document_folio, ''), left(v_inv.service_description, 40), v_inv.id::text) USING ERRCODE = 'P0001';
        END IF;
        RETURN QUERY SELECT v_inv.id, v_bsale_id, v_pending,
            coalesce(CASE WHEN v_inv.document_folio IS NOT NULL THEN 'Folio ' || v_inv.document_folio ELSE NULL END, nullif(btrim(v_inv.service_description), ''), 'Gasto directo');
        RETURN;
    END IF;

    SELECT d.id, d.bsale_document_id, d.code_sii, d.document_number, d.document_folio,
           d.issuer_rut_normalized, d.total_amount, coalesce(d.canceled, 0) AS canceled_code
    INTO v_doc FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = p_company_id AND d.bsale_document_id = v_bsale_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Factura Bsale #% no existe en Caylo.', v_bsale_id USING ERRCODE = 'P0002'; END IF;
    v_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio, ''), v_doc.document_number::text)), '^0+([0-9])', '\1');
    IF v_doc.canceled_code <> 0 THEN RAISE EXCEPTION 'La factura FA % está anulada en SII y no puede programarse.', v_folio USING ERRCODE = 'P0001'; END IF;
    IF v_doc.code_sii IS NULL OR v_doc.code_sii NOT IN ('33', '34') THEN RAISE EXCEPTION 'El documento % (SII %) no corresponde a una factura programable.', v_folio, v_doc.code_sii USING ERRCODE = 'P0001'; END IF;

    SELECT EXISTS (SELECT 1 FROM public.cxp_historical_paid_excel_sii_matches() hp
                   WHERE hp.sii_document_id = v_bsale_id AND hp.sii_match_status = 'EXACT' AND hp.sii_matches = 1
                     AND hp.declared_payment_status = 'FULLY_PAID_PRIOR' AND hp.declared_pending_balance_clp = 0)
        OR EXISTS (SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hp
                   WHERE hp.company_id = p_company_id AND hp.issuer_rut_normalized = v_doc.issuer_rut_normalized AND hp.document_folio = v_folio)
    INTO v_is_hist_paid;
    IF v_is_hist_paid THEN RAISE EXCEPTION 'La factura FA % figura pagada históricamente y no puede programarse.', v_folio USING ERRCODE = 'P0001'; END IF;

    SELECT count(*)::integer INTO v_inv_count FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = p_company_id AND (i.source_bsale_document_id = v_bsale_id OR
      (i.issuer_rut = v_doc.issuer_rut_normalized AND i.document_folio = v_folio AND
       ((i.document_type IN ('33', '34') AND i.document_type = v_doc.code_sii)
        OR (v_doc.code_sii = '33' AND i.document_type IN ('FA', 'FACTURA', 'INVOICE')))));
    IF v_inv_count > 1 THEN RAISE EXCEPTION 'Identidad documental ambigua para FA % en Cuentas por Pagar.', v_folio USING ERRCODE = 'P0001'; END IF;

    IF v_inv_count = 1 THEN
        SELECT i.* INTO v_inv FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = p_company_id AND (i.source_bsale_document_id = v_bsale_id OR
          (i.issuer_rut = v_doc.issuer_rut_normalized AND i.document_folio = v_folio AND
           ((i.document_type IN ('33', '34') AND i.document_type = v_doc.code_sii)
            OR (v_doc.code_sii = '33' AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))))) LIMIT 1;
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_inv.issuer_rut || ':' || v_inv.document_folio, 0));
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv.id::text, 0));
        SELECT i.* INTO v_inv FROM cuentas_por_pagar.invoices i
        WHERE i.id = v_inv.id AND i.company_id = p_company_id FOR UPDATE;
        IF v_inv.validation_status = 'VALIDATED' THEN
            SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
            INTO v_module_paid FROM cuentas_por_pagar.invoice_payments p
            LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
            WHERE p.company_id = p_company_id AND p.invoice_id = v_inv.id;
            v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
            v_pending := round(coalesce((v_balance->>'current_balance')::numeric, 0), 2);
            IF coalesce((v_balance->>'is_fully_paid')::boolean, false) OR v_pending <= 0 OR NOT coalesce((v_balance->>'can_register_payment')::boolean, false) THEN
                RAISE EXCEPTION 'La factura FA % ya se encuentra pagada o sin saldo pendiente.', v_folio USING ERRCODE = 'P0001';
            END IF;
            RETURN QUERY SELECT v_inv.id, v_bsale_id, v_pending, 'FA ' || v_folio;
            RETURN;
        END IF;
    ELSE
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
    END IF;

    SELECT hp.pending_balance_clp::numeric(18,2) INTO v_hist_pending_clp
    FROM public.cxp_historical_pending_excel_sii_matches() hp
    WHERE hp.sii_document_id = v_bsale_id AND hp.sii_match_status = 'EXACT' AND hp.sii_matches = 1
      AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL' AND hp.pending_balance_clp > 0 LIMIT 1;
    IF v_hist_pending_clp IS NOT NULL THEN
        RETURN QUERY SELECT NULL::uuid, v_bsale_id, round(v_hist_pending_clp, 2), 'FA ' || v_folio;
        RETURN;
    END IF;
    RAISE EXCEPTION 'La factura FA % no corresponde a una obligación reconocida y habilitada para programar pagos.', v_folio USING ERRCODE = 'P0001';
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(uuid, uuid, bigint) FROM PUBLIC, anon, authenticated, service_role;

-- La función de reversa se redefinirá después de la migración histórica para que
-- también adquiera Bsale -> RUT/folio -> factura antes de FOR UPDATE.
CREATE OR REPLACE FUNCTION public.cxp_reverse_invoice_payment(
    p_payment_id uuid,
    p_operation_id uuid,
    p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_reason text;
    v_payment cuentas_por_pagar.invoice_payments%ROWTYPE;
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_existing_reversal cuentas_por_pagar.invoice_payment_reversals%ROWTYPE;
    v_reversal cuentas_por_pagar.invoice_payment_reversals%ROWTYPE;
    v_module_paid numeric(18,2) := 0;
    v_reversed_amount numeric(18,2) := 0;
    v_payment_count integer := 0;
    v_reversed_count integer := 0;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501'; END IF;
    IF p_payment_id IS NULL THEN RAISE EXCEPTION 'Debe indicar el pago a reversar' USING ERRCODE = 'P0001'; END IF;
    IF p_operation_id IS NULL THEN RAISE EXCEPTION 'El identificador único de operación es obligatorio' USING ERRCODE = 'P0001'; END IF;
    v_reason := nullif(btrim(p_reason), '');
    IF v_reason IS NULL OR length(v_reason) < 3 OR length(v_reason) > 500 THEN RAISE EXCEPTION 'El motivo de reversa es obligatorio y debe tener entre 3 y 500 caracteres' USING ERRCODE = 'P0001'; END IF;
    SELECT * INTO v_payment FROM cuentas_por_pagar.invoice_payments WHERE id = p_payment_id AND company_id = v_company_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Pago no encontrado' USING ERRCODE = 'P0001'; END IF;
    SELECT * INTO v_invoice FROM cuentas_por_pagar.invoices WHERE id = v_payment.invoice_id AND company_id = v_company_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Factura asociada al pago no encontrada' USING ERRCODE = 'P0001'; END IF;
    IF v_invoice.source_bsale_document_id IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_invoice.source_bsale_document_id::text, 0)); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_invoice.issuer_rut || ':' || v_invoice.document_folio, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_invoice.id::text, 0));
    SELECT * INTO v_invoice FROM cuentas_por_pagar.invoices WHERE id = v_payment.invoice_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Factura asociada al pago no encontrada' USING ERRCODE = 'P0001'; END IF;

    SELECT * INTO v_existing_reversal FROM cuentas_por_pagar.invoice_payment_reversals WHERE company_id = v_company_id AND operation_id = p_operation_id;
    IF FOUND THEN
        IF v_existing_reversal.payment_id <> p_payment_id OR v_existing_reversal.reason IS DISTINCT FROM v_reason THEN RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001'; END IF;
        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2), coalesce(sum(p.amount) FILTER (WHERE r.id IS NOT NULL), 0)::numeric(18,2), count(*) FILTER (WHERE r.id IS NULL)::integer, count(*) FILTER (WHERE r.id IS NOT NULL)::integer
        INTO v_module_paid, v_reversed_amount, v_payment_count, v_reversed_count
        FROM cuentas_por_pagar.invoice_payments p LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_company_id AND p.invoice_id = v_invoice.id;
        v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, v_module_paid) || jsonb_build_object('payment_count', v_payment_count, 'reversed_payment_count', v_reversed_count, 'reversed_amount', v_reversed_amount);
        RETURN jsonb_build_object(
            'idempotent_replay', true,
            'reversal', jsonb_build_object('id', v_existing_reversal.id, 'company_id', v_existing_reversal.company_id, 'invoice_id', v_existing_reversal.invoice_id, 'payment_id', v_existing_reversal.payment_id, 'reason', v_existing_reversal.reason, 'operation_id', v_existing_reversal.operation_id, 'created_at', v_existing_reversal.created_at, 'created_by', v_existing_reversal.created_by),
            'payment', jsonb_build_object('id', v_payment.id, 'company_id', v_payment.company_id, 'invoice_id', v_payment.invoice_id, 'payment_date', v_payment.payment_date, 'amount', v_payment.amount, 'reference', v_payment.reference, 'operation_id', v_payment.operation_id, 'created_at', v_payment.created_at, 'created_by', v_payment.created_by, 'is_reversed', true, 'status', 'REVERSED'),
            'balance', v_balance
        );
    END IF;
    IF EXISTS (SELECT 1 FROM cuentas_por_pagar.invoice_payment_reversals WHERE company_id = v_company_id AND payment_id = v_payment.id) THEN RAISE EXCEPTION 'El pago ya fue reversado previamente' USING ERRCODE = 'P0001'; END IF;
    INSERT INTO cuentas_por_pagar.invoice_payment_reversals (company_id, invoice_id, payment_id, reason, operation_id, created_by)
    VALUES (v_company_id, v_invoice.id, v_payment.id, v_reason, p_operation_id, v_actor) RETURNING * INTO v_reversal;
    SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2), coalesce(sum(p.amount) FILTER (WHERE r.id IS NOT NULL), 0)::numeric(18,2), count(*) FILTER (WHERE r.id IS NULL)::integer, count(*) FILTER (WHERE r.id IS NOT NULL)::integer
    INTO v_module_paid, v_reversed_amount, v_payment_count, v_reversed_count
    FROM cuentas_por_pagar.invoice_payments p LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
    WHERE p.company_id = v_company_id AND p.invoice_id = v_invoice.id;
    v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, v_module_paid) || jsonb_build_object('payment_count', v_payment_count, 'reversed_payment_count', v_reversed_count, 'reversed_amount', v_reversed_amount);
    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'reversal', jsonb_build_object('id', v_reversal.id, 'company_id', v_reversal.company_id, 'invoice_id', v_reversal.invoice_id, 'payment_id', v_reversal.payment_id, 'reason', v_reversal.reason, 'operation_id', v_reversal.operation_id, 'created_at', v_reversal.created_at, 'created_by', v_reversal.created_by),
        'payment', jsonb_build_object('id', v_payment.id, 'company_id', v_payment.company_id, 'invoice_id', v_payment.invoice_id, 'payment_date', v_payment.payment_date, 'amount', v_payment.amount, 'reference', v_payment.reference, 'operation_id', v_payment.operation_id, 'created_at', v_payment.created_at, 'created_by', v_payment.created_by, 'is_reversed', true, 'status', 'REVERSED'),
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_reverse_invoice_payment(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_reverse_invoice_payment(uuid, uuid, text) TO authenticated;
