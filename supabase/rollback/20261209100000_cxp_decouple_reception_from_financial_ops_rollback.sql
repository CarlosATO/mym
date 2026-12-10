-- Rollback backup for 20261209100000_cxp_decouple_reception_from_financial_ops.sql
-- Captured from remote Supabase before applying CxP-10.9

BEGIN;

DROP FUNCTION IF EXISTS cuentas_por_pagar.ensure_sii_obligation_recognized(uuid, bigint, text);
DROP FUNCTION IF EXISTS public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text, bigint);

-- Restore cuentas_por_pagar.prepare_invoice
CREATE OR REPLACE FUNCTION cuentas_por_pagar.prepare_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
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
END $function$;

-- Restore cuentas_por_pagar.resolve_schedulable_obligation
CREATE OR REPLACE FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(p_company_id uuid, p_invoice_id uuid, p_bsale_document_id bigint)
 RETURNS TABLE(resolved_invoice_id uuid, resolved_bsale_document_id bigint, pending_balance numeric, display_label text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'cuentas_por_pagar', 'integraciones'
AS $function$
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
        SELECT * INTO v_inv
        FROM cuentas_por_pagar.invoices i
        WHERE i.id = p_invoice_id
          AND i.company_id = p_company_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'La obligación financiera indicada no existe en Caylo.' USING ERRCODE = 'P0002';
        END IF;

        IF p_bsale_document_id IS NOT NULL THEN
            IF v_inv.source_bsale_document_id IS NOT NULL THEN
                v_matches_bsale := (v_inv.source_bsale_document_id = p_bsale_document_id);
            ELSE
                SELECT EXISTS (
                    SELECT 1
                    FROM integraciones.bsale_third_party_documents d
                    WHERE d.company_id = p_company_id
                      AND d.bsale_document_id = p_bsale_document_id
                      AND coalesce(d.canceled, 0) = 0
                      AND d.code_sii IN ('33', '34')
                      AND d.issuer_rut_normalized = v_inv.issuer_rut
                      AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_inv.document_folio
                      AND (
                          (v_inv.document_type IN ('33', '34') AND d.code_sii = v_inv.document_type)
                          OR (v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE') AND d.code_sii = '33')
                      )
                ) INTO v_matches_bsale;
            END IF;

            IF NOT v_matches_bsale THEN
                RAISE EXCEPTION 'La obligación % no corresponde al documento Bsale #%.',
                    v_inv.id, p_bsale_document_id
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;

        v_bsale_id := coalesce(p_bsale_document_id, v_inv.source_bsale_document_id);
        IF v_bsale_id IS NULL
           AND v_inv.document_folio IS NOT NULL
           AND v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
            SELECT count(*)::integer, min(d.bsale_document_id)
            INTO v_bsale_match_count, v_bsale_matched_id
            FROM integraciones.bsale_third_party_documents d
            WHERE d.company_id = p_company_id
              AND coalesce(d.canceled, 0) = 0
              AND d.code_sii IN ('33', '34')
              AND d.issuer_rut_normalized = v_inv.issuer_rut
              AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_inv.document_folio
              AND (
                  (v_inv.document_type IN ('33', '34') AND d.code_sii = v_inv.document_type)
                  OR (v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE') AND d.code_sii = '33')
              );

            IF v_bsale_match_count > 1 THEN
                RAISE EXCEPTION 'Identidad Bsale ambigua para el documento % en Cuentas por Pagar.',
                    v_inv.document_folio
                    USING ERRCODE = 'P0001';
            ELSIF v_bsale_match_count = 1 THEN
                v_bsale_id := v_bsale_matched_id;
            END IF;
        END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv.id::text, 0));
        IF v_bsale_id IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
        END IF;

        IF v_inv.validation_status <> 'VALIDATED' THEN
            RAISE EXCEPTION 'La obligación aún no está validada para programar pagos.' USING ERRCODE = 'P0001';
        END IF;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = p_company_id
          AND p.invoice_id = v_inv.id;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
        v_pending := round(coalesce((v_balance->>'current_balance')::numeric, 0), 2);

        IF coalesce((v_balance->>'is_fully_paid')::boolean, false)
           OR v_pending <= 0
           OR NOT coalesce((v_balance->>'can_register_payment')::boolean, false) THEN
            RAISE EXCEPTION 'La obligación % ya se encuentra pagada o sin saldo pendiente.',
                coalesce(nullif(v_inv.document_folio, ''), left(v_inv.service_description, 40), v_inv.id::text)
                USING ERRCODE = 'P0001';
        END IF;

        RETURN QUERY SELECT
            v_inv.id,
            v_bsale_id,
            v_pending,
            coalesce(
                CASE WHEN v_inv.document_folio IS NOT NULL THEN 'Folio ' || v_inv.document_folio ELSE NULL END,
                nullif(btrim(v_inv.service_description), ''),
                'Gasto directo'
            );
        RETURN;
    END IF;

    -- Caso Bsale sin p_invoice_id explícito.
    SELECT d.id, d.bsale_document_id, d.code_sii, d.document_number, d.document_folio,
           d.issuer_rut_normalized, d.total_amount, coalesce(d.canceled, 0) AS canceled_code
    INTO v_doc
    FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = p_company_id
      AND d.bsale_document_id = v_bsale_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura Bsale #% no existe en Caylo.', v_bsale_id USING ERRCODE = 'P0002';
    END IF;

    v_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio, ''), v_doc.document_number::text)), '^0+([0-9])', '\1');

    IF v_doc.canceled_code <> 0 THEN
        RAISE EXCEPTION 'La factura FA % está anulada en SII y no puede programarse.', v_folio USING ERRCODE = 'P0001';
    END IF;

    IF v_doc.code_sii IS NULL OR v_doc.code_sii NOT IN ('33', '34') THEN
        RAISE EXCEPTION 'El documento % (SII %) no corresponde a una factura programable.', v_folio, v_doc.code_sii USING ERRCODE = 'P0001';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.cxp_historical_paid_excel_sii_matches() hp
        WHERE hp.sii_document_id = v_bsale_id
          AND hp.sii_match_status = 'EXACT'
          AND hp.sii_matches = 1
          AND hp.declared_payment_status = 'FULLY_PAID_PRIOR'
          AND hp.declared_pending_balance_clp = 0
    ) OR EXISTS (
        SELECT 1
        FROM cuentas_por_pagar.historical_paid_excel_records hp
        WHERE hp.company_id = p_company_id
          AND hp.issuer_rut_normalized = v_doc.issuer_rut_normalized
          AND hp.document_folio = v_folio
    )
    INTO v_is_hist_paid;

    IF v_is_hist_paid THEN
        RAISE EXCEPTION 'La factura FA % figura pagada históricamente y no puede programarse.', v_folio USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*)::integer INTO v_inv_count
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = p_company_id
      AND (
          i.source_bsale_document_id = v_bsale_id
          OR (
              i.issuer_rut = v_doc.issuer_rut_normalized
              AND i.document_folio = v_folio
              AND (
                  (i.document_type IN ('33', '34') AND i.document_type = v_doc.code_sii)
                  OR (v_doc.code_sii = '33' AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
              )
          )
      );

    IF v_inv_count > 1 THEN
        RAISE EXCEPTION 'Identidad documental ambigua para FA % en Cuentas por Pagar.', v_folio USING ERRCODE = 'P0001';
    END IF;

    IF v_inv_count = 1 THEN
        SELECT i.* INTO v_inv
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = p_company_id
          AND (
              i.source_bsale_document_id = v_bsale_id
              OR (
                  i.issuer_rut = v_doc.issuer_rut_normalized
                  AND i.document_folio = v_folio
                  AND (
                      (i.document_type IN ('33', '34') AND i.document_type = v_doc.code_sii)
                      OR (v_doc.code_sii = '33' AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
                  )
              )
          )
        FOR UPDATE;

        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv.id::text, 0));
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));

        IF v_inv.validation_status = 'VALIDATED' THEN
            SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
            INTO v_module_paid
            FROM cuentas_por_pagar.invoice_payments p
            LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
                ON r.company_id = p.company_id AND r.payment_id = p.id
            WHERE p.company_id = p_company_id
              AND p.invoice_id = v_inv.id;

            v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
            v_pending := round(coalesce((v_balance->>'current_balance')::numeric, 0), 2);

            IF coalesce((v_balance->>'is_fully_paid')::boolean, false)
               OR v_pending <= 0
               OR NOT coalesce((v_balance->>'can_register_payment')::boolean, false) THEN
                RAISE EXCEPTION 'La factura FA % ya se encuentra pagada o sin saldo pendiente.', v_folio USING ERRCODE = 'P0001';
            END IF;

            RETURN QUERY SELECT v_inv.id, v_bsale_id, v_pending, 'FA ' || v_folio;
            RETURN;
        END IF;
    ELSE
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
    END IF;

    SELECT hp.pending_balance_clp::numeric(18,2)
    INTO v_hist_pending_clp
    FROM public.cxp_historical_pending_excel_sii_matches() hp
    WHERE hp.sii_document_id = v_bsale_id
      AND hp.sii_match_status = 'EXACT'
      AND hp.sii_matches = 1
      AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
      AND hp.pending_balance_clp > 0
    LIMIT 1;

    IF v_hist_pending_clp IS NOT NULL THEN
        RETURN QUERY SELECT NULL::uuid, v_bsale_id, round(v_hist_pending_clp, 2), 'FA ' || v_folio;
        RETURN;
    END IF;

    RAISE EXCEPTION 'La factura FA % no corresponde a una obligación reconocida y habilitada para programar pagos.', v_folio USING ERRCODE = 'P0001';
END;
$function$;

-- Restore public.cxp_register_grouped_payment
CREATE OR REPLACE FUNCTION public.cxp_register_grouped_payment(p_supplier_id uuid, p_payment_date date, p_origin_account_id uuid, p_payment_method text, p_distributions jsonb, p_operation_id uuid, p_bank_reference text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_voucher_storage_path text DEFAULT NULL::text, p_voucher_file_name text DEFAULT NULL::text, p_voucher_mime_type text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'cuentas_por_pagar', 'adquisiciones'
AS $function$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_existing_batch cuentas_por_pagar.payment_batches%ROWTYPE;
    v_payload_hash text;
    v_account cuentas_por_pagar.payment_origin_accounts%ROWTYPE;
    v_bank_ref text;
    v_notes text;
    v_voucher_path text;
    v_voucher_name text;
    v_voucher_mime text;
    v_voucher_bucket text := NULL;
    v_storage_exists boolean := false;
    v_elem jsonb;
    v_inv_id uuid;
    v_bsale_id bigint;
    v_dist_amount numeric(18,2);
    v_total_amount numeric(18,2) := 0;
    v_seen_invoice_ids uuid[] := ARRAY[]::uuid[];
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_module_paid numeric(18,2);
    v_balance jsonb;
    v_current_balance numeric(18,2);
    v_batch cuentas_por_pagar.payment_batches%ROWTYPE;
    v_payment cuentas_por_pagar.invoice_payments%ROWTYPE;
    v_alloc jsonb;
    v_sched_id uuid;
    v_alloc_amount numeric(18,2);
    v_alloc_sum numeric(18,2);
    v_sched cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
    v_sched_paid numeric(18,2);
    v_payments_json jsonb := '[]'::jsonb;
    v_balances_json jsonb := '[]'::jsonb;
    v_inc_res jsonb;
    v_reference_summary text;
    v_matches_bsale boolean := false;
    v_is_excel_pending boolean := false;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_operation_id IS NULL THEN
        RAISE EXCEPTION 'El identificador único de operación es obligatorio' USING ERRCODE = 'P0001';
    END IF;

    IF p_supplier_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar el beneficiario del pago' USING ERRCODE = 'P0001';
    END IF;

    IF p_payment_date IS NULL OR NOT isfinite(p_payment_date) THEN
        RAISE EXCEPTION 'La fecha efectiva del pago es obligatoria' USING ERRCODE = 'P0001';
    END IF;

    IF p_payment_date > (now() AT TIME ZONE 'America/Santiago')::date THEN
        RAISE EXCEPTION 'La fecha efectiva del pago no puede ser futura respecto de Chile (America/Santiago)'
            USING ERRCODE = 'P0001';
    END IF;

    IF p_origin_account_id IS NULL THEN
        RAISE EXCEPTION 'Debe seleccionar una cuenta de origen' USING ERRCODE = 'P0001';
    END IF;

    IF p_payment_method IS NULL OR p_payment_method NOT IN ('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER') THEN
        RAISE EXCEPTION 'Debe seleccionar un medio de pago válido' USING ERRCODE = 'P0001';
    END IF;

    IF p_distributions IS NULL OR jsonb_typeof(p_distributions) <> 'array' OR jsonb_array_length(p_distributions) = 0 THEN
        RAISE EXCEPTION 'Debe incluir al menos una obligación con monto a pagar' USING ERRCODE = 'P0001';
    END IF;

    v_bank_ref := nullif(btrim(p_bank_reference), '');
    IF v_bank_ref IS NOT NULL AND length(v_bank_ref) > 200 THEN
        RAISE EXCEPTION 'La referencia bancaria no puede superar los 200 caracteres' USING ERRCODE = 'P0001';
    END IF;

    v_notes := nullif(btrim(p_notes), '');
    IF v_notes IS NOT NULL AND length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Las observaciones no pueden superar los 500 caracteres' USING ERRCODE = 'P0001';
    END IF;

    v_voucher_path := nullif(btrim(p_voucher_storage_path), '');
    v_voucher_name := nullif(btrim(p_voucher_file_name), '');
    v_voucher_mime := nullif(btrim(p_voucher_mime_type), '');

    v_payload_hash := md5(
        p_supplier_id::text || '|' ||
        p_payment_date::text || '|' ||
        p_origin_account_id::text || '|' ||
        p_payment_method || '|' ||
        coalesce(v_bank_ref, '') || '|' ||
        coalesce(v_notes, '') || '|' ||
        coalesce(v_voucher_path, '') || '|' ||
        p_distributions::text
    );

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:paybatch:' || p_operation_id::text, 0));

    SELECT * INTO v_existing_batch
    FROM cuentas_por_pagar.payment_batches
    WHERE company_id = v_company_id
      AND operation_id = p_operation_id;

    IF FOUND THEN
        IF v_existing_batch.payload_hash <> v_payload_hash THEN
            RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
        END IF;

        SELECT coalesce(
            jsonb_agg(
                jsonb_build_object(
                    'id', p.id,
                    'company_id', p.company_id,
                    'invoice_id', p.invoice_id,
                    'payment_date', p.payment_date,
                    'amount', p.amount,
                    'reference', p.reference,
                    'operation_id', p.operation_id,
                    'payment_batch_id', p.payment_batch_id,
                    'origin_account_id', p.origin_account_id,
                    'payment_method', p.payment_method,
                    'bank_reference', p.bank_reference,
                    'voucher_storage_path', p.voucher_storage_path,
                    'voucher_file_name', p.voucher_file_name,
                    'created_at', p.created_at,
                    'created_by', p.created_by,
                    'is_reversed', (r.id IS NOT NULL),
                    'status', CASE WHEN r.id IS NOT NULL THEN 'REVERSED' ELSE 'ACTIVE' END
                )
                ORDER BY p.created_at ASC
            ),
            '[]'::jsonb
        )
        INTO v_payments_json
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_company_id
          AND p.payment_batch_id = v_existing_batch.id;

        RETURN jsonb_build_object(
            'idempotent_replay', true,
            'batch', jsonb_build_object(
                'id', v_existing_batch.id,
                'company_id', v_existing_batch.company_id,
                'supplier_id', v_existing_batch.supplier_id,
                'payment_date', v_existing_batch.payment_date,
                'origin_account_id', v_existing_batch.origin_account_id,
                'payment_method', v_existing_batch.payment_method,
                'bank_reference', v_existing_batch.bank_reference,
                'notes', v_existing_batch.notes,
                'total_amount', v_existing_batch.total_amount,
                'voucher_storage_path', v_existing_batch.voucher_storage_path,
                'voucher_file_name', v_existing_batch.voucher_file_name,
                'operation_id', v_existing_batch.operation_id,
                'created_at', v_existing_batch.created_at
            ),
            'payments', v_payments_json
        );
    END IF;

    SELECT * INTO v_account
    FROM cuentas_por_pagar.payment_origin_accounts a
    WHERE a.id = p_origin_account_id
      AND a.company_id = v_company_id
      AND a.is_active = true;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La cuenta de origen seleccionada no existe o no está activa' USING ERRCODE = 'P0001';
    END IF;

    IF v_voucher_path IS NOT NULL THEN
        IF v_voucher_name IS NULL OR v_voucher_mime NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') THEN
            RAISE EXCEPTION 'El comprobante adjunto debe ser PDF o imagen válida (JPG, PNG, WEBP)' USING ERRCODE = 'P0001';
        END IF;
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = ''cuentas-por-pagar'' AND o.name = $1)'
            INTO v_storage_exists
            USING v_voucher_path;
        IF NOT coalesce(v_storage_exists, false) THEN
            RAISE EXCEPTION 'El comprobante adjunto no existe en el almacenamiento privado' USING ERRCODE = 'P0001';
        END IF;
        v_voucher_bucket := 'cuentas-por-pagar';
    END IF;

    -- Validar montos globales primero
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_distributions)
    LOOP
        IF (v_elem->>'amount') IS NULL OR (v_elem->>'amount')::numeric <= 0 THEN
            RAISE EXCEPTION 'Todos los montos a pagar deben ser mayores a 0' USING ERRCODE = 'P0001';
        END IF;
        IF (v_elem->>'amount')::numeric <> round((v_elem->>'amount')::numeric, 2) THEN
            RAISE EXCEPTION 'Los montos a pagar no pueden tener más de 2 decimales' USING ERRCODE = 'P0001';
        END IF;
        v_total_amount := v_total_amount + round((v_elem->>'amount')::numeric, 2);
    END LOOP;

    v_reference_summary := coalesce(
        v_notes,
        CASE WHEN v_bank_ref IS NOT NULL THEN v_account.name || ' · Ref ' || v_bank_ref ELSE v_account.name END
    );
    IF length(v_reference_summary) > 500 THEN
        v_reference_summary := left(v_reference_summary, 500);
    END IF;

    INSERT INTO cuentas_por_pagar.payment_batches (
        company_id,
        supplier_id,
        payment_date,
        origin_account_id,
        payment_method,
        bank_reference,
        notes,
        total_amount,
        voucher_storage_bucket,
        voucher_storage_path,
        voucher_file_name,
        voucher_mime_type,
        operation_id,
        payload_hash,
        created_by
    ) VALUES (
        v_company_id,
        p_supplier_id,
        p_payment_date,
        v_account.id,
        p_payment_method,
        v_bank_ref,
        v_notes,
        v_total_amount,
        v_voucher_bucket,
        v_voucher_path,
        v_voucher_name,
        v_voucher_mime,
        p_operation_id,
        v_payload_hash,
        v_actor
    )
    RETURNING * INTO v_batch;

    -- Procesar distribuciones en orden determinístico
    FOR v_elem IN
        SELECT elem
        FROM jsonb_array_elements(p_distributions) AS elem
        ORDER BY coalesce(elem->>'invoice_id', ''), coalesce(elem->>'bsale_document_id', '')
    LOOP
        v_inv_id := nullif(btrim(coalesce(v_elem->>'invoice_id', '')), '')::uuid;
        v_bsale_id := nullif(btrim(coalesce(v_elem->>'bsale_document_id', '')), '')::bigint;
        v_dist_amount := round((v_elem->>'amount')::numeric, 2);

        IF v_inv_id IS NULL THEN
            IF v_bsale_id IS NULL OR v_bsale_id <= 0 THEN
                RAISE EXCEPTION 'Cada distribución debe identificar una obligación válida' USING ERRCODE = 'P0001';
            END IF;

            -- Primero buscar si ya existe obligación reconocida en invoices con coincidencia exacta DTE 33/34
            SELECT i.id INTO v_inv_id
            FROM cuentas_por_pagar.invoices i
            JOIN integraciones.bsale_third_party_documents d
              ON d.company_id = i.company_id
             AND d.bsale_document_id = v_bsale_id
            WHERE i.company_id = v_company_id
              AND (
                  i.source_bsale_document_id = v_bsale_id
                  OR (
                      i.issuer_rut = d.issuer_rut_normalized
                      AND i.document_folio = regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1')
                      AND (
                          (i.document_type IN ('33', '34') AND i.document_type = d.code_sii)
                          OR (d.code_sii = '33' AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
                      )
                  )
              )
            LIMIT 1;

            -- Si no existe en invoices, solo se permite incorporar excepción histórica pendiente Excel aprobada
            IF v_inv_id IS NULL THEN
                SELECT EXISTS (
                    SELECT 1
                    FROM public.cxp_historical_pending_excel_sii_matches() hp
                    WHERE hp.sii_document_id = v_bsale_id
                      AND hp.sii_match_status = 'EXACT'
                      AND hp.sii_matches = 1
                      AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
                      AND hp.pending_balance_clp > 0
                ) INTO v_is_excel_pending;

                IF NOT v_is_excel_pending THEN
                    RAISE EXCEPTION 'La factura Bsale #% no corresponde a una obligación reconocida ni a una excepción histórica pendiente habilitada', v_bsale_id
                        USING ERRCODE = 'P0001';
                END IF;

                v_inc_res := public.cxp_enable_historical_pending_invoice(v_bsale_id);
                v_inv_id := nullif(btrim(coalesce(v_inc_res->>'invoice_id', '')), '')::uuid;
                IF v_inv_id IS NULL THEN
                    RAISE EXCEPTION 'No se pudo incorporar la factura Bsale #% para pago', v_bsale_id USING ERRCODE = 'P0001';
                END IF;
            END IF;
        END IF;

        IF v_inv_id = ANY(v_seen_invoice_ids) THEN
            RAISE EXCEPTION 'No se puede repetir la misma obligación dentro de un pago agrupado' USING ERRCODE = 'P0001';
        END IF;
        v_seen_invoice_ids := array_append(v_seen_invoice_ids, v_inv_id);

        SELECT * INTO v_invoice
        FROM cuentas_por_pagar.invoices
        WHERE id = v_inv_id
          AND company_id = v_company_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Factura u obligación % no encontrada', v_inv_id USING ERRCODE = 'P0001';
        END IF;

        IF v_bsale_id IS NOT NULL THEN
            IF v_invoice.source_bsale_document_id IS NOT NULL THEN
                v_matches_bsale := (v_invoice.source_bsale_document_id = v_bsale_id);
            ELSE
                SELECT EXISTS (
                    SELECT 1
                    FROM integraciones.bsale_third_party_documents d
                    WHERE d.company_id = v_company_id
                      AND d.bsale_document_id = v_bsale_id
                      AND coalesce(d.canceled, 0) = 0
                      AND d.code_sii IN ('33', '34')
                      AND d.issuer_rut_normalized = v_invoice.issuer_rut
                      AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_invoice.document_folio
                      AND (
                          (v_invoice.document_type IN ('33', '34') AND d.code_sii = v_invoice.document_type)
                          OR (v_invoice.document_type IN ('FA', 'FACTURA', 'INVOICE') AND d.code_sii = '33')
                      )
                ) INTO v_matches_bsale;
            END IF;

            IF NOT v_matches_bsale THEN
                RAISE EXCEPTION 'La obligación % no corresponde al documento Bsale #%', v_invoice.id, v_bsale_id
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;

        IF v_invoice.supplier_id <> p_supplier_id THEN
            RAISE EXCEPTION 'Todas las obligaciones del pago agrupado deben pertenecer al mismo beneficiario' USING ERRCODE = 'P0001';
        END IF;

        -- CxP-10.3: Si la obligación está en PENDING pero corresponde a una excepción histórica pendiente de Excel,
        -- habilitarla automáticamente sin exigir regularización previa.
        IF v_invoice.validation_status <> 'VALIDATED' AND v_bsale_id IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1
                FROM public.cxp_historical_pending_excel_sii_matches() hp
                WHERE hp.sii_document_id = v_bsale_id
                  AND hp.sii_match_status = 'EXACT'
                  AND hp.sii_matches = 1
                  AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
                  AND hp.pending_balance_clp > 0
            ) INTO v_is_excel_pending;

            IF v_is_excel_pending THEN
                v_inc_res := public.cxp_enable_historical_pending_invoice(v_bsale_id);
                SELECT * INTO v_invoice
                FROM cuentas_por_pagar.invoices
                WHERE id = v_inv_id
                  AND company_id = v_company_id
                FOR UPDATE;
            END IF;
        END IF;

        IF v_invoice.validation_status <> 'VALIDATED' THEN
            RAISE EXCEPTION 'Solo se pueden registrar pagos sobre obligaciones validadas' USING ERRCODE = 'P0001';
        END IF;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_company_id
          AND p.invoice_id = v_invoice.id;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, v_module_paid);
        v_current_balance := coalesce((v_balance->>'current_balance')::numeric(18,2), 0);

        IF NOT coalesce((v_balance->>'can_register_payment')::boolean, false) OR v_current_balance <= 0 THEN
            RAISE EXCEPTION 'La obligación % no tiene saldo pendiente para pago',
                coalesce(nullif(v_invoice.document_folio, ''), left(v_invoice.service_description, 40), v_invoice.id::text)
                USING ERRCODE = 'P0001';
        END IF;

        IF v_dist_amount > v_current_balance THEN
            RAISE EXCEPTION 'El monto a pagar ($%) excede el saldo pendiente ($%) para %',
                v_dist_amount,
                v_current_balance,
                coalesce(nullif(v_invoice.document_folio, ''), left(v_invoice.service_description, 40), v_invoice.id::text)
                USING ERRCODE = 'P0001';
        END IF;

        -- Diferir sincronización de programaciones hasta registrar las asignaciones explícitas
        PERFORM pg_catalog.set_config('cxp.skip_schedule_sync', '1', true);

        INSERT INTO cuentas_por_pagar.invoice_payments (
            company_id,
            invoice_id,
            payment_date,
            amount,
            reference,
            operation_id,
            payment_batch_id,
            origin_account_id,
            payment_method,
            bank_reference,
            voucher_storage_bucket,
            voucher_storage_path,
            voucher_file_name,
            voucher_mime_type,
            created_by
        ) VALUES (
            v_company_id,
            v_invoice.id,
            p_payment_date,
            v_dist_amount,
            v_reference_summary,
            gen_random_uuid(),
            v_batch.id,
            v_account.id,
            p_payment_method,
            v_bank_ref,
            v_voucher_bucket,
            v_voucher_path,
            v_voucher_name,
            v_voucher_mime,
            v_actor
        )
        RETURNING * INTO v_payment;

        -- Asignación opcional a programaciones CxP-08 de esta misma obligación
        IF v_elem ? 'schedule_allocations' AND jsonb_typeof(v_elem->'schedule_allocations') = 'array' THEN
            v_alloc_sum := 0;
            FOR v_alloc IN SELECT * FROM jsonb_array_elements(v_elem->'schedule_allocations')
            LOOP
                v_sched_id := nullif(btrim(coalesce(v_alloc->>'schedule_id', '')), '')::uuid;
                v_alloc_amount := round(coalesce((v_alloc->>'amount')::numeric, 0), 2);
                IF v_sched_id IS NULL OR v_alloc_amount <= 0 THEN
                    RAISE EXCEPTION 'Cada asignación a programación debe indicar cuota y monto mayor a 0' USING ERRCODE = 'P0001';
                END IF;

                SELECT * INTO v_sched
                FROM cuentas_por_pagar.invoice_payment_schedules s
                WHERE s.id = v_sched_id
                  AND s.company_id = v_company_id
                  AND s.status = 'ACTIVE'
                  AND (
                      s.invoice_id = v_invoice.id
                      OR (v_invoice.source_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_invoice.source_bsale_document_id)
                  )
                FOR UPDATE;

                IF NOT FOUND THEN
                    RAISE EXCEPTION 'La programación seleccionada no pertenece a esta obligación o ya no está activa' USING ERRCODE = 'P0001';
                END IF;

                SELECT coalesce(sum(a.allocated_amount), 0)::numeric(18,2)
                INTO v_sched_paid
                FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
                WHERE a.company_id = v_company_id
                  AND a.schedule_id = v_sched.id
                  AND a.reversed_at IS NULL;

                IF v_sched_paid + v_alloc_amount > v_sched.scheduled_amount THEN
                    RAISE EXCEPTION 'El monto asignado ($%) excede el pendiente de la programación ($%)',
                        v_alloc_amount, (v_sched.scheduled_amount - v_sched_paid)
                        USING ERRCODE = 'P0001';
                END IF;

                v_alloc_sum := v_alloc_sum + v_alloc_amount;
                IF v_alloc_sum > v_dist_amount THEN
                    RAISE EXCEPTION 'La suma asignada a programaciones excede el monto pagado de la obligación' USING ERRCODE = 'P0001';
                END IF;

                INSERT INTO cuentas_por_pagar.invoice_payment_schedule_allocations (
                    company_id, payment_id, invoice_id, schedule_id, allocated_amount, created_by
                ) VALUES (
                    v_company_id, v_payment.id, v_invoice.id, v_sched.id, v_alloc_amount, v_actor
                );

                IF v_sched_paid + v_alloc_amount = v_sched.scheduled_amount THEN
                    UPDATE cuentas_por_pagar.invoice_payment_schedules
                    SET
                        status = 'FULFILLED',
                        invoice_id = coalesce(invoice_id, v_invoice.id),
                        fulfilled_by = v_actor,
                        fulfilled_at = coalesce(fulfilled_at, now()),
                        updated_by = v_actor,
                        updated_at = now()
                    WHERE id = v_sched.id;
                END IF;
            END LOOP;
        END IF;

        PERFORM pg_catalog.set_config('cxp.skip_schedule_sync', '0', true);
        PERFORM cuentas_por_pagar.sync_payment_schedules_for_invoice(v_company_id, v_invoice.id, v_actor);

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, round(v_module_paid + v_dist_amount, 2));

        v_payments_json := v_payments_json || jsonb_build_array(
            jsonb_build_object(
                'id', v_payment.id,
                'company_id', v_payment.company_id,
                'invoice_id', v_payment.invoice_id,
                'payment_date', v_payment.payment_date,
                'amount', v_payment.amount,
                'reference', v_payment.reference,
                'operation_id', v_payment.operation_id,
                'payment_batch_id', v_payment.payment_batch_id,
                'origin_account_id', v_payment.origin_account_id,
                'origin_account_name', v_account.name,
                'payment_method', v_payment.payment_method,
                'bank_reference', v_payment.bank_reference,
                'voucher_storage_path', v_payment.voucher_storage_path,
                'voucher_file_name', v_payment.voucher_file_name,
                'created_at', v_payment.created_at,
                'created_by', v_payment.created_by,
                'is_reversed', false,
                'status', 'ACTIVE'
            )
        );
        v_balances_json := v_balances_json || jsonb_build_array(v_balance);
    END LOOP;

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'batch', jsonb_build_object(
            'id', v_batch.id,
            'company_id', v_batch.company_id,
            'supplier_id', v_batch.supplier_id,
            'payment_date', v_batch.payment_date,
            'origin_account_id', v_batch.origin_account_id,
            'origin_account_name', v_account.name,
            'payment_method', v_batch.payment_method,
            'bank_reference', v_batch.bank_reference,
            'notes', v_batch.notes,
            'total_amount', v_batch.total_amount,
            'voucher_storage_path', v_batch.voucher_storage_path,
            'voucher_file_name', v_batch.voucher_file_name,
            'operation_id', v_batch.operation_id,
            'created_at', v_batch.created_at
        ),
        'payments', v_payments_json,
        'balances', v_balances_json
    );
END;
$function$;

-- Restore public.cxp_register_invoice_payment
CREATE OR REPLACE FUNCTION public.cxp_register_invoice_payment(p_invoice_id uuid, p_payment_date date, p_amount numeric, p_operation_id uuid, p_reference text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_existing cuentas_por_pagar.invoice_payments%ROWTYPE;
    v_existing_reversal cuentas_por_pagar.invoice_payment_reversals%ROWTYPE;
    v_payment cuentas_por_pagar.invoice_payments%ROWTYPE;
    v_amount numeric(18,2);
    v_reference text;
    v_module_paid numeric(18,2) := 0;
    v_reversed_amount numeric(18,2) := 0;
    v_payment_count integer := 0;
    v_reversed_count integer := 0;
    v_balance jsonb;
    v_current_balance numeric(18,2);
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_invoice_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar la factura asociada al pago' USING ERRCODE = 'P0001';
    END IF;

    IF p_operation_id IS NULL THEN
        RAISE EXCEPTION 'El identificador único de operación es obligatorio' USING ERRCODE = 'P0001';
    END IF;

    IF p_payment_date IS NULL THEN
        RAISE EXCEPTION 'La fecha efectiva del pago es obligatoria' USING ERRCODE = 'P0001';
    END IF;

    IF p_payment_date > (now() AT TIME ZONE 'America/Santiago')::date THEN
        RAISE EXCEPTION 'La fecha efectiva del pago no puede ser futura respecto de Chile (America/Santiago)'
            USING ERRCODE = 'P0001';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'El monto del pago debe ser mayor a 0' USING ERRCODE = 'P0001';
    END IF;

    IF p_amount <> round(p_amount, 2) THEN
        RAISE EXCEPTION 'El monto del pago no puede tener más de 2 decimales' USING ERRCODE = 'P0001';
    END IF;

    v_amount := round(p_amount, 2);
    v_reference := nullif(btrim(p_reference), '');

    IF v_reference IS NOT NULL AND length(v_reference) > 500 THEN
        RAISE EXCEPTION 'La referencia u observación no puede superar los 500 caracteres' USING ERRCODE = 'P0001';
    END IF;

    -- Serializa pagos y reversas simultáneas sobre la misma factura en Caylo.
    SELECT * INTO v_invoice
    FROM cuentas_por_pagar.invoices
    WHERE id = p_invoice_id
      AND company_id = v_company_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_existing
    FROM cuentas_por_pagar.invoice_payments
    WHERE company_id = v_company_id
      AND operation_id = p_operation_id;

    IF FOUND THEN
        IF v_existing.invoice_id <> p_invoice_id
           OR v_existing.payment_date <> p_payment_date
           OR v_existing.amount <> v_amount
           OR v_existing.reference IS DISTINCT FROM v_reference THEN
            RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros'
                USING ERRCODE = 'P0001';
        END IF;

        -- Un reintento tardío de un pago ya reversado no puede reactivarlo ni presentarlo como vigente.
        SELECT * INTO v_existing_reversal
        FROM cuentas_por_pagar.invoice_payment_reversals
        WHERE company_id = v_company_id
          AND payment_id = v_existing.id;

        IF FOUND THEN
            RAISE EXCEPTION 'La operación corresponde a un pago que ya fue reversado; registre una nueva operación si desea pagar nuevamente'
                USING ERRCODE = 'P0001';
        END IF;

        SELECT
            coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2),
            coalesce(sum(p.amount) FILTER (WHERE r.id IS NOT NULL), 0)::numeric(18,2),
            count(*) FILTER (WHERE r.id IS NULL)::integer,
            count(*) FILTER (WHERE r.id IS NOT NULL)::integer
        INTO v_module_paid, v_reversed_amount, v_payment_count, v_reversed_count
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_company_id
          AND p.invoice_id = v_invoice.id;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, v_module_paid)
            || jsonb_build_object(
                'payment_count', v_payment_count,
                'reversed_payment_count', v_reversed_count,
                'reversed_amount', v_reversed_amount
            );

        RETURN jsonb_build_object(
            'idempotent_replay', true,
            'payment', jsonb_build_object(
                'id', v_existing.id,
                'company_id', v_existing.company_id,
                'invoice_id', v_existing.invoice_id,
                'payment_date', v_existing.payment_date,
                'amount', v_existing.amount,
                'reference', v_existing.reference,
                'operation_id', v_existing.operation_id,
                'created_at', v_existing.created_at,
                'created_by', v_existing.created_by,
                'is_reversed', false,
                'status', 'ACTIVE'
            ),
            'balance', v_balance
        );
    END IF;

    IF v_invoice.validation_status <> 'VALIDATED' THEN
        RAISE EXCEPTION 'Solo se pueden registrar pagos sobre facturas validadas' USING ERRCODE = 'P0001';
    END IF;

    IF v_invoice.total_amount IS NULL OR v_invoice.total_amount <= 0 THEN
        RAISE EXCEPTION 'La factura no tiene un monto total válido' USING ERRCODE = 'P0001';
    END IF;

    IF v_invoice.prior_payment_status = 'PARTIAL_PRIOR_PAYMENTS'
       AND v_invoice.historical_balance_cutoff_date IS NOT NULL
       AND p_payment_date <= v_invoice.historical_balance_cutoff_date THEN
        RAISE EXCEPTION 'Para facturas con saldo inicial histórico parcial, la fecha del pago debe ser posterior a la fecha de corte (%)',
            v_invoice.historical_balance_cutoff_date
            USING ERRCODE = 'P0001';
    END IF;

    SELECT
        coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2),
        coalesce(sum(p.amount) FILTER (WHERE r.id IS NOT NULL), 0)::numeric(18,2),
        count(*) FILTER (WHERE r.id IS NULL)::integer,
        count(*) FILTER (WHERE r.id IS NOT NULL)::integer
    INTO v_module_paid, v_reversed_amount, v_payment_count, v_reversed_count
    FROM cuentas_por_pagar.invoice_payments p
    LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
        ON r.company_id = p.company_id AND r.payment_id = p.id
    WHERE p.company_id = v_company_id
      AND p.invoice_id = v_invoice.id;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, v_module_paid);
    v_current_balance := (v_balance ->> 'current_balance')::numeric(18,2);

    IF v_current_balance <= 0 THEN
        RAISE EXCEPTION 'La factura no tiene saldo pendiente por pagar' USING ERRCODE = 'P0001';
    END IF;

    IF v_amount > v_current_balance THEN
        RAISE EXCEPTION 'El monto del pago (%) supera el saldo pendiente (%)', v_amount, v_current_balance
            USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO cuentas_por_pagar.invoice_payments (
        company_id,
        invoice_id,
        payment_date,
        amount,
        reference,
        operation_id,
        created_by
    ) VALUES (
        v_company_id,
        v_invoice.id,
        p_payment_date,
        v_amount,
        v_reference,
        p_operation_id,
        v_actor
    )
    RETURNING * INTO v_payment;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, round(v_module_paid + v_amount, 2))
        || jsonb_build_object(
            'payment_count', v_payment_count + 1,
            'reversed_payment_count', v_reversed_count,
            'reversed_amount', v_reversed_amount
        );

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'payment', jsonb_build_object(
            'id', v_payment.id,
            'company_id', v_payment.company_id,
            'invoice_id', v_payment.invoice_id,
            'payment_date', v_payment.payment_date,
            'amount', v_payment.amount,
            'reference', v_payment.reference,
            'operation_id', v_payment.operation_id,
            'created_at', v_payment.created_at,
            'created_by', v_payment.created_by,
            'is_reversed', false,
            'status', 'ACTIVE'
        ),
        'balance', v_balance
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;