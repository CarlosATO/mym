-- Rollback backup for 20261209110000_cxp_fix_due_date_no_emission_fallback.sql + 26 due_date regularizations
BEGIN;

-- Restore cuentas_por_pagar.ensure_sii_obligation_recognized
CREATE OR REPLACE FUNCTION cuentas_por_pagar.ensure_sii_obligation_recognized(p_company_id uuid, p_bsale_document_id bigint, p_trigger_source text DEFAULT 'FINANCIAL_OPERATION'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'cuentas_por_pagar', 'integraciones', 'adquisiciones', 'logistica'
AS $function$
DECLARE
    v_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_folio text;
    v_sii_tokens text[];
    v_has_sii_claim_or_pag boolean := false;
    v_is_hist_paid boolean := false;
    v_is_excel_pending boolean := false;
    v_inc_res jsonb;
    v_inv_count integer := 0;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_id uuid;
    v_sup_count integer := 0;
    v_supplier_id uuid;
    v_rcpt record;
    v_has_receipts boolean := false;
    v_service_evidence record;
    v_purchase_type text;
    v_service_delivery_status text;
    v_service_description text;
    v_sii_total numeric(18,2);
    v_net_amount numeric(18,2);
    v_tax_amount numeric(18,2);
    v_diff numeric(18,2);
    v_nc_amount numeric(18,2) := 0;
    v_nd_amount numeric(18,2) := 0;
    v_due_date date;
    v_origin text;
    v_discrepancy_status text;
    v_discrepancy_note text;
    v_tolerance numeric(18,2) := 30000;
BEGIN
    IF p_company_id IS NULL OR p_bsale_document_id IS NULL OR p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'Debe indicar un documento Bsale válido.' USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || p_bsale_document_id::text, 0));

    SELECT * INTO v_doc
    FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = p_company_id
      AND d.bsale_document_id = p_bsale_document_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura Bsale #% no existe en Caylo.', p_bsale_document_id USING ERRCODE = 'P0002';
    END IF;

    v_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio, ''), v_doc.document_number::text)), '^0+([0-9])', '\1');

    IF coalesce(v_doc.canceled, 0) <> 0 THEN
        RAISE EXCEPTION 'La factura FA % está anulada en SII y no puede operarse.', v_folio USING ERRCODE = 'P0001';
    END IF;

    IF v_doc.code_sii IS NULL OR v_doc.code_sii NOT IN ('33', '34') THEN
        RAISE EXCEPTION 'El documento % (SII %) no corresponde a una factura operable.', v_folio, v_doc.code_sii USING ERRCODE = 'P0001';
    END IF;

    IF coalesce(v_doc.total_amount, 0) <= 0 THEN
        RAISE EXCEPTION 'La factura FA % no tiene un monto total válido.', v_folio USING ERRCODE = 'P0001';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_doc.issuer_rut_normalized || ':' || v_folio, 0));

    -- Buscar obligación existente en cuentas_por_pagar.invoices
    SELECT count(*)::integer INTO v_inv_count
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = p_company_id
      AND (
          i.source_bsale_document_id = p_bsale_document_id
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
        SELECT i.id INTO v_inv_id
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = p_company_id
          AND (
              i.source_bsale_document_id = p_bsale_document_id
              OR (
                  i.issuer_rut = v_doc.issuer_rut_normalized
                  AND i.document_folio = v_folio
                  AND (
                      (i.document_type IN ('33', '34') AND i.document_type = v_doc.code_sii)
                      OR (v_doc.code_sii = '33' AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
                  )
              )
          )
        LIMIT 1;

        IF v_inv_id IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv_id::text, 0));
        END IF;

        SELECT i.* INTO v_existing
        FROM cuentas_por_pagar.invoices i
        WHERE i.id = v_inv_id
          AND i.company_id = p_company_id
        FOR UPDATE;

        IF v_existing.validation_status = 'VALIDATED' THEN
            RETURN v_existing.id;
        END IF;

        IF v_existing.validation_status = 'REJECTED' THEN
            RAISE EXCEPTION 'La factura FA % fue rechazada y no puede operarse.', v_folio USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- Excluir facturas ya pagadas históricamente en Excel
    SELECT EXISTS (
        SELECT 1
        FROM public.cxp_historical_paid_excel_sii_matches() hp
        WHERE hp.sii_document_id = p_bsale_document_id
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
        RAISE EXCEPTION 'La factura FA % figura pagada históricamente y no puede operarse.', v_folio USING ERRCODE = 'P0001';
    END IF;

    -- Si corresponde a una excepción histórica pendiente de Excel, reutilizar su flujo oficial
    SELECT EXISTS (
        SELECT 1
        FROM public.cxp_historical_pending_excel_sii_matches() hp
        WHERE hp.sii_document_id = p_bsale_document_id
          AND hp.sii_match_status = 'EXACT'
          AND hp.sii_matches = 1
          AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
          AND hp.pending_balance_clp > 0
    ) INTO v_is_excel_pending;

    IF v_is_excel_pending THEN
        v_inc_res := public.cxp_enable_historical_pending_invoice(p_bsale_document_id);
        v_inv_id := nullif(btrim(coalesce(v_inc_res->>'invoice_id', '')), '')::uuid;
        IF v_inv_id IS NULL THEN
            RAISE EXCEPTION 'No se pudo habilitar la factura histórica pendiente FA %.', v_folio USING ERRCODE = 'P0001';
        END IF;
        RETURN v_inv_id;
    END IF;

    -- Validar que el DTE SII no esté reclamado, rechazado ni anulado en SII (PAG no bloquea por sí solo)
    SELECT coalesce(array_agg(upper(btrim(tok))), ARRAY[]::text[])
    INTO v_sii_tokens
    FROM unnest(coalesce(v_doc.sii_status, ARRAY[]::text[])) AS tok
    WHERE nullif(btrim(tok), '') IS NOT NULL;

    v_has_sii_claim_or_pag := (v_sii_tokens && ARRAY['RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]);
    IF v_has_sii_claim_or_pag THEN
        RAISE EXCEPTION 'La factura FA % registra estado SII no operable (%).', v_folio, array_to_string(v_sii_tokens, ', ') USING ERRCODE = 'P0001';
    END IF;

    -- Resolver proveedor único y activo en maestro por RUT normalizado
    SELECT
        count(*)::integer,
        (array_agg(s.id ORDER BY (s.company_id = p_company_id) DESC, s.id))[1]
    INTO v_sup_count, v_supplier_id
    FROM adquisiciones.suppliers s
    WHERE (s.company_id IS NULL OR s.company_id = p_company_id)
      AND coalesce(s.supplier_kind, 'REAL') = 'REAL'
      AND coalesce(s.is_active, true) = true
      AND coalesce(s.status, 'ACTIVE') = 'ACTIVE'
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_doc.issuer_rut_normalized;

    IF v_sup_count <> 1 OR v_supplier_id IS NULL THEN
        RAISE EXCEPTION 'No existe un proveedor activo único para el RUT % (FA %).', v_doc.issuer_rut_normalized, v_folio USING ERRCODE = 'P0001';
    END IF;

    -- Consultar recepciones de Bodega SOLO como evidencia informativa (nunca bloqueante)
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
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_doc.issuer_rut_normalized
      AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
      AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_folio;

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
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_doc.issuer_rut_normalized
      AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
      AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_folio;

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

    -- Vincular NC/ND verificables
    SELECT
        coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '61'), 0)::numeric(18,2),
        coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '56'), 0)::numeric(18,2)
    INTO v_nc_amount, v_nd_amount
    FROM integraciones.bsale_third_party_documents n
    WHERE n.company_id = p_company_id
      AND n.issuer_rut_normalized = v_doc.issuer_rut_normalized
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
            AND regexp_replace(btrim(coalesce(ref ->> 'number', ref ->> 'FolioRef', '')), '^0+([0-9])', '\1') = v_folio
      );

    IF round(v_sii_total - v_nc_amount + v_nd_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'La factura FA % no tiene saldo neto positivo para operar.', v_folio USING ERRCODE = 'P0001';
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

    IF round(coalesce(v_doc.net_amount, 0) + coalesce(v_doc.iva_amount, 0), 2) = v_sii_total THEN
        v_net_amount := round(v_doc.net_amount, 2);
        v_tax_amount := round(v_doc.iva_amount, 2);
    ELSE
        v_net_amount := NULL;
        v_tax_amount := NULL;
    END IF;

    SELECT coalesce(monetary_tolerance_clp, 30000)
    INTO v_tolerance
    FROM cuentas_por_pagar.auto_recognition_settings
    WHERE company_id = p_company_id;
    v_tolerance := coalesce(v_tolerance, 30000);

    v_origin := CASE WHEN v_has_receipts THEN 'RECEIPT' ELSE 'BSALE_SYNC' END;

    IF NOT v_has_receipts OR v_diff = 0 THEN
        v_discrepancy_status := 'NONE';
        v_discrepancy_note := NULL;
    ELSE
        v_discrepancy_status := 'RESOLVED';
        v_discrepancy_note := format(
            'Advertencia informativa (%s): diferencia SII vs. Bodega de $%s CLP; reconocida al operar financieramente.',
            p_trigger_source,
            v_diff::bigint
        );
    END IF;

    IF v_existing.id IS NOT NULL THEN
        -- CxP-10.9A: Preservar íntegramente pagos previos, saldos históricos, fechas de corte y ajustes financieros.
        UPDATE cuentas_por_pagar.invoices
        SET
            issue_date = coalesce(issue_date, v_doc.emission_date),
            due_date = coalesce(due_date, v_due_date),
            net_amount = coalesce(net_amount, v_net_amount),
            tax_amount = coalesce(tax_amount, v_tax_amount),
            total_amount = coalesce(nullif(total_amount, 0), v_sii_total),
            credit_note_amount_clp = CASE
                WHEN coalesce(credit_note_amount_clp, 0) > 0 THEN credit_note_amount_clp
                ELSE v_nc_amount
            END,
            debit_note_amount_clp = CASE
                WHEN coalesce(debit_note_amount_clp, 0) > 0 THEN debit_note_amount_clp
                ELSE v_nd_amount
            END,
            prior_payment_status = coalesce(prior_payment_status, 'NO_PRIOR_PAYMENTS'),
            historical_initial_balance = historical_initial_balance,
            historical_balance_cutoff_date = historical_balance_cutoff_date,
            discrepancy_status = CASE
                WHEN discrepancy_status IS NOT NULL AND discrepancy_status <> 'NONE' THEN discrepancy_status
                ELSE v_discrepancy_status
            END,
            discrepancy_resolution_note = coalesce(discrepancy_resolution_note, v_discrepancy_note),
            source_bsale_document_id = coalesce(source_bsale_document_id, v_doc.bsale_document_id),
            validation_status = 'VALIDATED'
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
            source_bsale_document_id
        )
        VALUES (
            p_company_id,
            v_supplier_id,
            v_doc.issuer_rut_normalized,
            v_doc.code_sii,
            v_folio,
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
            false,
            v_doc.bsale_document_id
        )
        RETURNING id INTO v_inv_id;

        IF v_has_receipts THEN
            INSERT INTO cuentas_por_pagar.invoice_receipt_links (company_id, invoice_id, receipt_id)
            SELECT p_company_id, v_inv_id, rid
            FROM unnest(v_rcpt.receipt_ids) rid
            ON CONFLICT (invoice_id, receipt_id) WHERE receipt_id IS NOT NULL DO NOTHING;
        END IF;

        UPDATE cuentas_por_pagar.invoices
        SET validation_status = 'VALIDATED'
        WHERE id = v_inv_id AND company_id = p_company_id AND validation_status <> 'VALIDATED';
    END IF;

    RETURN v_inv_id;
END;
$function$;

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

    -- CxP-10.9A: El estado SII PAG no constituye evidencia suficiente de pago efectivo;
    -- solo se bloquean DTE anulados o reclamados/rechazados tributariamente.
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
              ) && ARRAY['RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]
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

-- Restore cuentas_por_pagar.try_auto_recognize_invoices
CREATE OR REPLACE FUNCTION cuentas_por_pagar.try_auto_recognize_invoices(p_company_id uuid, p_bsale_document_ids bigint[] DEFAULT NULL::bigint[], p_receipt_id uuid DEFAULT NULL::uuid, p_trigger_source text DEFAULT 'BSALE_SYNC'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$;

-- Restore original due_date values for the 26 regularized invoices
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-12-07'::date WHERE id = '09f4c85a-0740-4071-b42a-c97a9b68e426'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-12-03'::date WHERE id = '237ec686-01d9-4e59-b2d1-3e3e01033ddc'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-12-03'::date WHERE id = 'f76a0de2-4953-4ae5-b0fe-d858ee7f76a4'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-12-03'::date WHERE id = '12bcdbe2-a2f8-4f15-917a-778ea0e16f5c'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-12-03'::date WHERE id = '5c7c01f9-d974-45d9-b55a-e80914dca059'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-12-01'::date WHERE id = '5488e749-fb0a-4d26-8a3a-3f96418f0103'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-30'::date WHERE id = '6432b652-b4b3-45b3-a745-0886cb86f20f'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-30'::date WHERE id = 'fbd44377-03fe-411b-b3f5-07fbebafc22b'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-30'::date WHERE id = '3de773e6-cf3e-4a93-9b5b-cbbca99bde30'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-27'::date WHERE id = 'c7afe508-4172-428c-ac65-75b6726ae143'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-27'::date WHERE id = '860e694a-ab18-4c44-a6c9-75aad94994bd'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-27'::date WHERE id = 'dc03f87a-86a8-4ddc-a729-011fb25fad0a'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-27'::date WHERE id = 'c346bfcb-6d94-430a-821e-e5a15e47ca16'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-27'::date WHERE id = '8ab257c8-c7ef-4e70-a197-fb8512c78516'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-26'::date WHERE id = 'b9d730ae-1391-43ee-84e3-298418d2ca24'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-26'::date WHERE id = '1d90db72-7dff-4f0a-9488-25c2f395fdeb'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-26'::date WHERE id = '9c0ba366-d9b2-4edc-b607-d997b93e334d'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-26'::date WHERE id = 'e35f168a-4264-448b-9afe-3e2eab31ce01'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-26'::date WHERE id = 'f89e7523-f371-43b4-be18-b5344730b054'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-25'::date WHERE id = '7a3dbd02-2110-4afb-bbbf-c9fc13c29aa6'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-25'::date WHERE id = '629b8948-24ed-419f-89bd-9bb578ba545f'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-25'::date WHERE id = '91e0696e-eef2-47a4-826b-58f451037b41'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-25'::date WHERE id = '65845d3d-12c8-4f6c-873b-702e45244901'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-25'::date WHERE id = '43ad3956-256e-4c20-8025-b045ab42c7e6'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-24'::date WHERE id = '41a51c19-7155-4627-bd8c-cecdfa8c782c'::uuid;
UPDATE cuentas_por_pagar.invoices SET due_date = '2026-11-24'::date WHERE id = '0856a2ad-e4f1-42c3-a221-dd177544f8bf'::uuid;

ALTER TABLE cuentas_por_pagar.invoices DROP CONSTRAINT IF EXISTS invoices_validated_complete_chk, ADD CONSTRAINT invoices_validated_complete_chk CHECK (validation_status <> 'VALIDATED' OR (total_amount IS NOT NULL AND total_amount > 0 AND (due_date IS NOT NULL OR origin = 'HISTORICAL_IMPORT') AND prior_payment_status <> 'UNREVIEWED' AND discrepancy_status <> 'UNRESOLVED'));
COMMIT;