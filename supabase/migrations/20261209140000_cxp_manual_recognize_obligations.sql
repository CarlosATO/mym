-- CxP-10.17: Reconocimiento financiero manual individual o múltiple para facturas SII válidas sin clasificar
-- Reutiliza cuentas_por_pagar.ensure_sii_obligation_recognized sin exigir vencimiento ni recepción de Bodega,
-- evita obligaciones duplicadas, registra auditoría en cuentas_por_pagar.auto_recognition_events y
-- no registra pagos, no genera programaciones ni modifica Bsale.

DROP FUNCTION IF EXISTS public.cxp_recognize_manual_obligations(bigint[]);

CREATE FUNCTION public.cxp_recognize_manual_obligations(
    p_bsale_document_ids bigint[]
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones, adquisiciones, logistica
AS $$
DECLARE
    v_company constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_ids bigint[];
    v_bsale_id bigint;
    v_inv_id uuid;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_already_validated boolean;
    v_newly_recognized integer := 0;
    v_already_recognized integer := 0;
    v_invoice_ids uuid[] := ARRAY[]::uuid[];
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_bsale_document_ids IS NULL OR coalesce(array_length(p_bsale_document_ids, 1), 0) = 0 THEN
        RAISE EXCEPTION 'Debe seleccionar al menos una factura SII válida para reconocer.' USING ERRCODE = '22023';
    END IF;

    SELECT array_agg(DISTINCT id ORDER BY id ASC)
    INTO v_ids
    FROM unnest(p_bsale_document_ids) AS id
    WHERE id IS NOT NULL AND id > 0;

    IF v_ids IS NULL OR coalesce(array_length(v_ids, 1), 0) = 0 THEN
        RAISE EXCEPTION 'Debe indicar documentos Bsale válidos.' USING ERRCODE = '22023';
    END IF;

    IF array_length(v_ids, 1) > 100 THEN
        RAISE EXCEPTION 'Puede reconocer como máximo 100 facturas por operación.' USING ERRCODE = '22023';
    END IF;

    FOREACH v_bsale_id IN ARRAY v_ids
    LOOP
        SELECT EXISTS (
            SELECT 1
            FROM cuentas_por_pagar.invoices i
            JOIN integraciones.bsale_third_party_documents d
              ON d.company_id = i.company_id
             AND d.bsale_document_id = v_bsale_id
            WHERE i.company_id = v_company
              AND i.validation_status = 'VALIDATED'
              AND (
                  i.source_bsale_document_id = v_bsale_id
                  OR (
                      i.issuer_rut = d.issuer_rut_normalized
                      AND i.document_folio = regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1')
                      AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
                  )
              )
        ) INTO v_already_validated;

        v_inv_id := cuentas_por_pagar.ensure_sii_obligation_recognized(
            v_company,
            v_bsale_id,
            'MANUAL_RECOGNITION'
        );

        SELECT * INTO v_inv
        FROM cuentas_por_pagar.invoices
        WHERE id = v_inv_id
          AND company_id = v_company;

        IF v_already_validated THEN
            v_already_recognized := v_already_recognized + 1;
        ELSE
            v_newly_recognized := v_newly_recognized + 1;

            INSERT INTO cuentas_por_pagar.auto_recognition_events (
                company_id,
                bsale_document_id,
                invoice_id,
                issuer_rut,
                document_type,
                document_folio,
                trigger_source,
                outcome,
                rule_code,
                sii_total_amount_clp,
                evidence,
                resolved_at
            )
            VALUES (
                v_company,
                v_bsale_id,
                v_inv.id,
                v_inv.issuer_rut,
                v_inv.document_type,
                v_inv.document_folio,
                'MANUAL_RECOGNITION',
                'RECOGNIZED',
                'MANUAL_RECOGNIZE_DEBT',
                v_inv.total_amount,
                jsonb_build_object(
                    'actor_id', v_actor,
                    'recognized_at', now(),
                    'source', 'MANUAL_RECOGNITION'
                ),
                now()
            );
        END IF;

        v_invoice_ids := array_append(v_invoice_ids, v_inv_id);
    END LOOP;

    RETURN jsonb_build_object(
        'recognized_count', v_newly_recognized,
        'already_recognized_count', v_already_recognized,
        'total_processed', coalesce(array_length(v_ids, 1), 0),
        'invoice_ids', to_jsonb(v_invoice_ids),
        'actor_id', v_actor,
        'source', 'MANUAL_RECOGNITION'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_recognize_manual_obligations(bigint[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_recognize_manual_obligations(bigint[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
