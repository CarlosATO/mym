-- CxP-10.4: Simplificación del reconocimiento automático de obligaciones (SII/Bsale como fuente documental y monetaria)
-- NOTA: Mantiene auto_recognition_settings.enabled = false hasta su activación explícita.
-- Reglas:
--   1. SII/Bsale (DTE 33/34 vigente, no anulado, monto > 0, identidad única) es la fuente documental y monetaria.
--   2. No exige recepción completa, parcial ni existencia de recepción en Bodega.
--   3. No exige exclusivamente [ERM]; acepta sii_status NULL/vacío o cualquier estado vigente sin reclamo/pago/rechazo.
--   4. Corrige el tratamiento de integraciones.bsale_third_party_documents.sii_status como text[] (no text).
--   5. Las diferencias monetarias (clasificadas con tolerancia configurable, ej. $30.000 CLP) y las recepciones
--      parciales/ausentes se registran como advertencia en evidencia/nota, sin bloquear el reconocimiento.
--   6. Conserva exclusión de históricos Excel, duplicados, anulados, rechazados (RCD/RFP/RFT/ANU/REC) y PAG.
--   7. Mantiene idempotencia, atomicidad, permisos, aislamiento empresarial Caylo y trazabilidad de NC/ND.

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_origin_check;

ALTER TABLE cuentas_por_pagar.invoices
    ADD CONSTRAINT invoices_origin_check
    CHECK (origin = ANY (ARRAY['MANUAL'::text, 'RECEIPT'::text, 'HISTORICAL_IMPORT'::text, 'BSALE_SYNC'::text]));

CREATE OR REPLACE FUNCTION cuentas_por_pagar.prepare_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_is_auto_ctx boolean := (
        NEW.auto_recognized = true
        AND EXISTS (
            SELECT 1
            FROM cuentas_por_pagar.auto_recognition_capabilities cap
            WHERE cap.transaction_id = txid_current()
              AND cap.backend_pid = pg_backend_pid()
        )
    );
    v_supplier_company uuid;
    v_supplier_rut text;
    v_doc_type text;
    v_doc_number text;
    v_storage_exists boolean;
BEGIN
    NEW.issuer_rut := upper(regexp_replace(NEW.issuer_rut, '[.[:space:]-]', '', 'g'));
    NEW.document_type := upper(btrim(NEW.document_type));
    IF NEW.document_folio IS NOT NULL THEN
        NEW.document_folio := regexp_replace(btrim(NEW.document_folio), '^0+([0-9])', '\1');
    END IF;
    NEW.credit_note_amount_clp := round(coalesce(NEW.credit_note_amount_clp, 0), 2);
    NEW.debit_note_amount_clp := round(coalesce(NEW.debit_note_amount_clp, 0), 2);

    SELECT company_id, upper(regexp_replace(coalesce(nullif(btrim(rut), ''), nullif(btrim(rut_normalized), '')), '[.[:space:]-]', '', 'g'))
    INTO v_supplier_company, v_supplier_rut FROM adquisiciones.suppliers WHERE id = NEW.supplier_id;
    IF NOT FOUND OR (v_supplier_company IS NOT NULL AND v_supplier_company <> NEW.company_id) THEN
        RAISE EXCEPTION 'Proveedor inexistente o de otra empresa' USING ERRCODE = '23514';
    END IF;
    IF v_supplier_rut ~ '^[0-9]{7,8}[0-9K]$' AND v_supplier_rut <> NEW.issuer_rut THEN
        RAISE EXCEPTION 'RUT emisor incompatible con el proveedor' USING ERRCODE = '23514';
    END IF;
    IF NEW.receipt_document_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM logistica.receipt_documents d JOIN logistica.purchase_receipts r ON r.id = d.receipt_id
        JOIN adquisiciones.purchase_orders p ON p.id = r.purchase_order_id
        WHERE d.id = NEW.receipt_document_id AND d.company_id = NEW.company_id AND r.company_id = NEW.company_id
          AND p.company_id = NEW.company_id AND p.supplier_id = NEW.supplier_id
    ) THEN RAISE EXCEPTION 'Documento de recepción incompatible' USING ERRCODE = '23514'; END IF;
    IF NEW.receipt_document_id IS NOT NULL THEN
        SELECT document_type, document_number INTO v_doc_type, v_doc_number
        FROM logistica.receipt_documents WHERE id = NEW.receipt_document_id;
        IF v_doc_type = 'FA' AND (
            NEW.document_type NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') OR
            (btrim(v_doc_number) ~ '^[0-9]+$' AND
             regexp_replace(btrim(v_doc_number), '^0+([0-9])', '\1') <> NEW.document_folio)
        ) THEN RAISE EXCEPTION 'Identidad de factura incompatible con documento de recepción' USING ERRCODE = '23514'; END IF;
    END IF;
    IF NEW.purchase_order_document_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM adquisiciones.purchase_order_documents d JOIN adquisiciones.purchase_orders p ON p.id = d.po_id
        WHERE d.id = NEW.purchase_order_document_id AND d.company_id = NEW.company_id
          AND p.company_id = NEW.company_id AND p.supplier_id = NEW.supplier_id
    ) THEN RAISE EXCEPTION 'Documento de OC incompatible' USING ERRCODE = '23514'; END IF;
    IF NEW.purchase_order_document_id IS NOT NULL THEN
        SELECT document_type, document_number INTO v_doc_type, v_doc_number
        FROM adquisiciones.purchase_order_documents WHERE id = NEW.purchase_order_document_id;
        IF v_doc_type = 'INVOICE' AND (
            NEW.document_type NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') OR
            (btrim(v_doc_number) ~ '^[0-9]+$' AND
             regexp_replace(btrim(v_doc_number), '^0+([0-9])', '\1') <> NEW.document_folio)
        ) THEN RAISE EXCEPTION 'Identidad de factura incompatible con documento de OC' USING ERRCODE = '23514'; END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND EXISTS (
        SELECT 1 FROM cuentas_por_pagar.invoice_receipt_links l
        JOIN logistica.purchase_receipts r ON r.id = l.receipt_id
        WHERE l.invoice_id = NEW.id AND r.document_type = 'FA'
          AND (NEW.document_type NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') OR
               (btrim(r.document_number) ~ '^[0-9]+$' AND
                regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') <> NEW.document_folio))
    ) THEN RAISE EXCEPTION 'Identidad incompatible con recepción vinculada' USING ERRCODE = '23514'; END IF;

    -- CxP-10.4: Validar respaldo Bsale al incorporar/vincular (sin exigir ERM ni bloquear por sii_status NULL,
    -- y sin romper obligaciones ya validadas si el estado tributario cambia posteriormente).
    IF NEW.source_bsale_document_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.source_bsale_document_id IS DISTINCT FROM OLD.source_bsale_document_id)
       AND NOT EXISTS (
        SELECT 1
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = NEW.company_id
          AND d.bsale_document_id = NEW.source_bsale_document_id
          AND d.code_sii IN ('33', '34')
          AND d.code_sii = NEW.document_type
          AND coalesce(d.canceled, 0) = 0
          AND NOT (
              coalesce(
                  (SELECT array_agg(upper(btrim(tok))) FROM unnest(coalesce(d.sii_status, ARRAY[]::text[])) AS tok WHERE nullif(btrim(tok), '') IS NOT NULL),
                  ARRAY[]::text[]
              ) && ARRAY['PAG', 'RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]
          )
          AND round(coalesce(d.total_amount, 0), 2) = round(coalesce(NEW.total_amount, 0), 2)
          AND d.issuer_rut_normalized = NEW.issuer_rut
          AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = NEW.document_folio
    ) THEN
        RAISE EXCEPTION 'Respaldo tributario Bsale inexistente o incompatible con la identidad de la factura' USING ERRCODE = '23514';
    END IF;

    IF NEW.purchase_type = 'SERVICES'
       AND NEW.source_bsale_document_id IS NULL
       AND (NOT NEW.is_direct_expense OR nullif(btrim(coalesce(NEW.attachment_storage_path, '')), '') IS NOT NULL)
       AND (TG_OP = 'INSERT' OR NEW.attachment_storage_path IS DISTINCT FROM OLD.attachment_storage_path) THEN
        IF nullif(btrim(coalesce(NEW.attachment_storage_path, '')), '') IS NULL THEN
            RAISE EXCEPTION 'Una factura de servicios sin respaldo Bsale requiere archivo de respaldo' USING ERRCODE = '23514';
        END IF;
        IF to_regclass('storage.objects') IS NULL THEN
            RAISE EXCEPTION 'Almacenamiento privado no disponible para validar respaldo' USING ERRCODE = '23514';
        END IF;
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = ''cuentas-por-pagar'' AND o.name = $1)'
            INTO v_storage_exists
            USING NEW.attachment_storage_path;
        IF NOT coalesce(v_storage_exists, false) THEN
            RAISE EXCEPTION 'El archivo de respaldo no existe en el almacenamiento privado' USING ERRCODE = '23514';
        END IF;
    END IF;

    IF v_actor IS NULL AND NOT v_is_auto_ctx THEN
        RAISE EXCEPTION 'Se requiere un usuario autenticado para auditoría' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.validation_status <> 'PENDING'
           AND NOT v_is_auto_ctx
           AND NOT (NEW.purchase_type = 'SERVICES' AND NEW.source_bsale_document_id IS NOT NULL)
           AND NOT (NEW.is_direct_expense = true) THEN
            RAISE EXCEPTION 'Una factura nueva debe estar pendiente' USING ERRCODE = '23514';
        END IF;
        NEW.created_at := now();
        NEW.created_by := CASE WHEN v_is_auto_ctx THEN NULL ELSE v_actor END;
    ELSE
        NEW.created_at := OLD.created_at;
        NEW.created_by := OLD.created_by;
        IF (NEW.company_id, NEW.supplier_id) IS DISTINCT FROM (OLD.company_id, OLD.supplier_id)
           AND EXISTS (SELECT 1 FROM cuentas_por_pagar.invoice_receipt_links WHERE invoice_id = OLD.id) THEN
            RAISE EXCEPTION 'No se puede cambiar empresa o proveedor con vínculos existentes' USING ERRCODE = '23514';
        END IF;
        IF (NEW.credit_note_amount_clp IS DISTINCT FROM OLD.credit_note_amount_clp
            OR NEW.debit_note_amount_clp IS DISTINCT FROM OLD.debit_note_amount_clp)
           AND EXISTS (
               SELECT 1
               FROM cuentas_por_pagar.invoice_payments p
               LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
                   ON r.company_id = p.company_id AND r.payment_id = p.id
               WHERE p.company_id = OLD.company_id
                 AND p.invoice_id = OLD.id
                 AND r.id IS NULL
           ) THEN
            RAISE EXCEPTION 'No se pueden modificar notas de crédito/débito mientras existan pagos activos vigentes; anule primero los pagos activos'
                USING ERRCODE = 'P0001';
        END IF;
        IF OLD.validation_status = 'VALIDATED'
           AND NOT v_is_auto_ctx
           AND (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id, NEW.is_direct_expense, NEW.expense_category, NEW.expense_notes, NEW.direct_expense_operation_id)
               IS DISTINCT FROM
               (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type, OLD.source_bsale_document_id, OLD.is_direct_expense, OLD.expense_category, OLD.expense_notes, OLD.direct_expense_operation_id)
        THEN NEW.validation_status := 'PENDING'; END IF;
        IF OLD.validation_status = 'VALIDATED' AND NEW.validation_status = 'PENDING' AND NOT v_is_auto_ctx THEN
            NEW.reopened_at := now();
        END IF;
    END IF;

    NEW.updated_at := now();
    NEW.updated_by := CASE WHEN v_is_auto_ctx THEN NULL ELSE v_actor END;

    IF NEW.validation_status = 'VALIDATED' THEN
        IF TG_OP = 'INSERT' OR OLD.validation_status <> 'VALIDATED' THEN
            NEW.validated_at := now();
            NEW.validated_by := CASE WHEN v_is_auto_ctx THEN NULL ELSE v_actor END;
        ELSE
            NEW.validated_at := OLD.validated_at;
            NEW.validated_by := OLD.validated_by;
        END IF;
    ELSE
        NEW.validated_at := NULL;
        NEW.validated_by := NULL;
    END IF;
    RETURN NEW;
END $$;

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
    v_has_sii_claim_or_pag boolean;
    v_sup_count integer;
    v_supplier_id uuid;
    v_inv_count integer;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_id uuid;
    v_rcpt record;
    v_has_receipts boolean;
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
    v_has_payments boolean;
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

        -- 1. Verificar documento tributario SII/Bsale inequívoco (incluye anulados para flag post-cambio)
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

        -- Normalización segura de sii_status (text[] en PostgreSQL). NULL o vacío está permitido.
        SELECT coalesce(array_agg(upper(btrim(tok))), ARRAY[]::text[])
        INTO v_sii_tokens
        FROM unnest(coalesce(v_doc.sii_status, ARRAY[]::text[])) AS tok
        WHERE nullif(btrim(tok), '') IS NOT NULL;

        v_sii_status_text := nullif(array_to_string(v_sii_tokens, ' '), '');
        v_has_sii_claim_or_pag := (v_sii_tokens && ARRAY['PAG', 'RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]);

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

            -- Si ya fue reconocida automáticamente y el DTE fue anulado, rechazado o marcado PAG en SII:
            -- NO ocultar ni eliminar la deuda (conservar validation_status = 'VALIDATED' y saldos intactos),
            -- registrar advertencia administrativa idempotente y evento de auditoría solo si cambió el estado.
            IF v_existing.validation_status = 'VALIDATED'
               AND v_existing.auto_recognized = true
               AND (v_doc_count = 0 OR coalesce(v_doc.canceled, 0) <> 0 OR v_has_sii_claim_or_pag) THEN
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

            -- No sobrescribir facturas ya validadas, rechazadas, reabiertas manualmente o con pagos
            SELECT EXISTS (
                SELECT 1 FROM cuentas_por_pagar.invoice_payments p
                WHERE p.company_id = p_company_id AND p.invoice_id = v_existing.id
            ) INTO v_has_payments;

            IF v_existing.validation_status <> 'PENDING'
               OR v_existing.reopened_at IS NOT NULL
               OR v_existing.discrepancy_status = 'UNRESOLVED'
               OR v_has_payments THEN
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

        IF v_has_sii_claim_or_pag THEN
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

        -- 4. Resolver proveedor único y activo en maestro por RUT normalizado (aislamiento empresarial)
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

        -- 5. Consultar recepciones elegibles de Bodega (criterios cxp_receipt_candidates) SOLO como evidencia informativa (nunca bloqueante)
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

        -- 5b. Clasificación de servicios según evidencia existente (OC de SERVICIOS o recepción OFFICE), sin inventar reglas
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

        IF coalesce(v_service_evidence.service_matches, 0) > 0 AND coalesce(v_rcpt.receipt_count, 0) = 0 THEN
            v_purchase_type := 'SERVICES';
            v_service_delivery_status := CASE WHEN coalesce(v_service_evidence.has_office_completed, false) THEN 'DELIVERED' ELSE 'PENDING' END;
            v_service_description := coalesce(nullif(btrim(v_doc.client_activity), ''), 'Servicio facturado Bsale');
        ELSE
            v_purchase_type := 'PRODUCTS';
            v_service_delivery_status := NULL;
            v_service_description := NULL;
        END IF;

        v_has_receipts := coalesce(v_rcpt.receipt_count, 0) > 0;
        v_sii_total := round(v_doc.total_amount, 2);
        v_diff := CASE
            WHEN v_has_receipts THEN abs(round(v_sii_total, 0) - round(v_rcpt.receipt_total_gross, 0))
            ELSE 0
        END;

        -- 6. Vincular NC/ND verificables (vigentes, no anuladas ni rechazadas, coincidencia exacta de tipo DTE, RUT, folio y empresa)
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
              ) && ARRAY['RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]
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

        v_due_date := greatest(
            v_doc.emission_date,
            coalesce(
                CASE
                    WHEN NULLIF(v_doc.raw_json ->> 'expirationDate', '') ~ '^[0-9]+$'
                    THEN (to_timestamp((v_doc.raw_json ->> 'expirationDate')::double precision) AT TIME ZONE 'America/Santiago')::date
                    ELSE NULL
                END,
                v_doc.emission_date
            )
        );

        -- Respetar invoices_tax_breakdown_chk cuando haya impuesto específico o monto exento
        IF round(coalesce(v_doc.net_amount, 0) + coalesce(v_doc.iva_amount, 0), 2) = v_sii_total THEN
            v_net_amount := round(v_doc.net_amount, 2);
            v_tax_amount := round(v_doc.iva_amount, 2);
        ELSE
            v_net_amount := NULL;
            v_tax_amount := NULL;
        END IF;

        v_origin := CASE WHEN v_has_receipts THEN 'RECEIPT' ELSE 'BSALE_SYNC' END;

        -- Clasificación informativa de advertencia (sin bloquear reconocimiento ni pago, ni resolver incidencias de Bodega)
        IF NOT v_has_receipts THEN
            v_discrepancy_status := 'NONE';
            v_discrepancy_note := NULL;
            v_rule := 'AUTO_SII_WITHOUT_RECEIPT';
        ELSIF v_diff = 0 THEN
            v_discrepancy_status := 'NONE';
            v_discrepancy_note := NULL;
            v_rule := 'AUTO_SII_EXACT_MATCH';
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
                'Advertencia informativa: diferencia SII vs. Bodega de $%s CLP (> tolerancia $%s CLP); reconocida por regla directa SII/Bsale.',
                v_diff::bigint,
                v_settings.monetary_tolerance_clp::bigint
            );
            v_rule := 'AUTO_SII_WITH_MONETARY_WARNING';
        END IF;

        v_evidence := jsonb_build_object(
            'bsale_document_id', v_doc.bsale_document_id,
            'code_sii', v_doc.code_sii,
            'sii_status', v_doc.sii_status,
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
                issue_date = v_doc.emission_date,
                due_date = coalesce(due_date, v_due_date),
                net_amount = v_net_amount,
                tax_amount = v_tax_amount,
                total_amount = v_sii_total,
                credit_note_amount_clp = greatest(coalesce(credit_note_amount_clp, 0), v_nc_amount),
                debit_note_amount_clp = greatest(coalesce(debit_note_amount_clp, 0), v_nd_amount),
                prior_payment_status = 'NO_PRIOR_PAYMENTS',
                historical_initial_balance = NULL,
                historical_balance_cutoff_date = NULL,
                discrepancy_status = v_discrepancy_status,
                discrepancy_resolution_note = coalesce(discrepancy_resolution_note, v_discrepancy_note),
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

CREATE OR REPLACE FUNCTION integraciones.upsert_bsale_third_party_documents_sync(
    p_company_id uuid,
    p_documents jsonb,
    p_synced_at timestamptz DEFAULT clock_timestamp()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, integraciones, cuentas_por_pagar, public
AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_synced_at timestamptz := COALESCE(p_synced_at, clock_timestamp());
    v_invoker_role text := COALESCE(NULLIF(NULLIF(current_setting('role', true), ''), 'none'), session_user);
    v_jwt_role text := COALESCE(current_setting('request.jwt.claim.role', true), '');
    v_inserted_count integer := 0;
    v_updated_count integer := 0;
    v_upserted_bsale_ids bigint[];
    v_auto_rec_result jsonb := NULL;
    v_auto_rec_error text := NULL;
BEGIN
    IF p_company_id IS NULL THEN
        RAISE EXCEPTION 'p_company_id es obligatorio' USING ERRCODE = '23502';
    END IF;

    IF p_company_id <> v_caylo_id THEN
        RAISE EXCEPTION 'La sincronización de third_party_documents está habilitada exclusivamente para Caylo'
            USING ERRCODE = '23514';
    END IF;

    IF v_invoker_role NOT IN ('postgres', 'service_role')
       AND NOT (v_invoker_role NOT IN ('anon', 'authenticated') AND v_jwt_role = 'service_role')
    THEN
        RAISE EXCEPTION 'Acceso denegado: la escritura del espejo Bsale está restringida exclusivamente a service_role'
            USING ERRCODE = '42501';
    END IF;

    IF p_documents IS NULL OR jsonb_typeof(p_documents) <> 'array' THEN
        RAISE EXCEPTION 'p_documents debe ser un arreglo JSONB' USING ERRCODE = '22023';
    END IF;

    IF jsonb_array_length(p_documents) = 0 THEN
        RETURN jsonb_build_object(
            'company_id', p_company_id,
            'processed_count', 0,
            'inserted_count', 0,
            'updated_count', 0,
            'synced_at', v_synced_at
        );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_documents) AS d
        WHERE NULLIF(btrim(d->>'bsale_document_id'), '') IS NULL
    ) THEN
        RAISE EXCEPTION 'Todo documento del lote debe incluir bsale_document_id'
            USING ERRCODE = '23502';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_documents) AS d
        GROUP BY (d->>'bsale_document_id')::bigint
        HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION 'El lote contiene bsale_document_id duplicados'
            USING ERRCODE = '23505';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_documents) AS d
        WHERE COALESCE(d->>'code_sii', '') NOT IN ('33', '34', '61', '56')
    ) THEN
        RAISE EXCEPTION 'El lote incluye documentos con code_sii fuera del alcance permitido (33, 34, 61, 56)'
            USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_documents) AS d
        WHERE (d->>'emission_date')::date < DATE '2026-01-01'
    ) THEN
        RAISE EXCEPTION 'El lote incluye documentos emitidos antes del 2026-01-01'
            USING ERRCODE = '23514';
    END IF;

    WITH input_rows AS (
        SELECT
            p_company_id AS company_id,
            (d->>'bsale_document_id')::bigint AS bsale_document_id,
            NULLIF(btrim(d->>'bsale_href'), '') AS bsale_href,
            btrim(d->>'code_sii') AS code_sii,
            (d->>'document_number')::bigint AS document_number,
            regexp_replace(btrim(d->>'document_folio'), '^0+([0-9])', '\1') AS document_folio,
            btrim(d->>'client_code') AS client_code,
            upper(regexp_replace(COALESCE(d->>'issuer_rut_normalized', d->>'client_code', ''), '[.[:space:]-]', '', 'g')) AS issuer_rut_normalized,
            btrim(d->>'client_activity') AS client_activity,
            (d->>'emission_timestamp')::bigint AS emission_timestamp,
            (d->>'emission_date')::date AS emission_date,
            NULLIF(btrim(d->>'sii_reception_timestamp'), '')::bigint AS sii_reception_timestamp,
            NULLIF(btrim(d->>'sii_reception_date'), '')::timestamptz AS sii_reception_date,
            btrim(d->>'book_type') AS book_type,
            (d->>'tax_month')::integer AS tax_month,
            (d->>'tax_year')::integer AS tax_year,
            COALESCE(NULLIF(btrim(d->>'exempt_amount'), '')::numeric(18,2), 0) AS exempt_amount,
            COALESCE(NULLIF(btrim(d->>'net_amount'), '')::numeric(18,2), 0) AS net_amount,
            COALESCE(NULLIF(btrim(d->>'iva_rate'), '')::numeric(8,4), 19) AS iva_rate,
            COALESCE(NULLIF(btrim(d->>'iva_amount'), '')::numeric(18,2), 0) AS iva_amount,
            COALESCE(NULLIF(btrim(d->>'iva_out_of_time_amount'), '')::numeric(18,2), 0) AS iva_out_of_time_amount,
            COALESCE(NULLIF(btrim(d->>'iva_not_recoverable_amount'), '')::numeric(18,2), 0) AS iva_not_recoverable_amount,
            COALESCE(NULLIF(btrim(d->>'iva_amount_withheld'), '')::numeric(18,2), 0) AS iva_amount_withheld,
            COALESCE(NULLIF(btrim(d->>'fixed_asset_amount'), '')::numeric(18,2), 0) AS fixed_asset_amount,
            COALESCE(NULLIF(btrim(d->>'commission_total_net_amount'), '')::numeric(18,2), 0) AS commission_total_net_amount,
            COALESCE(NULLIF(btrim(d->>'commission_total_exempt_amount'), '')::numeric(18,2), 0) AS commission_total_exempt_amount,
            COALESCE(NULLIF(btrim(d->>'commission_total_iva_amount'), '')::numeric(18,2), 0) AS commission_total_iva_amount,
            NULLIF(btrim(d->>'specific_tax_code'), '') AS specific_tax_code,
            NULLIF(btrim(d->>'specific_tax_rate_raw'), '') AS specific_tax_rate_raw,
            NULLIF(btrim(d->>'specific_tax_rate'), '')::numeric(12,4) AS specific_tax_rate,
            NULLIF(btrim(d->>'specific_tax_amount_raw'), '') AS specific_tax_amount_raw,
            COALESCE(NULLIF(btrim(d->>'specific_tax_amount'), '')::numeric(18,2), 0) AS specific_tax_amount,
            COALESCE(NULLIF(btrim(d->>'additional_tax_amount'), '')::numeric(18,2), 0) AS additional_tax_amount,
            COALESCE(NULLIF(btrim(d->>'total_amount'), '')::numeric(18,2), 0) AS total_amount,
            NULLIF(btrim(d->>'reported_sii'), '')::integer AS reported_sii,
            NULLIF(btrim(d->>'third_sii'), '')::integer AS third_sii,
            NULLIF(btrim(d->>'canceled'), '')::integer AS canceled,
            NULLIF(btrim(d->>'add_book'), '')::integer AS add_book,
            NULLIF(btrim(d->>'docs_count'), '')::integer AS docs_count,
            NULLIF(btrim(d->>'include_flag'), '')::integer AS include_flag,
            CASE
                WHEN lower(btrim(COALESCE(d->>'sii_in_progress', ''))) IN ('true', 't', '1', 'yes', 'y', 'si', 'sí') THEN true
                WHEN lower(btrim(COALESCE(d->>'sii_in_progress', ''))) IN ('false', 'f', '0', 'no', 'n') THEN false
                ELSE false
            END AS sii_in_progress,
            CASE
                WHEN jsonb_typeof(d->'sii_status') = 'array' THEN (
                    SELECT NULLIF(array_agg(upper(btrim(x))), ARRAY[]::text[])
                    FROM jsonb_array_elements_text(d->'sii_status') AS x
                    WHERE NULLIF(btrim(x), '') IS NOT NULL
                )
                WHEN jsonb_typeof(d->'sii_status_tokens') = 'array' THEN (
                    SELECT NULLIF(array_agg(upper(btrim(x))), ARRAY[]::text[])
                    FROM jsonb_array_elements_text(d->'sii_status_tokens') AS x
                    WHERE NULLIF(btrim(x), '') IS NOT NULL
                )
                WHEN jsonb_typeof(d->'sii_status') = 'string'
                     AND NULLIF(btrim(regexp_replace(d->>'sii_status', '[\[\]]', '', 'g')), '') IS NOT NULL THEN (
                    SELECT NULLIF(array_agg(upper(btrim(tok))), ARRAY[]::text[])
                    FROM unnest(regexp_split_to_array(btrim(regexp_replace(d->>'sii_status', '[\[\]]', '', 'g')), '[\s,]+')) AS tok
                    WHERE NULLIF(btrim(tok), '') IS NOT NULL
                )
                ELSE NULL::text[]
            END AS sii_status,
            NULLIF(btrim(d->>'liquidation_code'), '') AS liquidation_code,
            NULLIF(btrim(d->>'url_pdf'), '') AS url_pdf,
            NULLIF(btrim(d->>'url_xml'), '') AS url_xml,
            (d->'raw_json')::jsonb AS raw_json
        FROM jsonb_array_elements(p_documents) AS d
    ),
    upserted AS (
        INSERT INTO integraciones.bsale_third_party_documents AS target (
            company_id, bsale_document_id, bsale_href, code_sii, document_number, document_folio,
            client_code, issuer_rut_normalized, client_activity, emission_timestamp, emission_date,
            sii_reception_timestamp, sii_reception_date, book_type, tax_month, tax_year,
            exempt_amount, net_amount, iva_rate, iva_amount, iva_out_of_time_amount,
            iva_not_recoverable_amount, iva_amount_withheld, fixed_asset_amount,
            commission_total_net_amount, commission_total_exempt_amount, commission_total_iva_amount,
            specific_tax_code, specific_tax_rate_raw, specific_tax_rate, specific_tax_amount_raw,
            specific_tax_amount, additional_tax_amount, total_amount, reported_sii, third_sii,
            canceled, add_book, docs_count, include_flag, sii_in_progress, sii_status,
            liquidation_code, url_pdf, url_xml, raw_json, first_seen_at, last_seen_at, last_sync_at,
            created_at, updated_at
        )
        SELECT
            company_id, bsale_document_id, bsale_href, code_sii, document_number, document_folio,
            client_code, issuer_rut_normalized, client_activity, emission_timestamp, emission_date,
            sii_reception_timestamp, sii_reception_date, book_type, tax_month, tax_year,
            exempt_amount, net_amount, iva_rate, iva_amount, iva_out_of_time_amount,
            iva_not_recoverable_amount, iva_amount_withheld, fixed_asset_amount,
            commission_total_net_amount, commission_total_exempt_amount, commission_total_iva_amount,
            specific_tax_code, specific_tax_rate_raw, specific_tax_rate, specific_tax_amount_raw,
            specific_tax_amount, additional_tax_amount, total_amount, reported_sii, third_sii,
            canceled, add_book, docs_count, include_flag, sii_in_progress, sii_status,
            liquidation_code, url_pdf, url_xml, raw_json, v_synced_at, v_synced_at, v_synced_at,
            clock_timestamp(), clock_timestamp()
        FROM input_rows
        ON CONFLICT (company_id, bsale_document_id)
        DO UPDATE SET
            bsale_href = EXCLUDED.bsale_href,
            code_sii = EXCLUDED.code_sii,
            document_number = EXCLUDED.document_number,
            document_folio = EXCLUDED.document_folio,
            client_code = EXCLUDED.client_code,
            issuer_rut_normalized = EXCLUDED.issuer_rut_normalized,
            client_activity = EXCLUDED.client_activity,
            emission_timestamp = EXCLUDED.emission_timestamp,
            emission_date = EXCLUDED.emission_date,
            sii_reception_timestamp = EXCLUDED.sii_reception_timestamp,
            sii_reception_date = EXCLUDED.sii_reception_date,
            book_type = EXCLUDED.book_type,
            tax_month = EXCLUDED.tax_month,
            tax_year = EXCLUDED.tax_year,
            exempt_amount = EXCLUDED.exempt_amount,
            net_amount = EXCLUDED.net_amount,
            iva_rate = EXCLUDED.iva_rate,
            iva_amount = EXCLUDED.iva_amount,
            iva_out_of_time_amount = EXCLUDED.iva_out_of_time_amount,
            iva_not_recoverable_amount = EXCLUDED.iva_not_recoverable_amount,
            iva_amount_withheld = EXCLUDED.iva_amount_withheld,
            fixed_asset_amount = EXCLUDED.fixed_asset_amount,
            commission_total_net_amount = EXCLUDED.commission_total_net_amount,
            commission_total_exempt_amount = EXCLUDED.commission_total_exempt_amount,
            commission_total_iva_amount = EXCLUDED.commission_total_iva_amount,
            specific_tax_code = EXCLUDED.specific_tax_code,
            specific_tax_rate_raw = EXCLUDED.specific_tax_rate_raw,
            specific_tax_rate = EXCLUDED.specific_tax_rate,
            specific_tax_amount_raw = EXCLUDED.specific_tax_amount_raw,
            specific_tax_amount = EXCLUDED.specific_tax_amount,
            additional_tax_amount = EXCLUDED.additional_tax_amount,
            total_amount = EXCLUDED.total_amount,
            reported_sii = EXCLUDED.reported_sii,
            third_sii = EXCLUDED.third_sii,
            canceled = EXCLUDED.canceled,
            add_book = EXCLUDED.add_book,
            docs_count = EXCLUDED.docs_count,
            include_flag = EXCLUDED.include_flag,
            sii_in_progress = EXCLUDED.sii_in_progress,
            sii_status = EXCLUDED.sii_status,
            liquidation_code = EXCLUDED.liquidation_code,
            url_pdf = COALESCE(EXCLUDED.url_pdf, target.url_pdf),
            url_xml = COALESCE(EXCLUDED.url_xml, target.url_xml),
            raw_json = EXCLUDED.raw_json,
            last_seen_at = GREATEST(target.last_seen_at, v_synced_at),
            last_sync_at = GREATEST(target.last_sync_at, v_synced_at),
            updated_at = clock_timestamp()
        RETURNING (xmax = 0) AS is_inserted, bsale_document_id
    )
    SELECT
        count(*) FILTER (WHERE is_inserted),
        count(*) FILTER (WHERE NOT is_inserted),
        array_agg(bsale_document_id)
    INTO v_inserted_count, v_updated_count, v_upserted_bsale_ids
    FROM upserted;

    BEGIN
        v_auto_rec_result := cuentas_por_pagar.try_auto_recognize_invoices(
            p_company_id,
            v_upserted_bsale_ids,
            NULL,
            'BSALE_SYNC'
        );
    EXCEPTION WHEN OTHERS THEN
        v_auto_rec_error := SQLERRM;
        INSERT INTO cuentas_por_pagar.auto_recognition_events (
            company_id, trigger_source, outcome, error_message
        ) VALUES (
            p_company_id, 'BSALE_SYNC', 'ERROR', v_auto_rec_error
        );
    END;

    RETURN jsonb_build_object(
        'company_id', p_company_id,
        'processed_count', v_inserted_count + v_updated_count,
        'inserted_count', v_inserted_count,
        'updated_count', v_updated_count,
        'synced_at', v_synced_at,
        'auto_recognition', v_auto_rec_result,
        'auto_recognition_error', v_auto_rec_error
    );
END;
$$;

REVOKE ALL ON FUNCTION integraciones.upsert_bsale_third_party_documents_sync(uuid, jsonb, timestamptz)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION integraciones.upsert_bsale_third_party_documents_sync(uuid, jsonb, timestamptz)
    TO service_role;

NOTIFY pgrst, 'reload schema';
