-- Cuentas por Pagar | Habilitación financiera de facturas históricas pre-Bodega (< 2026-10-01).
-- Permite incorporar automáticamente desde vw_historical_pending_excel_sii_match sin exigir
-- recepciones de Bodega ni inventar fecha de vencimiento, reutilizando credit_note_amount_clp.

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_validated_complete_chk,
    ADD CONSTRAINT invoices_validated_complete_chk
        CHECK (validation_status <> 'VALIDATED' OR (
            total_amount IS NOT NULL AND total_amount > 0
            AND (due_date IS NOT NULL OR origin = 'HISTORICAL_IMPORT')
            AND prior_payment_status <> 'UNREVIEWED'
            AND discrepancy_status <> 'UNRESOLVED'
        ));

DROP FUNCTION IF EXISTS public.cxp_invoice_summaries();
CREATE FUNCTION public.cxp_invoice_summaries()
RETURNS TABLE (
    id uuid,
    validation_status text,
    origin text,
    issue_date date,
    due_date date,
    net_amount numeric,
    tax_amount numeric,
    total_amount numeric,
    credit_note_amount_clp numeric,
    prior_payment_status text,
    historical_initial_balance numeric,
    historical_balance_cutoff_date date,
    discrepancy_status text,
    validated_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        i.id,
        i.validation_status,
        i.origin,
        i.issue_date,
        i.due_date,
        i.net_amount,
        i.tax_amount,
        i.total_amount,
        i.credit_note_amount_clp,
        i.prior_payment_status,
        i.historical_initial_balance,
        i.historical_balance_cutoff_date,
        i.discrepancy_status,
        i.validated_at
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
    ORDER BY i.issue_date DESC, i.created_at DESC, i.id;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_invoice_summaries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_invoice_summaries() TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_enable_historical_pending_invoice(
    p_bsale_document_id bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_rec record;
    v_supplier_id uuid;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_existing_count integer := 0;
    v_module_paid numeric(18,2) := 0;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_bsale_document_id IS NULL OR p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'Debe indicar un identificador de documento Bsale válido' USING ERRCODE = 'P0001';
    END IF;

    SELECT
        v.issuer_rut_normalized,
        v.document_folio,
        v.sii_emission_date,
        v.excel_due_date,
        v.original_amount_clp,
        v.credit_note_amount_clp,
        v.pending_balance_clp
    INTO v_rec
    FROM cuentas_por_pagar.vw_historical_pending_excel_sii_match v
    WHERE v.company_id = v_company_id
      AND v.sii_document_id = p_bsale_document_id
      AND v.sii_match_status = 'EXACT'
      AND v.sii_matches = 1
      AND v.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
      AND v.pending_balance_clp > 0
      AND v.document_issue_date < '2026-10-01'::date
      AND NOT EXISTS (
          SELECT 1
          FROM cuentas_por_pagar.historical_paid_excel_records hp
          WHERE hp.company_id = v.company_id
            AND hp.issuer_rut_normalized = v.issuer_rut_normalized
            AND hp.document_folio = v.document_folio
      )
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'El documento no es elegible para habilitación histórica pre-Bodega'
            USING ERRCODE = 'P0001';
    END IF;

    PERFORM pg_advisory_xact_lock(
        hashtextextended('cxp:' || v_rec.issuer_rut_normalized || ':' || v_rec.document_folio, 0)
    );

    SELECT count(*)::integer INTO v_existing_count
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND i.issuer_rut = v_rec.issuer_rut_normalized
      AND i.document_folio = v_rec.document_folio
      AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34');

    IF v_existing_count > 1 THEN
        RAISE EXCEPTION 'Identidad documental ambigua en Cuentas por Pagar' USING ERRCODE = 'P0001';
    END IF;

    IF v_existing_count = 1 THEN
        SELECT * INTO v_existing
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = v_company_id
          AND i.issuer_rut = v_rec.issuer_rut_normalized
          AND i.document_folio = v_rec.document_folio
          AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
        FOR UPDATE;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_company_id
          AND p.invoice_id = v_existing.id;

        IF v_existing.validation_status = 'VALIDATED' THEN
            v_balance := cuentas_por_pagar.compute_invoice_balance(v_existing, v_module_paid);
            RETURN jsonb_build_object(
                'idempotent_replay', true,
                'invoice_id', v_existing.id,
                'validation_status', v_existing.validation_status,
                'origin', v_existing.origin,
                'due_date', v_existing.due_date,
                'balance', v_balance
            );
        END IF;

        IF v_existing.origin <> 'HISTORICAL_IMPORT' THEN
            RAISE EXCEPTION 'La factura ya existe con origen distinto (%): no puede habilitarse como histórica',
                v_existing.origin
                USING ERRCODE = 'P0001';
        END IF;

        UPDATE cuentas_por_pagar.invoices
        SET
            issue_date = v_rec.sii_emission_date,
            due_date = coalesce(due_date, v_rec.excel_due_date),
            total_amount = round(v_rec.original_amount_clp, 2),
            credit_note_amount_clp = round(coalesce(v_rec.credit_note_amount_clp, 0), 2),
            prior_payment_status = 'NO_PRIOR_PAYMENTS',
            historical_initial_balance = NULL,
            historical_balance_cutoff_date = NULL,
            discrepancy_status = 'NONE',
            discrepancy_resolution_note = NULL,
            validation_status = 'VALIDATED'
        WHERE id = v_existing.id
          AND company_id = v_company_id
        RETURNING * INTO v_inv;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
        RETURN jsonb_build_object(
            'idempotent_replay', false,
            'invoice_id', v_inv.id,
            'validation_status', v_inv.validation_status,
            'origin', v_inv.origin,
            'due_date', v_inv.due_date,
            'balance', v_balance
        );
    END IF;

    SELECT s.id INTO v_supplier_id
    FROM adquisiciones.suppliers s
    WHERE (s.company_id = v_company_id OR s.company_id IS NULL)
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_rec.issuer_rut_normalized
    ORDER BY (s.company_id = v_company_id) DESC, s.is_active DESC NULLS LAST, s.id
    LIMIT 1;

    IF v_supplier_id IS NULL THEN
        RAISE EXCEPTION 'No existe proveedor registrado en el catálogo maestro para el RUT %',
            v_rec.issuer_rut_normalized
            USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO cuentas_por_pagar.invoices (
        company_id,
        supplier_id,
        issuer_rut,
        document_type,
        document_folio,
        issue_date,
        due_date,
        total_amount,
        credit_note_amount_clp,
        prior_payment_status,
        discrepancy_status,
        origin,
        validation_status
    ) VALUES (
        v_company_id,
        v_supplier_id,
        v_rec.issuer_rut_normalized,
        'FA',
        v_rec.document_folio,
        v_rec.sii_emission_date,
        v_rec.excel_due_date,
        round(v_rec.original_amount_clp, 2),
        round(coalesce(v_rec.credit_note_amount_clp, 0), 2),
        'NO_PRIOR_PAYMENTS',
        'NONE',
        'HISTORICAL_IMPORT',
        'PENDING'
    )
    RETURNING * INTO v_inv;

    UPDATE cuentas_por_pagar.invoices
    SET validation_status = 'VALIDATED'
    WHERE id = v_inv.id
      AND company_id = v_company_id
    RETURNING * INTO v_inv;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, 0);

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'invoice_id', v_inv.id,
        'validation_status', v_inv.validation_status,
        'origin', v_inv.origin,
        'due_date', v_inv.due_date,
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_enable_historical_pending_invoice(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_enable_historical_pending_invoice(bigint) TO authenticated;

NOTIFY pgrst, 'reload schema';
