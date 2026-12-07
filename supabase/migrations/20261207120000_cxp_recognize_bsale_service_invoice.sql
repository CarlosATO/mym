-- CxP-06B: Reconocimiento simplificado de facturas de servicios sincronizadas desde Bsale
-- Reutiliza datos tributarios Bsale, conserva el requisito de adjunto para ingreso manual sin Bsale
-- e impide duplicidades con mercadería, obligaciones existentes y respaldos históricos Excel.

ALTER TABLE cuentas_por_pagar.invoices
    ADD COLUMN IF NOT EXISTS source_bsale_document_id bigint NULL;

CREATE UNIQUE INDEX IF NOT EXISTS invoices_company_source_bsale_uidx
    ON cuentas_por_pagar.invoices (company_id, source_bsale_document_id)
    WHERE source_bsale_document_id IS NOT NULL;

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_service_fields_chk,
    ADD CONSTRAINT invoices_service_fields_chk CHECK (
        (purchase_type = 'PRODUCTS' AND service_delivery_status IS NULL)
        OR (
            purchase_type = 'SERVICES'
            AND service_delivery_status IN ('DELIVERED', 'PENDING')
            AND length(btrim(coalesce(service_description, ''))) >= 3
            AND (
                source_bsale_document_id IS NOT NULL
                OR (
                    attachment_storage_bucket = 'cuentas-por-pagar'
                    AND nullif(btrim(attachment_storage_path), '') IS NOT NULL
                    AND nullif(btrim(attachment_file_name), '') IS NOT NULL
                    AND attachment_mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
                )
            )
        )
    );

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
    NEW.document_folio := regexp_replace(btrim(NEW.document_folio), '^0+([0-9])', '\1');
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

    IF NEW.source_bsale_document_id IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = NEW.company_id
          AND d.bsale_document_id = NEW.source_bsale_document_id
          AND d.code_sii IN ('33', '34')
          AND d.code_sii = NEW.document_type
          AND coalesce(d.canceled, 0) = 0
          AND d.sii_status IS NOT NULL
          AND cardinality(d.sii_status) > 0
          AND d.sii_status <@ ARRAY['ERM', 'ACD']::text[]
          AND 'ERM' = ANY(d.sii_status)
          AND round(coalesce(d.total_amount, 0), 2) = round(coalesce(NEW.total_amount, 0), 2)
          AND d.issuer_rut_normalized = NEW.issuer_rut
          AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = NEW.document_folio
    ) THEN
        RAISE EXCEPTION 'Respaldo tributario Bsale inexistente o incompatible con la identidad de la factura' USING ERRCODE = '23514';
    END IF;

    IF NEW.purchase_type = 'SERVICES'
       AND NEW.source_bsale_document_id IS NULL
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
           AND NOT (NEW.purchase_type = 'SERVICES' AND NEW.source_bsale_document_id IS NOT NULL) THEN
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
        IF OLD.validation_status = 'VALIDATED' AND
           (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id)
           IS DISTINCT FROM
           (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type, OLD.source_bsale_document_id)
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

CREATE OR REPLACE FUNCTION public.cxp_recognize_bsale_service_invoice(
    p_bsale_document_id bigint,
    p_service_description text,
    p_due_date date,
    p_confirm_service_delivered boolean DEFAULT false,
    p_confirm_unpaid boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar, integraciones, logistica, adquisiciones AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_rut text;
    v_folio text;
    v_description text;
    v_supplier_id uuid;
    v_existing_receipt_type text;
    v_nc_amount numeric(18,2) := 0;
    v_nd_amount numeric(18,2) := 0;
    v_sii_total numeric(18,2);
    v_inserted cuentas_por_pagar.invoices%ROWTYPE;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR cuentas_por_pagar.can_access(v_caylo_id) IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_bsale_document_id IS NULL OR p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'Identificador de documento Bsale inválido' USING ERRCODE = 'P0001';
    END IF;

    v_description := nullif(btrim(coalesce(p_service_description, '')), '');
    IF length(coalesce(v_description, '')) < 3 THEN
        RAISE EXCEPTION 'La descripción del servicio es obligatoria (mínimo 3 caracteres)' USING ERRCODE = 'P0001';
    END IF;

    IF p_confirm_service_delivered IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Debe confirmar que el servicio fue prestado' USING ERRCODE = 'P0001';
    END IF;

    IF p_confirm_unpaid IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Debe confirmar que el monto reconocido está pendiente de pago' USING ERRCODE = 'P0001';
    END IF;

    IF p_due_date IS NULL OR NOT isfinite(p_due_date) THEN
        RAISE EXCEPTION 'Debe ingresar una fecha de vencimiento válida' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_doc
    FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = v_caylo_id
      AND d.bsale_document_id = p_bsale_document_id
      AND d.code_sii IN ('33', '34');

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Documento tributario Bsale no encontrado para Caylo' USING ERRCODE = 'P0001';
    END IF;

    IF coalesce(v_doc.canceled, 0) <> 0 THEN
        RAISE EXCEPTION 'El documento tributario figura anulado en Bsale' USING ERRCODE = 'P0001';
    END IF;

    IF v_doc.sii_status IS NULL OR cardinality(v_doc.sii_status) = 0 THEN
        RAISE EXCEPTION 'El documento tributario no tiene estado SII informado y no puede reconocerse como servicio' USING ERRCODE = 'P0001';
    END IF;

    IF NOT (v_doc.sii_status <@ ARRAY['ERM', 'ACD']::text[] AND 'ERM' = ANY(v_doc.sii_status)) THEN
        RAISE EXCEPTION 'El estado tributario SII (%) no es elegible para reconocimiento directo de servicios', array_to_string(v_doc.sii_status, ' ') USING ERRCODE = 'P0001';
    END IF;

    IF coalesce(v_doc.total_amount, 0) <= 0 THEN
        RAISE EXCEPTION 'El documento tributario debe tener un monto total mayor a 0' USING ERRCODE = 'P0001';
    END IF;

    IF p_due_date < v_doc.emission_date THEN
        RAISE EXCEPTION 'La fecha de vencimiento no puede ser anterior a la emisión' USING ERRCODE = 'P0001';
    END IF;

    v_rut := upper(regexp_replace(coalesce(v_doc.issuer_rut_normalized, ''), '[.[:space:]-]', '', 'g'));
    v_folio := regexp_replace(btrim(coalesce(v_doc.document_folio, '')), '^0+([0-9])', '\1');

    IF v_rut !~ '^[0-9]{7,8}[0-9K]$' OR v_folio !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'Identidad documental Bsale inválida o incompleta' USING ERRCODE = 'P0001';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_rut || ':' || v_folio, 0));

    SELECT s.id INTO v_supplier_id
    FROM adquisiciones.suppliers s
    WHERE (s.company_id IS NULL OR s.company_id = v_caylo_id)
      AND s.supplier_kind = 'REAL'
      AND coalesce(s.is_active, true) = true
      AND coalesce(s.status, 'ACTIVE') = 'ACTIVE'
      AND (
          upper(regexp_replace(coalesce(s.rut_normalized, ''), '[.[:space:]-]', '', 'g')) = v_rut
          OR upper(regexp_replace(coalesce(s.rut, ''), '[.[:space:]-]', '', 'g')) = v_rut
      )
    ORDER BY s.company_id NULLS LAST, s.id
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SUPPLIER_NOT_FOUND: No existe un proveedor activo con RUT % en el catálogo maestro.', v_rut
            USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
        SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hp
        WHERE hp.company_id = v_caylo_id
          AND hp.issuer_rut_normalized = v_rut
          AND hp.document_folio = v_folio
    ) OR EXISTS (
        SELECT 1 FROM cuentas_por_pagar.historical_pending_excel_records hpe
        WHERE hpe.company_id = v_caylo_id
          AND hpe.issuer_rut_normalized = v_rut
          AND hpe.document_folio = v_folio
    ) THEN
        RAISE EXCEPTION 'Esta factura pertenece al respaldo histórico Excel y está excluida del reconocimiento directo de servicios'
            USING ERRCODE = 'P0001';
    END IF;

    SELECT r.receiving_type INTO v_existing_receipt_type
    FROM logistica.purchase_receipts r
    JOIN adquisiciones.purchase_orders p
        ON p.id = r.purchase_order_id AND p.company_id = r.company_id
    JOIN adquisiciones.suppliers s
        ON s.id = p.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
    WHERE r.company_id = v_caylo_id
      AND coalesce(r.status, '') NOT IN ('CANCELLED', 'VOIDED', 'ANULADA')
      AND r.document_type = 'FA'
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_rut
      AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
      AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_folio
    LIMIT 1;

    IF FOUND THEN
        IF v_existing_receipt_type = 'OFFICE' THEN
            RAISE EXCEPTION 'Esta factura ya fue registrada anteriormente como recepción de oficina para este RUT y folio' USING ERRCODE = 'P0001';
        ELSE
            RAISE EXCEPTION 'Esta factura ya existe en recepciones de Bodega para este RUT y folio' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = v_caylo_id
          AND (
              i.source_bsale_document_id = p_bsale_document_id
              OR (
                  i.issuer_rut = v_rut
                  AND i.document_folio = v_folio
                  AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
              )
          )
    ) THEN
        RAISE EXCEPTION 'Ya existe una factura registrada en Cuentas por Pagar para este RUT y folio' USING ERRCODE = 'P0001';
    END IF;

    SELECT
        coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '61'), 0)::numeric(18,2),
        coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '56'), 0)::numeric(18,2)
    INTO v_nc_amount, v_nd_amount
    FROM integraciones.bsale_third_party_documents n
    WHERE n.company_id = v_caylo_id
      AND n.issuer_rut_normalized = v_rut
      AND n.code_sii IN ('61', '56')
      AND coalesce(n.canceled, 0) = 0
      AND n.total_amount > 0
      AND jsonb_typeof(n.raw_json -> 'references') = 'array'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(n.raw_json -> 'references') ref
          WHERE coalesce(ref ->> 'codeSii', ref ->> 'TpoDocRef', '') = v_doc.code_sii
            AND regexp_replace(btrim(coalesce(ref ->> 'number', ref ->> 'FolioRef', '')), '^0+([0-9])', '\1') = v_folio
      );

    v_sii_total := round(v_doc.total_amount, 2);
    IF round(v_sii_total - v_nc_amount + v_nd_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'Las notas de crédito verificables superan o anulan el monto adeudado de la factura' USING ERRCODE = 'P0001';
    END IF;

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
        origin,
        validation_status,
        prior_payment_status,
        discrepancy_status,
        purchase_type,
        service_description,
        service_delivery_status,
        source_bsale_document_id
    )
    VALUES (
        v_caylo_id,
        v_supplier_id,
        v_rut,
        v_doc.code_sii,
        v_folio,
        v_doc.emission_date,
        p_due_date,
        round(v_doc.net_amount, 2),
        round(v_doc.iva_amount, 2),
        v_sii_total,
        v_nc_amount,
        v_nd_amount,
        'MANUAL',
        'VALIDATED',
        'NO_PRIOR_PAYMENTS',
        'NONE',
        'SERVICES',
        v_description,
        'DELIVERED',
        p_bsale_document_id
    )
    RETURNING * INTO v_inserted;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_inserted, 0);

    RETURN jsonb_build_object(
        'invoice_id', v_inserted.id,
        'supplier_id', v_inserted.supplier_id,
        'issuer_rut', v_inserted.issuer_rut,
        'document_type', v_inserted.document_type,
        'document_folio', v_inserted.document_folio,
        'issue_date', v_inserted.issue_date,
        'due_date', v_inserted.due_date,
        'purchase_type', v_inserted.purchase_type,
        'source_bsale_document_id', v_inserted.source_bsale_document_id,
        'validation_status', v_inserted.validation_status,
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_recognize_bsale_service_invoice(bigint, text, date, boolean, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_recognize_bsale_service_invoice(bigint, text, date, boolean, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
