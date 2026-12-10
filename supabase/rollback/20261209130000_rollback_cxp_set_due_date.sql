-- CxP-10.12B: Reconocimiento financiero transaccional al confirmar manualmente un vencimiento
-- 1) Agrega columna source en cuentas_por_pagar.due_date_audit para registrar el origen del cambio.
-- 2) Amplía public.cxp_set_due_date(p_candidate_id, p_invoice_id, p_due_date, p_bsale_document_id)
--    manteniendo compatibilidad posicional y nominal con la firma previa de 3 parámetros:
--    - Confirmar una fecha no NULL sobre una factura SII válida (vía candidate_id, invoice_id o
--      bsale_document_id) reconoce la deuda vía ensure_sii_obligation_recognized y actualiza due_date
--      en la misma transacción.
--    - Guardar p_due_date IS NULL nunca genera reconocimiento financiero.
--    - Cuando se envían múltiples identificadores, valida coincidencia estricta de identidad.
--    - Conserva saldos, pagos, programaciones y estado tributario en Bsale.

ALTER TABLE cuentas_por_pagar.due_date_audit
    ADD COLUMN IF NOT EXISTS source text;

DROP FUNCTION IF EXISTS public.cxp_set_due_date(uuid, uuid, bigint, date);
DROP FUNCTION IF EXISTS public.cxp_set_due_date(uuid, uuid, date, bigint);
DROP FUNCTION IF EXISTS public.cxp_set_due_date(uuid, uuid, date);

CREATE FUNCTION public.cxp_set_due_date(
    p_candidate_id uuid DEFAULT NULL,
    p_invoice_id uuid DEFAULT NULL,
    p_due_date date DEFAULT NULL,
    p_bsale_document_id bigint DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones, adquisiciones, logistica
AS $$
DECLARE
    v_company constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_candidate record;
    v_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_doc_folio text;
    v_bsale_for_candidate bigint;
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_old date;
    v_updated cuentas_por_pagar.invoices%ROWTYPE;
    v_lock_identity text;
    v_resolved_invoice_id uuid := p_invoice_id;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_candidate_id IS NULL AND p_invoice_id IS NULL AND p_bsale_document_id IS NULL THEN
        RAISE EXCEPTION 'Indique una factura, candidato o documento Bsale' USING ERRCODE = 'P0001';
    END IF;

    IF p_bsale_document_id IS NOT NULL THEN
        SELECT * INTO v_doc
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = v_company
          AND d.bsale_document_id = p_bsale_document_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Documento Bsale #% no existe en Caylo', p_bsale_document_id USING ERRCODE = 'P0002';
        END IF;

        v_doc_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio, ''), v_doc.document_number::text)), '^0+([0-9])', '\1');
    END IF;

    IF p_candidate_id IS NOT NULL THEN
        SELECT * INTO v_candidate FROM public.cxp_receipt_candidates() WHERE candidate_id = p_candidate_id;
        IF NOT FOUND OR v_candidate.issuer_rut IS NULL OR v_candidate.folio IS NULL OR v_candidate.supplier_id IS NULL THEN
            RAISE EXCEPTION 'Identidad de factura incompleta o inexistente' USING ERRCODE = 'P0001';
        END IF;

        IF p_bsale_document_id IS NOT NULL THEN
            IF v_doc.issuer_rut_normalized IS DISTINCT FROM v_candidate.issuer_rut
                OR v_doc_folio IS DISTINCT FROM v_candidate.folio THEN
                RAISE EXCEPTION 'Identidad de factura incompatible entre candidate_id y bsale_document_id' USING ERRCODE = 'P0001';
            END IF;
        END IF;

        IF p_invoice_id IS NOT NULL AND v_candidate.invoice_id IS NOT NULL AND v_candidate.invoice_id IS DISTINCT FROM p_invoice_id THEN
            RAISE EXCEPTION 'Identidad de factura incompatible entre candidate_id e invoice_id' USING ERRCODE = 'P0001';
        END IF;

        v_lock_identity := v_candidate.issuer_rut || ':' || v_candidate.folio;
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_lock_identity, 0));

        SELECT * INTO v_candidate FROM public.cxp_receipt_candidates() WHERE candidate_id = p_candidate_id;
        IF NOT FOUND OR v_candidate.issuer_rut || ':' || v_candidate.folio IS DISTINCT FROM v_lock_identity THEN
            RAISE EXCEPTION 'El candidato cambió; actualice la bandeja' USING ERRCODE = 'P0001';
        END IF;

        IF v_resolved_invoice_id IS NULL AND v_candidate.invoice_id IS NOT NULL THEN
            v_resolved_invoice_id := v_candidate.invoice_id;
        END IF;

        IF v_resolved_invoice_id IS NULL THEN
            IF v_candidate.blocked_reason IS NOT NULL THEN
                RAISE EXCEPTION 'Identidad no incorporable: %', v_candidate.blocked_reason USING ERRCODE = 'P0001';
            END IF;
            IF p_due_date IS NOT NULL AND (v_candidate.issue_date IS NULL OR p_due_date < v_candidate.issue_date) THEN
                RAISE EXCEPTION 'El vencimiento no puede ser anterior a la emisión' USING ERRCODE = 'P0001';
            END IF;

            -- Si la fecha no es NULL y existe documento Bsale SII válido, reconocer financieramente
            -- la obligación en la misma transacción reutilizando ensure_sii_obligation_recognized.
            IF p_due_date IS NOT NULL THEN
                IF p_bsale_document_id IS NOT NULL THEN
                    v_bsale_for_candidate := p_bsale_document_id;
                ELSE
                    SELECT d.bsale_document_id INTO v_bsale_for_candidate
                    FROM integraciones.bsale_third_party_documents d
                    WHERE d.company_id = v_company
                      AND d.issuer_rut_normalized = v_candidate.issuer_rut
                      AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_candidate.folio
                      AND d.code_sii IN ('33', '34')
                      AND coalesce(d.canceled, 0) = 0
                    ORDER BY d.emission_date DESC, d.bsale_document_id DESC
                    LIMIT 1;
                END IF;

                IF v_bsale_for_candidate IS NOT NULL THEN
                    v_resolved_invoice_id := cuentas_por_pagar.ensure_sii_obligation_recognized(
                        v_company,
                        v_bsale_for_candidate,
                        'MANUAL_DUE_DATE'
                    );
                END IF;
            END IF;

            -- Si p_due_date IS NULL o el candidato no posee documento Bsale SII, no reconocer:
            -- persistir únicamente en pending_due_dates + due_date_audit.
            IF v_resolved_invoice_id IS NULL THEN
                SELECT x.due_date INTO v_old FROM public.cxp_receipt_due_dates() x WHERE x.candidate_id = p_candidate_id;

                INSERT INTO cuentas_por_pagar.due_date_audit(
                    company_id, issuer_rut, document_type, document_folio, supplier_id,
                    old_due_date, new_due_date, actor_id, source
                )
                VALUES (
                    v_company, v_candidate.issuer_rut, 'FA', v_candidate.folio, v_candidate.supplier_id,
                    v_old, p_due_date, v_actor, 'MANUAL'
                );

                INSERT INTO cuentas_por_pagar.pending_due_dates(
                    company_id, issuer_rut, document_type, document_folio, supplier_id, due_date, updated_by
                )
                VALUES (
                    v_company, v_candidate.issuer_rut, 'FA', v_candidate.folio, v_candidate.supplier_id, p_due_date, v_actor
                )
                ON CONFLICT (company_id, issuer_rut, document_type, document_folio) DO UPDATE
                    SET due_date = EXCLUDED.due_date, updated_by = EXCLUDED.updated_by, updated_at = now()
                    WHERE cuentas_por_pagar.pending_due_dates.supplier_id = EXCLUDED.supplier_id;

                IF NOT FOUND THEN
                    RAISE EXCEPTION 'El proveedor de la corrección no coincide' USING ERRCODE = 'P0001';
                END IF;

                RETURN jsonb_build_object(
                    'candidate_id', p_candidate_id,
                    'invoice_id', NULL,
                    'bsale_document_id', p_bsale_document_id,
                    'due_date', p_due_date,
                    'source', 'MANUAL'
                );
            END IF;
        END IF;
    ELSIF v_resolved_invoice_id IS NULL AND p_bsale_document_id IS NOT NULL THEN
        IF p_due_date IS NULL THEN
            -- Guardar fecha NULL nunca genera reconocimiento financiero.
            SELECT i.id INTO v_resolved_invoice_id
            FROM cuentas_por_pagar.invoices i
            WHERE i.company_id = v_company
              AND (
                  i.source_bsale_document_id = p_bsale_document_id
                  OR (
                      i.issuer_rut = v_doc.issuer_rut_normalized
                      AND i.document_folio = v_doc_folio
                      AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
                  )
              )
            ORDER BY (i.source_bsale_document_id = p_bsale_document_id) DESC, i.created_at ASC
            LIMIT 1;

            IF v_resolved_invoice_id IS NULL THEN
                RETURN jsonb_build_object(
                    'candidate_id', NULL,
                    'invoice_id', NULL,
                    'bsale_document_id', p_bsale_document_id,
                    'due_date', NULL,
                    'source', 'MANUAL'
                );
            END IF;
        ELSE
            v_resolved_invoice_id := cuentas_por_pagar.ensure_sii_obligation_recognized(
                v_company,
                p_bsale_document_id,
                'MANUAL_DUE_DATE'
            );
        END IF;
    END IF;

    SELECT * INTO v_invoice
    FROM cuentas_por_pagar.invoices
    WHERE id = v_resolved_invoice_id
      AND company_id = v_company
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001';
    END IF;

    IF p_candidate_id IS NOT NULL THEN
        IF v_invoice.supplier_id <> v_candidate.supplier_id
            OR v_invoice.issuer_rut <> v_candidate.issuer_rut
            OR v_invoice.document_folio <> v_candidate.folio
            OR v_invoice.document_type NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
            RAISE EXCEPTION 'Identidad de factura incompatible entre candidate_id e invoice_id' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF p_bsale_document_id IS NOT NULL THEN
        IF v_invoice.issuer_rut IS DISTINCT FROM v_doc.issuer_rut_normalized
            OR v_invoice.document_folio IS DISTINCT FROM v_doc_folio
            OR (v_invoice.source_bsale_document_id IS NOT NULL AND v_invoice.source_bsale_document_id IS DISTINCT FROM p_bsale_document_id) THEN
            RAISE EXCEPTION 'Identidad de factura incompatible entre invoice_id y bsale_document_id' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF p_due_date IS NOT NULL AND v_invoice.issue_date IS NOT NULL AND p_due_date < v_invoice.issue_date THEN
        RAISE EXCEPTION 'El vencimiento no puede ser anterior a la emisión' USING ERRCODE = 'P0001';
    END IF;

    IF v_invoice.due_date IS DISTINCT FROM p_due_date THEN
        INSERT INTO cuentas_por_pagar.due_date_audit(
            company_id, issuer_rut, document_type, document_folio, supplier_id,
            invoice_id, old_due_date, new_due_date, actor_id, allow_validated, source
        )
        VALUES (
            v_company, v_invoice.issuer_rut, v_invoice.document_type, v_invoice.document_folio,
            v_invoice.supplier_id, v_invoice.id, v_invoice.due_date, p_due_date, v_actor,
            v_invoice.validation_status = 'VALIDATED', 'MANUAL'
        );

        UPDATE cuentas_por_pagar.invoices
        SET due_date = p_due_date
        WHERE id = v_invoice.id
          AND company_id = v_company
        RETURNING * INTO v_updated;
    ELSE
        v_updated := v_invoice;
        INSERT INTO cuentas_por_pagar.due_date_audit(
            company_id, issuer_rut, document_type, document_folio, supplier_id,
            invoice_id, old_due_date, new_due_date, actor_id, allow_validated, source
        )
        VALUES (
            v_company, v_invoice.issuer_rut, v_invoice.document_type, v_invoice.document_folio,
            v_invoice.supplier_id, v_invoice.id, v_invoice.due_date, p_due_date, v_actor,
            v_invoice.validation_status = 'VALIDATED', 'MANUAL'
        );
    END IF;

    IF v_invoice.origin = 'RECEIPT' AND v_invoice.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
        INSERT INTO cuentas_por_pagar.pending_due_dates(
            company_id, issuer_rut, document_type, document_folio, supplier_id, due_date, updated_by
        )
        VALUES (
            v_company, v_invoice.issuer_rut, 'FA', v_invoice.document_folio, v_invoice.supplier_id, p_due_date, v_actor
        )
        ON CONFLICT (company_id, issuer_rut, document_type, document_folio) DO UPDATE
            SET due_date = EXCLUDED.due_date, updated_by = EXCLUDED.updated_by, updated_at = now()
            WHERE cuentas_por_pagar.pending_due_dates.supplier_id = EXCLUDED.supplier_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'El proveedor de la corrección no coincide' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'candidate_id', p_candidate_id,
        'invoice_id', v_invoice.id,
        'bsale_document_id', p_bsale_document_id,
        'due_date', v_updated.due_date,
        'validation_status', v_updated.validation_status,
        'source', 'MANUAL'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_set_due_date(uuid, uuid, date, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_set_due_date(uuid, uuid, date, bigint) TO authenticated;

NOTIFY pgrst, 'reload schema';
