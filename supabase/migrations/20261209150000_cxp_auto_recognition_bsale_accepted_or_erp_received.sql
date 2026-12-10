-- CxP-10.18: Adecuar CxP-05 (try_auto_recognize_invoices) a las reglas aprobadas:
-- 1) Reconocer automáticamente facturas válidas con estados tributarios verificados en Bsale
--    (ACD, ERM, PAG sin reclamo SII), sin interpretar 'PAG' como pago efectivo.
-- 2) Incorporar RFX junto a RCD, RFP, RFT, ANU, REC, RECHAZADO, ANULADO como reclamo bloqueante.
-- 3) Reconocer automáticamente facturas válidas con recepción completada en el ERP,
--    aunque su sii_status en Bsale sea NULL o pendiente.
-- 4) Mantener en Emitidas por SII las facturas sin evidencia tributaria en Bsale ni recepción en ERP.
-- 5) Preservar intactas obligaciones ya reconocidas manualmente (vencimientos, pagos, programaciones).

CREATE OR REPLACE FUNCTION cuentas_por_pagar.try_auto_recognize_invoices(
    p_company_id uuid,
    p_bsale_document_ids bigint[] DEFAULT NULL,
    p_receipt_id uuid DEFAULT NULL,
    p_trigger_source text DEFAULT 'BSALE_SYNC'
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_settings cuentas_por_pagar.auto_recognition_settings%ROWTYPE;
    v_cand record;
    v_doc_count integer;
    v_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_sii_tokens text[];
    v_sii_status_text text;
    v_has_sii_claim boolean;
    v_is_bsale_accepted boolean;
    v_sup_count integer;
    v_supplier_id uuid;
    v_inv_count integer;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_id uuid;
    v_rcpt record;
    v_has_receipts boolean;
    v_has_erp_completed_receipt boolean;
    v_service_evidence record;
    v_purchase_type text;
    v_service_delivery_status text;
    v_service_description text;
    v_post_warning_key text;
    v_sii_total numeric(18,2);
    v_net_amount numeric(18,2);
    v_tax_amount numeric(18,2);
    v_diff numeric(18,2);
    v_nc_amount numeric(18,2);
    v_nd_amount numeric(18,2);
    v_due_date date;
    v_origin text;
    v_discrepancy_status text;
    v_discrepancy_note text;
    v_has_hist_excel boolean;
    v_has_payments_or_schedules boolean;
    v_recognized_count integer := 0;
    v_flagged_count integer := 0;
    v_skipped_count integer := 0;
    v_evidence jsonb;
    v_rule text;
BEGIN
    IF p_company_id IS NULL OR p_company_id <> v_caylo_id THEN
        RETURN jsonb_build_object('enabled', false, 'reason', 'NON_CAYLO', 'recognized', 0);
    END IF;

    SELECT * INTO v_settings
    FROM cuentas_por_pagar.auto_recognition_settings
    WHERE company_id = p_company_id;

    IF NOT FOUND OR NOT v_settings.enabled OR v_settings.activation_cutoff_date IS NULL THEN
        RETURN jsonb_build_object('enabled', false, 'reason', 'DISABLED_OR_NO_CUTOFF', 'recognized', 0);
    END IF;

    INSERT INTO cuentas_por_pagar.auto_recognition_capabilities (transaction_id, backend_pid)
    VALUES (txid_current(), pg_backend_pid())
    ON CONFLICT (transaction_id, backend_pid) DO NOTHING;

    FOR v_cand IN
        WITH targets AS (
            SELECT DISTINCT
                d.issuer_rut_normalized AS rut,
                regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') AS folio
            FROM integraciones.bsale_third_party_documents d
            WHERE p_bsale_document_ids IS NOT NULL
              AND d.company_id = p_company_id
              AND d.bsale_document_id = ANY(p_bsale_document_ids)
              AND d.code_sii IN ('33', '34')
            UNION
            SELECT DISTINCT
                upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) AS rut,
                regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') AS folio
            FROM logistica.purchase_receipts r
            JOIN adquisiciones.purchase_orders p ON p.id = r.purchase_order_id AND p.company_id = r.company_id
            JOIN adquisiciones.suppliers s ON s.id = p.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
            WHERE p_receipt_id IS NOT NULL
              AND r.id = p_receipt_id
              AND r.company_id = p_company_id
              AND r.document_type = 'FA'
              AND r.receiving_type = 'WAREHOUSE'
              AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
            UNION
            SELECT DISTINCT e.issuer_rut AS rut, e.document_folio AS folio
            FROM (
                SELECT issuer_rut, document_folio
                FROM cuentas_por_pagar.auto_recognition_events
                WHERE company_id = p_company_id
                  AND outcome = 'ERROR'
                  AND resolved_at IS NULL
                  AND created_at >= now() - interval '7 days'
                  AND issuer_rut IS NOT NULL
                  AND document_folio IS NOT NULL
                ORDER BY created_at DESC
                LIMIT 20
            ) e
        )
        SELECT rut, folio
        FROM targets
        WHERE rut ~ '^[0-9]{7,8}[0-9K]$'
          AND folio ~ '^[0-9]+$'
        ORDER BY rut, folio
    LOOP
        PERFORM pg_advisory_xact_lock(
            hashtextextended('cxp:' || v_cand.rut || ':' || v_cand.folio, 0)
        );

        UPDATE cuentas_por_pagar.auto_recognition_events
        SET resolved_at = now()
        WHERE company_id = p_company_id
          AND issuer_rut = v_cand.rut
          AND document_folio = v_cand.folio
          AND outcome = 'ERROR'
          AND resolved_at IS NULL;

        -- 1. Verificar documento tributario SII/Bsale inequívoco
        SELECT count(*)::integer INTO v_doc_count
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = p_company_id
          AND d.issuer_rut_normalized = v_cand.rut
          AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_cand.folio
          AND d.code_sii IN ('33', '34')
          AND coalesce(d.canceled, 0) = 0;

        IF v_doc_count > 1 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        v_doc := NULL;
        IF v_doc_count = 1 THEN
            SELECT * INTO v_doc
            FROM integraciones.bsale_third_party_documents d
            WHERE d.company_id = p_company_id
              AND d.issuer_rut_normalized = v_cand.rut
              AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_cand.folio
              AND d.code_sii IN ('33', '34')
              AND coalesce(d.canceled, 0) = 0
            LIMIT 1;
        END IF;

        -- Normalización de sii_status (text[]). 'PAG' NO bloquea ni constituye pago efectivo.
        SELECT coalesce(array_agg(upper(btrim(tok))), ARRAY[]::text[])
        INTO v_sii_tokens
        FROM unnest(coalesce(v_doc.sii_status, ARRAY[]::text[])) AS tok
        WHERE nullif(btrim(tok), '') IS NOT NULL;

        v_sii_status_text := nullif(array_to_string(v_sii_tokens, ' '), '');
        v_has_sii_claim := (v_sii_tokens && ARRAY['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]);
        v_is_bsale_accepted := NOT v_has_sii_claim AND (v_sii_tokens && ARRAY['ACD', 'ERM', 'PAG']::text[]);

        -- 2. Verificar existencia previa en cuentas_por_pagar.invoices
        SELECT count(*)::integer INTO v_inv_count
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = p_company_id
          AND i.issuer_rut = v_cand.rut
          AND i.document_folio = v_cand.folio
          AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34');

        IF v_inv_count > 1 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        v_existing := NULL;
        IF v_inv_count = 1 THEN
            SELECT * INTO v_existing
            FROM cuentas_por_pagar.invoices i
            WHERE i.company_id = p_company_id
              AND i.issuer_rut = v_cand.rut
              AND i.document_folio = v_cand.folio
              AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
            FOR UPDATE;

            -- Si ya fue reconocida automáticamente y el DTE fue anulado o reclamado posteriormente en SII:
            -- conservar validation_status = 'VALIDATED' y saldos intactos, registrando advertencia idempotente.
            IF v_existing.validation_status = 'VALIDATED'
               AND v_existing.auto_recognized = true
               AND (v_doc_count = 0 OR coalesce(v_doc.canceled, 0) <> 0 OR v_has_sii_claim) THEN
                v_post_warning_key := coalesce(v_sii_status_text, 'ANULADO/SIN_VIGENCIA')
                    || '|canceled=' || coalesce(v_doc.canceled, 0)::text;

                IF coalesce(v_existing.auto_recognition_evidence -> 'post_recognition_sii_warning' ->> 'warning_key', '') IS DISTINCT FROM v_post_warning_key THEN
                    UPDATE cuentas_por_pagar.invoices
                    SET discrepancy_status = CASE
                            WHEN discrepancy_status = 'NONE' THEN 'RESOLVED'
                            ELSE discrepancy_status
                        END,
                        discrepancy_resolution_note = left(
                            coalesce(nullif(btrim(discrepancy_resolution_note), '') || ' | ', '') ||
                            'Advertencia tributaria posterior al reconocimiento (' || coalesce(v_sii_status_text, 'ANULADO/SIN_VIGENCIA') || '); deuda conservada para revisión administrativa (sin pago automático).',
                            1000
                        ),
                        auto_recognition_evidence = coalesce(auto_recognition_evidence, '{}'::jsonb) || jsonb_build_object(
                            'post_recognition_sii_warning', jsonb_build_object(
                                'warning_key', v_post_warning_key,
                                'detected_at', now(),
                                'sii_status', v_doc.sii_status,
                                'canceled', v_doc.canceled,
                                'trigger_source', p_trigger_source
                            )
                        )
                    WHERE id = v_existing.id AND company_id = p_company_id;

                    INSERT INTO cuentas_por_pagar.auto_recognition_events (
                        company_id, bsale_document_id, receipt_id, invoice_id, issuer_rut, document_type, document_folio,
                        trigger_source, outcome, rule_code, sii_status_snapshot, sii_total_amount_clp, tolerance_clp
                    ) VALUES (
                        p_company_id, v_doc.bsale_document_id, p_receipt_id, v_existing.id, v_cand.rut, coalesce(v_doc.code_sii, v_existing.document_type), v_cand.folio,
                        p_trigger_source, 'FLAGGED_POST_CHANGE', 'POST_RECOGNITION_SII_CHANGE', v_sii_status_text, v_doc.total_amount, v_settings.monetary_tolerance_clp
                    );
                    v_flagged_count := v_flagged_count + 1;
                ELSE
                    v_skipped_count := v_skipped_count + 1;
                END IF;
                CONTINUE;
            END IF;

            -- No sobrescribir facturas ya reconocidas manualmente/validadas, reabiertas o con pagos/programaciones
            SELECT (
                EXISTS (
                    SELECT 1 FROM cuentas_por_pagar.invoice_payments p
                    WHERE p.company_id = p_company_id AND p.invoice_id = v_existing.id
                )
                OR EXISTS (
                    SELECT 1 FROM cuentas_por_pagar.invoice_payment_schedules s
                    WHERE s.company_id = p_company_id AND s.invoice_id = v_existing.id
                )
            ) INTO v_has_payments_or_schedules;

            IF v_existing.validation_status <> 'PENDING'
               OR v_existing.reopened_at IS NOT NULL
               OR v_existing.discrepancy_status = 'UNRESOLVED'
               OR v_has_payments_or_schedules THEN
                v_skipped_count := v_skipped_count + 1;
                CONTINUE;
            END IF;
        END IF;

        IF v_doc_count <> 1 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        -- 3. Corte de activación, vigencia SII y exclusión de deuda histórica Excel
        IF v_doc.emission_date <= v_settings.activation_cutoff_date OR coalesce(v_doc.total_amount, 0) <= 0 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        IF v_has_sii_claim THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        SELECT (
            EXISTS (
                SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hp
                WHERE hp.company_id = p_company_id
                  AND hp.issuer_rut_normalized = v_cand.rut
                  AND hp.document_folio = v_cand.folio
            )
            OR EXISTS (
                SELECT 1 FROM cuentas_por_pagar.historical_pending_excel_records hpe
                WHERE hpe.company_id = p_company_id
                  AND hpe.issuer_rut_normalized = v_cand.rut
                  AND hpe.document_folio = v_cand.folio
            )
        ) INTO v_has_hist_excel;

        IF v_has_hist_excel THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        -- 4. Resolver proveedor único y activo en maestro por RUT normalizado
        SELECT
            count(*)::integer,
            (array_agg(s.id ORDER BY (s.company_id = p_company_id) DESC, s.id))[1]
        INTO v_sup_count, v_supplier_id
        FROM adquisiciones.suppliers s
        WHERE (s.company_id IS NULL OR s.company_id = p_company_id)
          AND coalesce(s.supplier_kind, 'REAL') = 'REAL'
          AND coalesce(s.is_active, true) = true
          AND coalesce(s.status, 'ACTIVE') = 'ACTIVE'
          AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_cand.rut;

        IF v_sup_count <> 1 OR v_supplier_id IS NULL THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        -- 5. Consultar recepciones completadas en ERP (Bodega y Servicios)
        SELECT
            count(*)::integer AS receipt_count,
            coalesce(sum(r.receipt_total_gross), 0)::numeric(18,2) AS receipt_total_gross,
            array_agg(r.id ORDER BY r.id) AS receipt_ids
        INTO v_rcpt
        FROM logistica.purchase_receipts r
        JOIN adquisiciones.purchase_orders p ON p.id = r.purchase_order_id AND p.company_id = r.company_id
        JOIN adquisiciones.suppliers s ON s.id = p.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
        WHERE r.company_id = p_company_id
          AND r.status = 'COMPLETED'
          AND r.document_type = 'FA'
          AND nullif(btrim(r.document_number), '') IS NOT NULL
          AND r.receiving_type = 'WAREHOUSE'
          AND coalesce(p.is_active, true) = true
          AND coalesce(p.po_type, 'PRODUCTOS') <> 'SERVICIOS'
          AND p.status NOT IN ('CANCELADA', 'RECHAZADA', 'BORRADOR')
          AND p.receipt_status IN ('RECEPCION_TOTAL', 'RECEPCION_PARCIAL')
          AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_cand.rut
          AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
          AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_cand.folio;

        SELECT
            count(*)::integer AS service_matches,
            bool_or(r.receiving_type = 'OFFICE' AND r.status = 'COMPLETED') AS has_office_completed
        INTO v_service_evidence
        FROM logistica.purchase_receipts r
        JOIN adquisiciones.purchase_orders p ON p.id = r.purchase_order_id AND p.company_id = r.company_id
        JOIN adquisiciones.suppliers s ON s.id = p.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
        WHERE r.company_id = p_company_id
          AND r.status = 'COMPLETED'
          AND r.document_type = 'FA'
          AND coalesce(p.is_active, true) = true
          AND p.status NOT IN ('CANCELADA', 'RECHAZADA', 'BORRADOR')
          AND (r.receiving_type = 'OFFICE' OR coalesce(p.po_type, 'PRODUCTOS') = 'SERVICIOS')
          AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_cand.rut
          AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
          AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_cand.folio;

        v_has_receipts := coalesce(v_rcpt.receipt_count, 0) > 0;
        v_has_erp_completed_receipt := v_has_receipts OR coalesce(v_service_evidence.has_office_completed, false);

        -- Criterio aprobado CxP-10.18:
        -- Evidencia tributaria válida en Bsale (ACD, ERM, PAG sin reclamo) O recepción completada en ERP.
        -- Las demás (ej. sii_status NULL sin recepción) permanecen en Emitidas por SII.
        IF NOT (v_is_bsale_accepted OR v_has_erp_completed_receipt) THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        IF coalesce(v_service_evidence.service_matches, 0) > 0 AND NOT v_has_receipts THEN
            v_purchase_type := 'SERVICES';
            v_service_delivery_status := CASE WHEN coalesce(v_service_evidence.has_office_completed, false) THEN 'DELIVERED' ELSE 'PENDING' END;
            v_service_description := coalesce(nullif(btrim(v_doc.client_activity), ''), 'Servicio facturado Bsale');
        ELSE
            v_purchase_type := 'PRODUCTS';
            v_service_delivery_status := NULL;
            v_service_description := NULL;
        END IF;

        v_sii_total := round(v_doc.total_amount, 2);
        v_diff := CASE
            WHEN v_has_receipts THEN abs(round(v_sii_total, 0) - round(v_rcpt.receipt_total_gross, 0))
            ELSE 0
        END;

        -- 6. Vincular NC/ND verificables
        SELECT
            coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '61'), 0)::numeric(18,2),
            coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '56'), 0)::numeric(18,2)
        INTO v_nc_amount, v_nd_amount
        FROM integraciones.bsale_third_party_documents n
        WHERE n.company_id = p_company_id
          AND n.issuer_rut_normalized = v_cand.rut
          AND n.code_sii IN ('61', '56')
          AND coalesce(n.canceled, 0) = 0
          AND n.total_amount > 0
          AND NOT (
              coalesce(
                  (SELECT array_agg(upper(btrim(tok))) FROM unnest(coalesce(n.sii_status, ARRAY[]::text[])) AS tok WHERE nullif(btrim(tok), '') IS NOT NULL),
                  ARRAY[]::text[]
              ) && ARRAY['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]
          )
          AND jsonb_typeof(n.raw_json -> 'references') = 'array'
          AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(n.raw_json -> 'references') ref
              WHERE btrim(coalesce(ref ->> 'codeSii', ref ->> 'TpoDocRef', '')) = v_doc.code_sii
                AND regexp_replace(btrim(coalesce(ref ->> 'number', ref ->> 'FolioRef', '')), '^0+([0-9])', '\1') = v_cand.folio
          );

        IF round(v_sii_total - v_nc_amount + v_nd_amount, 2) <= 0 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        v_due_date := CASE
            WHEN NULLIF(v_doc.raw_json ->> 'expirationDate', '') ~ '^[0-9]+$'
            THEN (to_timestamp((v_doc.raw_json ->> 'expirationDate')::double precision) AT TIME ZONE 'America/Santiago')::date
            ELSE NULL
        END;
        IF v_due_date IS NOT NULL AND v_due_date < v_doc.emission_date THEN
            v_due_date := NULL;
        END IF;

        IF round(coalesce(v_doc.net_amount, 0) + coalesce(v_doc.iva_amount, 0), 2) = v_sii_total THEN
            v_net_amount := round(v_doc.net_amount, 2);
            v_tax_amount := round(v_doc.iva_amount, 2);
        ELSE
            v_net_amount := NULL;
            v_tax_amount := NULL;
        END IF;

        v_origin := CASE WHEN v_has_receipts THEN 'RECEIPT' ELSE 'BSALE_SYNC' END;

        IF NOT v_has_receipts THEN
            v_discrepancy_status := 'NONE';
            v_discrepancy_note := NULL;
            v_rule := 'AUTO_BSALE_ACCEPTED_WITHOUT_RECEIPT';
        ELSIF v_diff = 0 THEN
            v_discrepancy_status := 'NONE';
            v_discrepancy_note := NULL;
            v_rule := CASE
                WHEN v_is_bsale_accepted THEN 'AUTO_SII_EXACT_MATCH'
                ELSE 'AUTO_ERP_RECEIPT_PENDING_BSALE'
            END;
        ELSIF v_diff <= v_settings.monetary_tolerance_clp THEN
            v_discrepancy_status := 'RESOLVED';
            v_discrepancy_note := format(
                'Advertencia informativa: diferencia SII vs. Bodega de $%s CLP dentro de tolerancia ($%s CLP).',
                v_diff::bigint,
                v_settings.monetary_tolerance_clp::bigint
            );
            v_rule := 'AUTO_SII_WITHIN_TOLERANCE';
        ELSE
            v_discrepancy_status := 'RESOLVED';
            v_discrepancy_note := format(
                'Advertencia informativa: diferencia SII vs. Bodega de $%s CLP (> tolerancia $%s CLP); reconocida por regla directa SII/ERP.',
                v_diff::bigint,
                v_settings.monetary_tolerance_clp::bigint
            );
            v_rule := 'AUTO_SII_WITH_MONETARY_WARNING';
        END IF;

        v_evidence := jsonb_build_object(
            'bsale_document_id', v_doc.bsale_document_id,
            'code_sii', v_doc.code_sii,
            'sii_status', v_doc.sii_status,
            'bsale_accepted', v_is_bsale_accepted,
            'erp_receipt_completed', v_has_erp_completed_receipt,
            'recognition_pathway', CASE
                WHEN v_is_bsale_accepted AND v_has_erp_completed_receipt THEN 'BSALE_ACCEPTED_AND_ERP_RECEIVED'
                WHEN v_is_bsale_accepted THEN 'BSALE_ACCEPTED'
                ELSE 'ERP_RECEIPT_COMPLETED'
            END,
            'sii_total_clp', v_sii_total,
            'receipt_ids', coalesce(v_rcpt.receipt_ids, ARRAY[]::uuid[]),
            'receipt_count', coalesce(v_rcpt.receipt_count, 0),
            'receipt_total_gross_clp', CASE WHEN v_has_receipts THEN v_rcpt.receipt_total_gross ELSE NULL END,
            'monetary_difference_clp', CASE WHEN v_has_receipts THEN v_diff ELSE NULL END,
            'tolerance_clp', v_settings.monetary_tolerance_clp,
            'within_tolerance', CASE WHEN v_has_receipts THEN (v_diff <= v_settings.monetary_tolerance_clp) ELSE NULL END,
            'trigger_source', p_trigger_source
        );

        IF v_existing.id IS NOT NULL THEN
            UPDATE cuentas_por_pagar.invoices
            SET
                issue_date = coalesce(issue_date, v_doc.emission_date),
                due_date = coalesce(due_date, v_due_date),
                net_amount = coalesce(net_amount, v_net_amount),
                tax_amount = coalesce(tax_amount, v_tax_amount),
                total_amount = coalesce(nullif(total_amount, 0), v_sii_total),
                credit_note_amount_clp = greatest(coalesce(credit_note_amount_clp, 0), v_nc_amount),
                debit_note_amount_clp = greatest(coalesce(debit_note_amount_clp, 0), v_nd_amount),
                prior_payment_status = coalesce(prior_payment_status, 'NO_PRIOR_PAYMENTS'),
                discrepancy_status = v_discrepancy_status,
                discrepancy_resolution_note = coalesce(discrepancy_resolution_note, v_discrepancy_note),
                source_bsale_document_id = coalesce(source_bsale_document_id, v_doc.bsale_document_id),
                validation_status = 'VALIDATED',
                auto_recognized = true,
                auto_recognized_at = now(),
                auto_recognition_rule = v_rule,
                auto_recognition_evidence = v_evidence
            WHERE id = v_existing.id AND company_id = p_company_id
            RETURNING id INTO v_inv_id;
        ELSE
            INSERT INTO cuentas_por_pagar.invoices (
                company_id,
                supplier_id,
                issuer_rut,
                document_type,
                document_folio,
                issue_date,
                due_date,
                net_amount,
                tax_amount,
                total_amount,
                credit_note_amount_clp,
                debit_note_amount_clp,
                prior_payment_status,
                origin,
                validation_status,
                discrepancy_status,
                discrepancy_resolution_note,
                purchase_type,
                service_description,
                service_delivery_status,
                auto_recognized,
                auto_recognized_at,
                auto_recognition_rule,
                auto_recognition_evidence,
                source_bsale_document_id
            )
            VALUES (
                p_company_id,
                v_supplier_id,
                v_cand.rut,
                v_doc.code_sii,
                v_cand.folio,
                v_doc.emission_date,
                v_due_date,
                v_net_amount,
                v_tax_amount,
                v_sii_total,
                v_nc_amount,
                v_nd_amount,
                'NO_PRIOR_PAYMENTS',
                v_origin,
                'PENDING',
                v_discrepancy_status,
                v_discrepancy_note,
                v_purchase_type,
                v_service_description,
                v_service_delivery_status,
                true,
                now(),
                v_rule,
                v_evidence,
                v_doc.bsale_document_id
            )
            ON CONFLICT (company_id, issuer_rut, document_type, document_folio) DO NOTHING
            RETURNING id INTO v_inv_id;
        END IF;

        IF v_inv_id IS NOT NULL THEN
            IF v_has_receipts THEN
                INSERT INTO cuentas_por_pagar.invoice_receipt_links (company_id, invoice_id, receipt_id)
                SELECT p_company_id, v_inv_id, rid
                FROM unnest(v_rcpt.receipt_ids) rid
                ON CONFLICT (invoice_id, receipt_id) WHERE receipt_id IS NOT NULL DO NOTHING;
            END IF;

            UPDATE cuentas_por_pagar.invoices
            SET validation_status = 'VALIDATED',
                discrepancy_status = v_discrepancy_status,
                discrepancy_resolution_note = coalesce(discrepancy_resolution_note, v_discrepancy_note)
            WHERE id = v_inv_id AND company_id = p_company_id AND validation_status <> 'VALIDATED';

            INSERT INTO cuentas_por_pagar.auto_recognition_events (
                company_id, bsale_document_id, receipt_id, invoice_id, issuer_rut, document_type, document_folio,
                trigger_source, outcome, rule_code, sii_status_snapshot, sii_total_amount_clp,
                receipt_total_amount_clp, monetary_difference_clp, tolerance_clp, evidence
            ) VALUES (
                p_company_id, v_doc.bsale_document_id, p_receipt_id, v_inv_id, v_cand.rut, v_doc.code_sii, v_cand.folio,
                p_trigger_source, 'RECOGNIZED', v_rule, v_sii_status_text, v_sii_total,
                CASE WHEN v_has_receipts THEN v_rcpt.receipt_total_gross ELSE NULL END,
                CASE WHEN v_has_receipts THEN v_diff ELSE NULL END,
                v_settings.monetary_tolerance_clp, v_evidence
            );
            v_recognized_count := v_recognized_count + 1;
        END IF;
    END LOOP;

    DELETE FROM cuentas_por_pagar.auto_recognition_capabilities
    WHERE transaction_id = txid_current()
      AND backend_pid = pg_backend_pid();

    RETURN jsonb_build_object(
        'enabled', true,
        'recognized', v_recognized_count,
        'flagged_post_change', v_flagged_count,
        'skipped', v_skipped_count
    );
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.try_auto_recognize_invoices(uuid, bigint[], uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cuentas_por_pagar.try_auto_recognize_invoices(uuid, bigint[], uuid, text) TO service_role;
