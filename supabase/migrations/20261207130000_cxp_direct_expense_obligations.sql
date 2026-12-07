-- CxP-07: Ingreso directo de gastos en Cuentas por Pagar (Caylo)
-- Permite registrar obligaciones financieras con o sin documento tributario,
-- sin depender de Bsale, OC ni recepción de Bodega, reutilizando saldos, pagos y trazabilidad.

ALTER TABLE cuentas_por_pagar.invoices
    ADD COLUMN IF NOT EXISTS is_direct_expense boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS expense_category text NULL,
    ADD COLUMN IF NOT EXISTS expense_notes text NULL,
    ADD COLUMN IF NOT EXISTS direct_expense_operation_id uuid NULL;

CREATE UNIQUE INDEX IF NOT EXISTS invoices_company_direct_expense_op_uidx
    ON cuentas_por_pagar.invoices (company_id, direct_expense_operation_id)
    WHERE direct_expense_operation_id IS NOT NULL;

ALTER TABLE cuentas_por_pagar.invoices
    ALTER COLUMN document_folio DROP NOT NULL;

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_document_folio_check,
    ADD CONSTRAINT invoices_document_folio_check CHECK (
        (document_folio IS NULL AND is_direct_expense = true AND document_type = 'SIN_DOCUMENTO')
        OR (document_folio IS NOT NULL AND document_folio ~ '^(0|[1-9][0-9]*)$')
    );

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_expense_category_chk,
    ADD CONSTRAINT invoices_expense_category_chk CHECK (
        expense_category IS NULL OR expense_category IN (
            'ARRIENDO',
            'SERVICIOS_BASICOS',
            'TRANSPORTE_FLETE',
            'MANTENCION',
            'HONORARIOS',
            'INSUMOS_OFICINA',
            'IMPUESTOS_TASAS',
            'OTROS'
        )
    );

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_direct_expense_fields_chk,
    ADD CONSTRAINT invoices_direct_expense_fields_chk CHECK (
        (is_direct_expense = false AND expense_category IS NULL)
        OR (
            is_direct_expense = true
            AND purchase_type = 'SERVICES'
            AND origin = 'MANUAL'
            AND expense_category IS NOT NULL
        )
    );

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
                OR is_direct_expense = true
                OR (
                    attachment_storage_bucket = 'cuentas-por-pagar'
                    AND nullif(btrim(attachment_storage_path), '') IS NOT NULL
                    AND nullif(btrim(attachment_file_name), '') IS NOT NULL
                    AND attachment_mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
                )
            )
        )
    );

CREATE INDEX IF NOT EXISTS invoices_direct_expense_idx
    ON cuentas_por_pagar.invoices (company_id, is_direct_expense, issue_date DESC)
    WHERE is_direct_expense = true;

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
        IF OLD.validation_status = 'VALIDATED' AND
           (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id, NEW.is_direct_expense, NEW.expense_category, NEW.expense_notes, NEW.direct_expense_operation_id)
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

DROP FUNCTION IF EXISTS public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text);

CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense(
    p_supplier_id uuid,
    p_concept text,
    p_expense_category text,
    p_document_type text,
    p_document_folio text DEFAULT NULL,
    p_issue_date date DEFAULT CURRENT_DATE,
    p_due_date date DEFAULT CURRENT_DATE,
    p_total_amount numeric DEFAULT NULL,
    p_notes text DEFAULT NULL,
    p_attachment_storage_path text DEFAULT NULL,
    p_attachment_file_name text DEFAULT NULL,
    p_attachment_mime_type text DEFAULT NULL,
    p_operation_id uuid DEFAULT NULL,
    p_confirm_unpaid boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar, integraciones, adquisiciones AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_concept text;
    v_category text;
    v_doc_type text;
    v_folio text;
    v_notes text;
    v_rut text;
    v_total numeric(18,2);
    v_att_path text;
    v_att_name text;
    v_att_mime text;
    v_att_bucket text;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inserted cuentas_por_pagar.invoices%ROWTYPE;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR cuentas_por_pagar.can_access(v_caylo_id) IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_operation_id IS NULL THEN
        RAISE EXCEPTION 'Se requiere un identificador de operación idempotente' USING ERRCODE = 'P0001';
    END IF;

    IF p_confirm_unpaid IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Debe confirmar que el monto ingresado corresponde a una deuda pendiente de pago' USING ERRCODE = 'P0001';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:op:' || p_operation_id::text, 0));

    SELECT * INTO v_existing
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_caylo_id
      AND i.direct_expense_operation_id = p_operation_id
    LIMIT 1;

    IF FOUND THEN
        v_balance := cuentas_por_pagar.compute_invoice_balance(v_existing, 0);
        RETURN jsonb_build_object(
            'invoice_id', v_existing.id,
            'supplier_id', v_existing.supplier_id,
            'issuer_rut', v_existing.issuer_rut,
            'document_type', v_existing.document_type,
            'document_folio', v_existing.document_folio,
            'issue_date', v_existing.issue_date,
            'due_date', v_existing.due_date,
            'total_amount', v_existing.total_amount,
            'expense_category', v_existing.expense_category,
            'is_direct_expense', v_existing.is_direct_expense,
            'validation_status', v_existing.validation_status,
            'idempotent_replay', true,
            'balance', v_balance
        );
    END IF;

    IF p_supplier_id IS NULL THEN
        RAISE EXCEPTION 'Debe seleccionar un proveedor o beneficiario' USING ERRCODE = 'P0001';
    END IF;

    v_concept := nullif(btrim(coalesce(p_concept, '')), '');
    IF length(coalesce(v_concept, '')) < 3 OR length(v_concept) > 500 THEN
        RAISE EXCEPTION 'El concepto o descripción del gasto debe tener entre 3 y 500 caracteres' USING ERRCODE = 'P0001';
    END IF;

    v_category := upper(btrim(coalesce(p_expense_category, '')));
    IF v_category NOT IN ('ARRIENDO', 'SERVICIOS_BASICOS', 'TRANSPORTE_FLETE', 'MANTENCION', 'HONORARIOS', 'INSUMOS_OFICINA', 'IMPUESTOS_TASAS', 'OTROS') THEN
        RAISE EXCEPTION 'Categoría de gasto inválida' USING ERRCODE = 'P0001';
    END IF;

    v_doc_type := upper(btrim(coalesce(p_document_type, '')));
    IF v_doc_type NOT IN ('SIN_DOCUMENTO', '33', '34', 'BOLETA', 'BOLETA_HONORARIOS', 'COMPROBANTE') THEN
        RAISE EXCEPTION 'Tipo de documento de respaldo inválido' USING ERRCODE = 'P0001';
    END IF;

    IF p_issue_date IS NULL OR NOT isfinite(p_issue_date) THEN
        RAISE EXCEPTION 'Debe ingresar una fecha de emisión válida' USING ERRCODE = 'P0001';
    END IF;

    IF p_due_date IS NULL OR NOT isfinite(p_due_date) OR p_due_date < p_issue_date THEN
        RAISE EXCEPTION 'La fecha de vencimiento no puede ser anterior a la fecha de emisión' USING ERRCODE = 'P0001';
    END IF;

    IF p_total_amount IS NULL OR round(p_total_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'El monto total en CLP debe ser mayor a 0' USING ERRCODE = 'P0001';
    END IF;
    v_total := round(p_total_amount, 2);

    IF v_doc_type = 'SIN_DOCUMENTO' THEN
        IF nullif(btrim(coalesce(p_document_folio, '')), '') IS NOT NULL THEN
            RAISE EXCEPTION 'Un gasto sin documento de respaldo no debe registrar folio' USING ERRCODE = 'P0001';
        END IF;
        v_folio := NULL;
    ELSE
        v_folio := nullif(btrim(coalesce(p_document_folio, '')), '');
        IF v_folio IS NULL OR v_folio !~ '^[0-9]+$' THEN
            RAISE EXCEPTION 'Debe ingresar un número de documento numérico válido' USING ERRCODE = 'P0001';
        END IF;
        v_folio := regexp_replace(v_folio, '^0+([0-9])', '\1');
    END IF;

    v_notes := nullif(btrim(coalesce(p_notes, '')), '');
    IF v_notes IS NOT NULL AND length(v_notes) > 1000 THEN
        RAISE EXCEPTION 'Las observaciones no pueden exceder 1000 caracteres' USING ERRCODE = 'P0001';
    END IF;

    SELECT upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g'))
    INTO v_rut
    FROM adquisiciones.suppliers s
    WHERE s.id = p_supplier_id
      AND (s.company_id IS NULL OR s.company_id = v_caylo_id)
      AND s.supplier_kind = 'REAL'
      AND coalesce(s.is_active, true) = true
      AND coalesce(s.status, 'ACTIVE') = 'ACTIVE';

    IF NOT FOUND OR v_rut !~ '^[0-9]{7,8}[0-9K]$' THEN
        RAISE EXCEPTION 'Proveedor o beneficiario inexistente, inactivo o sin RUT válido' USING ERRCODE = 'P0001';
    END IF;

    v_att_path := nullif(btrim(coalesce(p_attachment_storage_path, '')), '');
    v_att_name := nullif(btrim(coalesce(p_attachment_file_name, '')), '');
    v_att_mime := nullif(btrim(coalesce(p_attachment_mime_type, '')), '');
    IF v_att_path IS NOT NULL THEN
        v_att_bucket := 'cuentas-por-pagar';
    ELSE
        v_att_bucket := NULL;
        v_att_name := NULL;
        v_att_mime := NULL;
    END IF;

    IF v_folio IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_rut || ':' || v_folio, 0));

        IF v_doc_type IN ('33', '34') THEN
            IF EXISTS (
                SELECT 1
                FROM integraciones.bsale_third_party_documents d
                WHERE d.company_id = v_caylo_id
                  AND d.issuer_rut_normalized = v_rut
                  AND d.code_sii = v_doc_type
                  AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_folio
                  AND coalesce(d.canceled, 0) = 0
            ) THEN
                RAISE EXCEPTION 'Este documento ya existe en Bsale; reconócelo desde la bandeja como servicio o recepción' USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hp
                WHERE hp.company_id = v_caylo_id AND hp.issuer_rut_normalized = v_rut AND hp.document_folio = v_folio
            ) OR EXISTS (
                SELECT 1 FROM cuentas_por_pagar.historical_pending_excel_records hpe
                WHERE hpe.company_id = v_caylo_id AND hpe.issuer_rut_normalized = v_rut AND hpe.document_folio = v_folio
            ) THEN
                RAISE EXCEPTION 'Esta factura pertenece al respaldo histórico Excel y no puede ingresarse como gasto nuevo' USING ERRCODE = 'P0001';
            END IF;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM cuentas_por_pagar.invoices i
            WHERE i.company_id = v_caylo_id
              AND i.issuer_rut = v_rut
              AND i.document_folio = v_folio
              AND (
                  i.document_type = v_doc_type
                  OR (v_doc_type IN ('33', '34') AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34'))
              )
        ) THEN
            RAISE EXCEPTION 'Ya existe una obligación registrada en Cuentas por Pagar para este RUT y número de documento' USING ERRCODE = 'P0001';
        END IF;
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
        origin,
        validation_status,
        prior_payment_status,
        discrepancy_status,
        purchase_type,
        service_description,
        service_delivery_status,
        attachment_storage_bucket,
        attachment_storage_path,
        attachment_file_name,
        attachment_mime_type,
        is_direct_expense,
        expense_category,
        expense_notes,
        direct_expense_operation_id
    )
    VALUES (
        v_caylo_id,
        p_supplier_id,
        v_rut,
        v_doc_type,
        v_folio,
        p_issue_date,
        p_due_date,
        v_total,
        'MANUAL',
        'VALIDATED',
        'NO_PRIOR_PAYMENTS',
        'NONE',
        'SERVICES',
        v_concept,
        'DELIVERED',
        v_att_bucket,
        v_att_path,
        v_att_name,
        v_att_mime,
        true,
        v_category,
        v_notes,
        p_operation_id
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
        'total_amount', v_inserted.total_amount,
        'expense_category', v_inserted.expense_category,
        'is_direct_expense', v_inserted.is_direct_expense,
        'validation_status', v_inserted.validation_status,
        'idempotent_replay', false,
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
