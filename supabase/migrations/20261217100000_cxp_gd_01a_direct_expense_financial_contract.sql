-- CXP-GD-01A: Contrato financiero de gastos directos (CxP-07)
-- 1) Permite gastos directos sin proveedor ni RUT exclusivamente cuando son gastos
--    directos sin factura (is_direct_expense = true, document_type = 'SIN_DOCUMENTO').
--    Se conservan intactos los controles de facturas, documentos, proveedores y pagos agrupados.
-- 2) Agrega beneficiario libre opcional en invoices (columna, sin tablas paralelas ni proveedores ficticios).
-- 3) Reemplaza prepare_invoice preservando validaciones de proveedor/RUT, respaldo Bsale, recepción,
--    orden de compra, adjuntos, validación y aplicación tributaria NC/ND.
-- 4) Extiende cxp_create_direct_expense para modo Pendiente (vencimiento opcional, confirmación de deuda)
--    y modo Pagado (gasto + pago atómico con fecha de pago, cuenta de origen y medio de pago obligatorios),
--    con idempotencia estricta por operation_id: rechaza reutilización si cambian parámetros del gasto o pago.
-- 5) Extiende cxp_register_invoice_payment con metadatos de pago (cuenta de origen, medio, referencia
--    bancaria y comprobante) reutilizando invoice_payments, programaciones, reversas y auditoría.
-- 6) Mantiene guardia de sobrepago y exige cuenta de origen/medio de pago en todos los pagos de gastos directos
--    (con o sin proveedor), tanto al registrar pagado como al pagar posteriormente.
-- 7) Ajusta locks de identidad documental para tolerar issuer_rut/document_folio nulos en gastos sin proveedor.
-- 8) Expone el detalle y los pagos de gastos directos sin proveedor sin alterar contratos existentes.
-- No modifica cxp_register_grouped_payment ni los controles de pagos agrupados.

ALTER TABLE cuentas_por_pagar.invoices
    ALTER COLUMN supplier_id DROP NOT NULL,
    ALTER COLUMN issuer_rut DROP NOT NULL;

ALTER TABLE cuentas_por_pagar.invoices
    ADD COLUMN IF NOT EXISTS beneficiary_name text NULL,
    ADD COLUMN IF NOT EXISTS direct_expense_initial_status text NULL;

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_beneficiary_name_chk,
    ADD CONSTRAINT invoices_beneficiary_name_chk CHECK (
        beneficiary_name IS NULL
        OR (
            length(btrim(beneficiary_name)) BETWEEN 1 AND 200
            AND is_direct_expense = true
            AND document_type = 'SIN_DOCUMENTO'
        )
    );

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_direct_expense_initial_status_chk,
    ADD CONSTRAINT invoices_direct_expense_initial_status_chk CHECK (
        direct_expense_initial_status IS NULL
        OR (
            is_direct_expense = true
            AND direct_expense_initial_status IN ('PENDING', 'PAID')
        )
    );

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_direct_expense_supplier_identity_chk,
    ADD CONSTRAINT invoices_direct_expense_supplier_identity_chk CHECK (
        (supplier_id IS NULL) = (issuer_rut IS NULL)
        AND (
            supplier_id IS NOT NULL
            OR (
                is_direct_expense = true
                AND document_type = 'SIN_DOCUMENTO'
                AND document_folio IS NULL
            )
        )
    );
-- 1. Preparación y controles de obligación (preserva controles de facturas y NC/ND).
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
    v_is_tributary_ctx boolean := false;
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
    NEW.beneficiary_name := nullif(btrim(coalesce(NEW.beneficiary_name, '')), '');
    IF NEW.beneficiary_name IS NOT NULL AND length(NEW.beneficiary_name) > 200 THEN
        RAISE EXCEPTION 'El nombre del beneficiario no puede superar los 200 caracteres' USING ERRCODE = '23514';
    END IF;

    -- CxP-10.24: contexto tributario exclusivo. Solo cambian NC/ND; cualquier otro cambio lo invalida.
    IF TG_OP = 'UPDATE'
       AND EXISTS (
           SELECT 1
           FROM cuentas_por_pagar.tributary_adjustment_capabilities cap
           WHERE cap.transaction_id = txid_current()
             AND cap.backend_pid = pg_backend_pid()
       )
       AND NEW.validation_status IS NOT DISTINCT FROM OLD.validation_status
       AND (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id, NEW.is_direct_expense, NEW.expense_category, NEW.expense_notes, NEW.beneficiary_name, NEW.direct_expense_operation_id, NEW.direct_expense_initial_status)
           IS NOT DISTINCT FROM
           (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type, OLD.source_bsale_document_id, OLD.is_direct_expense, OLD.expense_category, OLD.expense_notes, OLD.beneficiary_name, OLD.direct_expense_operation_id, OLD.direct_expense_initial_status) THEN
        v_is_tributary_ctx := true;
    END IF;

    IF NEW.supplier_id IS NULL THEN
        IF NOT (
            NEW.is_direct_expense = true
            AND NEW.document_type = 'SIN_DOCUMENTO'
            AND NEW.issuer_rut IS NULL
            AND NEW.document_folio IS NULL
        ) THEN
            RAISE EXCEPTION 'Solo un gasto directo sin factura puede registrarse sin proveedor ni RUT' USING ERRCODE = '23514';
        END IF;
        IF NEW.receipt_document_id IS NOT NULL
           OR NEW.purchase_order_document_id IS NOT NULL
           OR NEW.source_bsale_document_id IS NOT NULL THEN
            RAISE EXCEPTION 'Un gasto directo sin proveedor no puede vincular facturas, recepciones u órdenes de compra' USING ERRCODE = '23514';
        END IF;
        v_supplier_company := NULL;
        v_supplier_rut := NULL;
    ELSE
        IF NEW.issuer_rut IS NULL THEN
            RAISE EXCEPTION 'Una obligación con proveedor requiere RUT emisor' USING ERRCODE = '23514';
        END IF;
        SELECT company_id, upper(regexp_replace(coalesce(nullif(btrim(rut), ''), nullif(btrim(rut_normalized), '')), '[.[:space:]-]', '', 'g'))
        INTO v_supplier_company, v_supplier_rut FROM adquisiciones.suppliers WHERE id = NEW.supplier_id;
        IF NOT FOUND OR (v_supplier_company IS NOT NULL AND v_supplier_company <> NEW.company_id) THEN
            RAISE EXCEPTION 'Proveedor inexistente o de otra empresa' USING ERRCODE = '23514';
        END IF;
        IF v_supplier_rut ~ '^[0-9]{7,8}[0-9K]$' AND v_supplier_rut <> NEW.issuer_rut THEN
            RAISE EXCEPTION 'RUT emisor incompatible con el proveedor' USING ERRCODE = '23514';
        END IF;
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

    IF v_actor IS NULL AND NOT v_is_auto_ctx AND NOT v_is_tributary_ctx THEN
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
        -- Edición manual de NC/ND sigue bloqueada con pagos activos; la aplicación tributaria (CxP-10.24)
        -- se permite preservando los pagos y exponiendo el excedente como saldo a favor.
        IF NOT v_is_tributary_ctx
           AND (NEW.credit_note_amount_clp IS DISTINCT FROM OLD.credit_note_amount_clp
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
           AND NOT cuentas_por_pagar.is_audited_due_only(OLD, NEW)
           AND NOT v_is_auto_ctx
           AND NOT v_is_tributary_ctx
           AND (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id, NEW.is_direct_expense, NEW.expense_category, NEW.expense_notes, NEW.beneficiary_name, NEW.direct_expense_operation_id, NEW.direct_expense_initial_status)
               IS DISTINCT FROM
               (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type, OLD.source_bsale_document_id, OLD.is_direct_expense, OLD.expense_category, OLD.expense_notes, OLD.beneficiary_name, OLD.direct_expense_operation_id, OLD.direct_expense_initial_status)
        THEN NEW.validation_status := 'PENDING'; END IF;
        IF OLD.validation_status = 'VALIDATED' AND NEW.validation_status = 'PENDING' AND NOT v_is_auto_ctx AND NOT v_is_tributary_ctx THEN
            NEW.reopened_at := now();
        END IF;
    END IF;

    NEW.updated_at := now();
    NEW.updated_by := CASE
        WHEN v_is_auto_ctx THEN NULL
        WHEN v_is_tributary_ctx THEN OLD.updated_by
        ELSE v_actor
    END;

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

-- 2. Guardia de pagos: conserva sobrepago/NC-ND y exige cuenta y medio en todos los gastos directos.
CREATE OR REPLACE FUNCTION cuentas_por_pagar.guard_invoice_payment_balance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
  v_inv cuentas_por_pagar.invoices%ROWTYPE;
  v_module_paid numeric(18,2);
  v_balance jsonb;
  v_current numeric(18,2);
BEGIN
  SELECT * INTO v_inv
  FROM cuentas_por_pagar.invoices
  WHERE id = NEW.invoice_id AND company_id = NEW.company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Factura inexistente para el pago' USING ERRCODE = 'P0001';
  END IF;

  IF v_inv.is_direct_expense = true THEN
    IF NEW.origin_account_id IS NULL OR NEW.payment_method IS NULL THEN
      RAISE EXCEPTION 'Los pagos de gastos directos requieren cuenta de origen y medio de pago' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
  INTO v_module_paid
  FROM cuentas_por_pagar.invoice_payments p
  LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
    ON r.company_id = p.company_id AND r.payment_id = p.id
  WHERE p.company_id = NEW.company_id AND p.invoice_id = NEW.invoice_id;

  v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
  v_current := (v_balance ->> 'current_balance')::numeric(18,2);

  IF v_current IS NULL OR v_current <= 0 THEN
    RAISE EXCEPTION 'La factura no tiene saldo pendiente por pagar (saldo a favor: %)',
      coalesce((v_balance ->> 'credit_balance_clp')::numeric, 0)
      USING ERRCODE = 'P0001';
  END IF;
  IF round(NEW.amount, 2) > v_current THEN
    RAISE EXCEPTION 'El monto del pago (%) supera el saldo pendiente actualizado (%)', NEW.amount, v_current
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.guard_invoice_payment_balance()
  FROM PUBLIC, anon, authenticated, service_role;

-- 3. Pago individual extendido con metadatos, idempotencia y reversa existentes.
DROP FUNCTION IF EXISTS public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text, bigint);

CREATE OR REPLACE FUNCTION public.cxp_register_invoice_payment(
    p_invoice_id uuid DEFAULT NULL,
    p_payment_date date DEFAULT NULL,
    p_amount numeric DEFAULT NULL,
    p_operation_id uuid DEFAULT NULL,
    p_reference text DEFAULT NULL,
    p_bsale_document_id bigint DEFAULT NULL,
    p_origin_account_id uuid DEFAULT NULL,
    p_payment_method text DEFAULT NULL,
    p_bank_reference text DEFAULT NULL,
    p_voucher_storage_path text DEFAULT NULL,
    p_voucher_file_name text DEFAULT NULL,
    p_voucher_mime_type text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar, integraciones AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_target_invoice_id uuid := p_invoice_id;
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
    v_matches_bsale boolean := false;
    v_origin_account_id uuid := p_origin_account_id;
    v_payment_method text;
    v_origin_account cuentas_por_pagar.payment_origin_accounts%ROWTYPE;
    v_bank_reference text;
    v_voucher_path text;
    v_voucher_name text;
    v_voucher_mime text;
    v_voucher_bucket text := NULL;
    v_storage_exists boolean := false;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_invoice_id IS NULL AND (p_bsale_document_id IS NULL OR p_bsale_document_id <= 0) THEN
        RAISE EXCEPTION 'Debe indicar la factura asociada al pago' USING ERRCODE = 'P0001';
    END IF;

    IF p_bsale_document_id IS NOT NULL AND p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'El identificador Bsale indicado no es válido' USING ERRCODE = 'P0001';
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

    v_payment_method := nullif(upper(btrim(coalesce(p_payment_method, ''))), '');
    v_bank_reference := nullif(btrim(p_bank_reference), '');
    v_voucher_path := nullif(btrim(p_voucher_storage_path), '');
    v_voucher_name := nullif(btrim(p_voucher_file_name), '');
    v_voucher_mime := nullif(btrim(p_voucher_mime_type), '');

    IF v_payment_method IS NOT NULL AND v_payment_method NOT IN ('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER') THEN
        RAISE EXCEPTION 'Debe seleccionar un medio de pago válido' USING ERRCODE = 'P0001';
    END IF;

    IF (v_origin_account_id IS NULL) <> (v_payment_method IS NULL) THEN
        RAISE EXCEPTION 'Debe indicar cuenta de origen y medio de pago en conjunto' USING ERRCODE = 'P0001';
    END IF;

    IF v_bank_reference IS NOT NULL AND length(v_bank_reference) > 200 THEN
        RAISE EXCEPTION 'La referencia bancaria no puede superar los 200 caracteres' USING ERRCODE = 'P0001';
    END IF;

    IF v_voucher_path IS NOT NULL AND (v_voucher_name IS NULL OR v_voucher_mime NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')) THEN
        RAISE EXCEPTION 'El comprobante adjunto debe ser PDF o imagen válida (JPG, PNG, WEBP)' USING ERRCODE = 'P0001';
    END IF;

    -- Verificar idempotencia antes de intentar crear obligación nueva,
    -- validando también correspondencia con p_invoice_id y p_bsale_document_id.
    SELECT * INTO v_existing
    FROM cuentas_por_pagar.invoice_payments
    WHERE company_id = v_company_id
      AND operation_id = p_operation_id;

    IF FOUND THEN
        SELECT * INTO v_invoice
        FROM cuentas_por_pagar.invoices
        WHERE id = v_existing.invoice_id
          AND company_id = v_company_id;

        IF (p_invoice_id IS NOT NULL AND v_existing.invoice_id <> p_invoice_id)
           OR v_existing.payment_date <> p_payment_date
           OR v_existing.amount <> v_amount
           OR v_existing.reference IS DISTINCT FROM v_reference
           OR v_existing.origin_account_id IS DISTINCT FROM v_origin_account_id
           OR v_existing.payment_method IS DISTINCT FROM v_payment_method
           OR v_existing.bank_reference IS DISTINCT FROM v_bank_reference
           OR v_existing.voucher_storage_path IS DISTINCT FROM v_voucher_path
           OR v_existing.voucher_file_name IS DISTINCT FROM v_voucher_name
           OR v_existing.voucher_mime_type IS DISTINCT FROM v_voucher_mime THEN
            RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros'
                USING ERRCODE = 'P0001';
        END IF;

        IF p_bsale_document_id IS NOT NULL THEN
            IF v_invoice.source_bsale_document_id IS NOT NULL THEN
                v_matches_bsale := (v_invoice.source_bsale_document_id = p_bsale_document_id);
            ELSE
                SELECT EXISTS (
                    SELECT 1
                    FROM integraciones.bsale_third_party_documents d
                    WHERE d.company_id = v_company_id
                      AND d.bsale_document_id = p_bsale_document_id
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
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros'
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;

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
                'origin_account_id', v_existing.origin_account_id,
                'payment_method', v_existing.payment_method,
                'bank_reference', v_existing.bank_reference,
                'voucher_storage_path', v_existing.voucher_storage_path,
                'voucher_file_name', v_existing.voucher_file_name,
                'created_at', v_existing.created_at,
                'created_by', v_existing.created_by,
                'is_reversed', false,
                'status', 'ACTIVE'
            ),
            'balance', v_balance
        );
    END IF;

    IF v_target_invoice_id IS NULL THEN
        v_target_invoice_id := cuentas_por_pagar.ensure_sii_obligation_recognized(
            v_company_id,
            p_bsale_document_id,
            'DIRECT_PAYMENT'
        );
    ELSE
        -- Orden canónico de locks (bsale -> rut:folio -> inv -> row FOR UPDATE) para evitar deadlocks.
        DECLARE
            v_pre_bsale_id bigint;
            v_pre_rut text;
            v_pre_folio text;
            v_pre_doc_type text;
        BEGIN
            SELECT i.source_bsale_document_id, i.issuer_rut, i.document_folio, i.document_type
            INTO v_pre_bsale_id, v_pre_rut, v_pre_folio, v_pre_doc_type
            FROM cuentas_por_pagar.invoices i
            WHERE i.id = v_target_invoice_id
              AND i.company_id = v_company_id;

            v_pre_bsale_id := coalesce(p_bsale_document_id, v_pre_bsale_id);
            IF v_pre_bsale_id IS NULL
               AND v_pre_folio IS NOT NULL
               AND v_pre_doc_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
                SELECT d.bsale_document_id INTO v_pre_bsale_id
                FROM integraciones.bsale_third_party_documents d
                WHERE d.company_id = v_company_id
                  AND coalesce(d.canceled, 0) = 0
                  AND d.code_sii IN ('33', '34')
                  AND d.issuer_rut_normalized = v_pre_rut
                  AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_pre_folio
                  AND (
                      (v_pre_doc_type IN ('33', '34') AND d.code_sii = v_pre_doc_type)
                      OR (v_pre_doc_type IN ('FA', 'FACTURA', 'INVOICE') AND d.code_sii = '33')
                  )
                LIMIT 1;
            END IF;

            IF v_pre_bsale_id IS NOT NULL THEN
                PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_pre_bsale_id::text, 0));
            END IF;
            IF v_pre_rut IS NOT NULL AND v_pre_folio IS NOT NULL THEN
                PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_pre_rut || ':' || v_pre_folio, 0));
            END IF;
        END;
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_target_invoice_id::text, 0));
    END IF;

    -- Serializa pagos y reversas simultáneas sobre la misma factura en Caylo.
    SELECT * INTO v_invoice
    FROM cuentas_por_pagar.invoices
    WHERE id = v_target_invoice_id
      AND company_id = v_company_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001';
    END IF;

    IF p_bsale_document_id IS NOT NULL THEN
        IF v_invoice.source_bsale_document_id IS NOT NULL THEN
            v_matches_bsale := (v_invoice.source_bsale_document_id = p_bsale_document_id);
        ELSE
            SELECT EXISTS (
                SELECT 1
                FROM integraciones.bsale_third_party_documents d
                WHERE d.company_id = v_company_id
                  AND d.bsale_document_id = p_bsale_document_id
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
            RAISE EXCEPTION 'La obligación % no corresponde al documento Bsale #%.',
                v_invoice.id, p_bsale_document_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_invoice.validation_status = 'PENDING' AND p_bsale_document_id IS NOT NULL THEN
        v_target_invoice_id := cuentas_por_pagar.ensure_sii_obligation_recognized(
            v_company_id,
            p_bsale_document_id,
            'DIRECT_PAYMENT'
        );
        SELECT * INTO v_invoice
        FROM cuentas_por_pagar.invoices
        WHERE id = v_target_invoice_id
          AND company_id = v_company_id
        FOR UPDATE;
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
        RAISE EXCEPTION 'Para facturas con saldo inicial histórico parcial, la fecha del pago debe ser posterior a la fecha de corte (%)'
            , v_invoice.historical_balance_cutoff_date
            USING ERRCODE = 'P0001';
    END IF;

    IF v_invoice.is_direct_expense = true THEN
        IF v_origin_account_id IS NULL OR v_payment_method IS NULL THEN
            RAISE EXCEPTION 'Los pagos de gastos directos requieren fecha de pago, cuenta de origen y medio de pago'
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_origin_account_id IS NOT NULL THEN
        SELECT * INTO v_origin_account
        FROM cuentas_por_pagar.payment_origin_accounts a
        WHERE a.id = v_origin_account_id
          AND a.company_id = v_company_id
          AND a.is_active = true;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'La cuenta de origen seleccionada no existe o no está activa' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_voucher_path IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = ''cuentas-por-pagar'' AND o.name = $1)'
            INTO v_storage_exists
            USING v_voucher_path;
        IF NOT coalesce(v_storage_exists, false) THEN
            RAISE EXCEPTION 'El comprobante adjunto no existe en el almacenamiento privado' USING ERRCODE = 'P0001';
        END IF;
        v_voucher_bucket := 'cuentas-por-pagar';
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
        v_amount,
        v_reference,
        p_operation_id,
        v_origin_account_id,
        v_payment_method,
        v_bank_reference,
        v_voucher_bucket,
        v_voucher_path,
        v_voucher_name,
        v_voucher_mime,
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
            'origin_account_id', v_payment.origin_account_id,
            'payment_method', v_payment.payment_method,
            'bank_reference', v_payment.bank_reference,
            'voucher_storage_path', v_payment.voucher_storage_path,
            'voucher_file_name', v_payment.voucher_file_name,
            'created_at', v_payment.created_at,
            'created_by', v_payment.created_by,
            'is_reversed', false,
            'status', 'ACTIVE'
        ),
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text, bigint, uuid, text, text, text, text, text)
    FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text, bigint, uuid, text, text, text, text, text)
    TO authenticated;

-- 4. Gasto directo Pendiente/Pagado con idempotencia y pago atómico reutilizando el RPC de pagos.
DROP FUNCTION IF EXISTS public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean);

CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense(
    p_supplier_id uuid DEFAULT NULL,
    p_concept text DEFAULT NULL,
    p_expense_category text DEFAULT NULL,
    p_document_type text DEFAULT 'SIN_DOCUMENTO',
    p_document_folio text DEFAULT NULL,
    p_issue_date date DEFAULT NULL,
    p_due_date date DEFAULT NULL,
    p_total_amount numeric DEFAULT NULL,
    p_notes text DEFAULT NULL,
    p_attachment_storage_path text DEFAULT NULL,
    p_attachment_file_name text DEFAULT NULL,
    p_attachment_mime_type text DEFAULT NULL,
    p_operation_id uuid DEFAULT NULL,
    p_confirm_unpaid boolean DEFAULT false,
    p_beneficiary_name text DEFAULT NULL,
    p_status text DEFAULT 'PENDING',
    p_payment_date date DEFAULT NULL,
    p_origin_account_id uuid DEFAULT NULL,
    p_payment_method text DEFAULT NULL,
    p_payment_operation_id uuid DEFAULT NULL,
    p_payment_reference text DEFAULT NULL,
    p_payment_bank_reference text DEFAULT NULL,
    p_payment_voucher_storage_path text DEFAULT NULL,
    p_payment_voucher_file_name text DEFAULT NULL,
    p_payment_voucher_mime_type text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar, integraciones, adquisiciones AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_status text;
    v_concept text;
    v_category text;
    v_doc_type text;
    v_folio text;
    v_notes text;
    v_beneficiary text;
    v_rut text;
    v_total numeric(18,2);
    v_att_path text;
    v_att_name text;
    v_att_mime text;
    v_att_bucket text;
    v_payment_operation_id uuid;
    v_payment_reference text;
    v_payment_method text;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_existing_payment cuentas_por_pagar.invoice_payments%ROWTYPE;
    v_inserted cuentas_por_pagar.invoices%ROWTYPE;
    v_payment_result jsonb;
    v_payment_json jsonb;
    v_module_paid numeric(18,2) := 0;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR cuentas_por_pagar.can_access(v_caylo_id) IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_operation_id IS NULL THEN
        RAISE EXCEPTION 'Se requiere un identificador de operación idempotente' USING ERRCODE = 'P0001';
    END IF;

    v_status := upper(btrim(coalesce(p_status, 'PENDING')));
    IF v_status = 'PENDIENTE' THEN
        v_status := 'PENDING';
    ELSIF v_status = 'PAGADO' THEN
        v_status := 'PAID';
    END IF;
    IF v_status NOT IN ('PENDING', 'PAID') THEN
        RAISE EXCEPTION 'Estado inicial del gasto directo inválido' USING ERRCODE = 'P0001';
    END IF;

    v_payment_operation_id := coalesce(p_payment_operation_id, p_operation_id);

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:op:' || p_operation_id::text, 0));

    -- Normalización determinística de parámetros para idempotencia y persistencia.
    v_concept := nullif(btrim(coalesce(p_concept, '')), '');
    v_category := upper(btrim(coalesce(p_expense_category, '')));
    v_doc_type := upper(btrim(coalesce(p_document_type, 'SIN_DOCUMENTO')));
    v_folio := nullif(btrim(coalesce(p_document_folio, '')), '');
    IF v_folio IS NOT NULL THEN
        v_folio := regexp_replace(v_folio, '^0+([0-9])', '\1');
    END IF;
    v_notes := nullif(btrim(coalesce(p_notes, '')), '');
    v_beneficiary := nullif(btrim(coalesce(p_beneficiary_name, '')), '');
    v_total := CASE WHEN p_total_amount IS NULL THEN NULL ELSE round(p_total_amount, 2) END;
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
    v_payment_method := nullif(upper(btrim(coalesce(p_payment_method, ''))), '');
    v_payment_reference := nullif(btrim(coalesce(p_payment_reference, '')), '');

    SELECT * INTO v_existing
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_caylo_id
      AND i.direct_expense_operation_id = p_operation_id
    LIMIT 1;

    IF FOUND THEN
        IF v_existing.supplier_id IS DISTINCT FROM p_supplier_id
           OR v_existing.service_description IS DISTINCT FROM v_concept
           OR v_existing.expense_category IS DISTINCT FROM v_category
           OR v_existing.document_type IS DISTINCT FROM v_doc_type
           OR v_existing.document_folio IS DISTINCT FROM v_folio
           OR v_existing.issue_date IS DISTINCT FROM p_issue_date
           OR v_existing.due_date IS DISTINCT FROM p_due_date
           OR v_existing.total_amount IS DISTINCT FROM v_total
           OR v_existing.expense_notes IS DISTINCT FROM v_notes
           OR v_existing.attachment_storage_path IS DISTINCT FROM v_att_path
           OR v_existing.attachment_file_name IS DISTINCT FROM v_att_name
           OR v_existing.attachment_mime_type IS DISTINCT FROM v_att_mime
           OR v_existing.beneficiary_name IS DISTINCT FROM v_beneficiary
           OR coalesce(v_existing.direct_expense_initial_status, 'PENDING') <> v_status THEN
            RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
        END IF;

        IF v_status = 'PAID' THEN
            SELECT * INTO v_existing_payment
            FROM cuentas_por_pagar.invoice_payments p
            WHERE p.company_id = v_caylo_id
              AND p.operation_id = v_payment_operation_id
              AND p.invoice_id = v_existing.id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
            END IF;

            IF v_existing_payment.payment_date IS DISTINCT FROM p_payment_date
               OR v_existing_payment.amount IS DISTINCT FROM v_total
               OR v_existing_payment.reference IS DISTINCT FROM v_payment_reference
               OR v_existing_payment.origin_account_id IS DISTINCT FROM p_origin_account_id
               OR v_existing_payment.payment_method IS DISTINCT FROM v_payment_method
               OR v_existing_payment.bank_reference IS DISTINCT FROM nullif(btrim(coalesce(p_payment_bank_reference, '')), '')
               OR v_existing_payment.voucher_storage_path IS DISTINCT FROM nullif(btrim(coalesce(p_payment_voucher_storage_path, '')), '')
               OR v_existing_payment.voucher_file_name IS DISTINCT FROM nullif(btrim(coalesce(p_payment_voucher_file_name, '')), '')
               OR v_existing_payment.voucher_mime_type IS DISTINCT FROM nullif(btrim(coalesce(p_payment_voucher_mime_type, '')), '') THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM cuentas_por_pagar.invoice_payment_reversals r
                WHERE r.company_id = v_caylo_id
                  AND r.payment_id = v_existing_payment.id
            ) THEN
                RAISE EXCEPTION 'La operación corresponde a un pago que ya fue reversado; registre una nueva operación si desea pagar nuevamente'
                    USING ERRCODE = 'P0001';
            END IF;

            v_payment_json := jsonb_build_object(
                'id', v_existing_payment.id,
                'company_id', v_existing_payment.company_id,
                'invoice_id', v_existing_payment.invoice_id,
                'payment_date', v_existing_payment.payment_date,
                'amount', v_existing_payment.amount,
                'reference', v_existing_payment.reference,
                'operation_id', v_existing_payment.operation_id,
                'origin_account_id', v_existing_payment.origin_account_id,
                'payment_method', v_existing_payment.payment_method,
                'bank_reference', v_existing_payment.bank_reference,
                'voucher_storage_path', v_existing_payment.voucher_storage_path,
                'voucher_file_name', v_existing_payment.voucher_file_name,
                'created_at', v_existing_payment.created_at,
                'created_by', v_existing_payment.created_by,
                'is_reversed', false,
                'status', 'ACTIVE'
            );
        END IF;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_caylo_id
          AND p.invoice_id = v_existing.id;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_existing, v_module_paid);

        RETURN jsonb_build_object(
            'invoice_id', v_existing.id,
            'supplier_id', v_existing.supplier_id,
            'issuer_rut', v_existing.issuer_rut,
            'beneficiary_name', v_existing.beneficiary_name,
            'document_type', v_existing.document_type,
            'document_folio', v_existing.document_folio,
            'issue_date', v_existing.issue_date,
            'due_date', v_existing.due_date,
            'total_amount', v_existing.total_amount,
            'expense_category', v_existing.expense_category,
            'is_direct_expense', v_existing.is_direct_expense,
            'validation_status', v_existing.validation_status,
            'status', v_status,
            'idempotent_replay', true,
            'payment', v_payment_json,
            'balance', v_balance
        );
    END IF;

    IF v_status = 'PENDING' AND p_confirm_unpaid IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Debe confirmar que el monto ingresado corresponde a una deuda pendiente de pago' USING ERRCODE = 'P0001';
    END IF;

    IF length(coalesce(v_concept, '')) < 3 OR length(v_concept) > 500 THEN
        RAISE EXCEPTION 'El concepto o descripción del gasto debe tener entre 3 y 500 caracteres' USING ERRCODE = 'P0001';
    END IF;

    IF v_category NOT IN ('ARRIENDO', 'SERVICIOS_BASICOS', 'TRANSPORTE_FLETE', 'MANTENCION', 'HONORARIOS', 'INSUMOS_OFICINA', 'IMPUESTOS_TASAS', 'OTROS') THEN
        RAISE EXCEPTION 'Categoría de gasto inválida' USING ERRCODE = 'P0001';
    END IF;

    IF v_doc_type NOT IN ('SIN_DOCUMENTO', '33', '34', 'BOLETA', 'BOLETA_HONORARIOS', 'COMPROBANTE') THEN
        RAISE EXCEPTION 'Tipo de documento de respaldo inválido' USING ERRCODE = 'P0001';
    END IF;

    IF p_issue_date IS NULL OR NOT isfinite(p_issue_date) THEN
        RAISE EXCEPTION 'Debe ingresar una fecha de emisión válida' USING ERRCODE = 'P0001';
    END IF;

    IF p_due_date IS NOT NULL AND (NOT isfinite(p_due_date) OR p_due_date < p_issue_date) THEN
        RAISE EXCEPTION 'La fecha de vencimiento no puede ser anterior a la fecha de emisión' USING ERRCODE = 'P0001';
    END IF;

    IF p_total_amount IS NULL OR round(p_total_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'El monto total en CLP debe ser mayor a 0' USING ERRCODE = 'P0001';
    END IF;

    IF v_doc_type = 'SIN_DOCUMENTO' THEN
        IF v_folio IS NOT NULL THEN
            RAISE EXCEPTION 'Un gasto sin documento de respaldo no debe registrar folio' USING ERRCODE = 'P0001';
        END IF;
        v_folio := NULL;
    ELSE
        IF v_folio IS NULL OR v_folio !~ '^[0-9]+$' THEN
            RAISE EXCEPTION 'Debe ingresar un número de documento numérico válido' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_notes IS NOT NULL AND length(v_notes) > 1000 THEN
        RAISE EXCEPTION 'Las observaciones no pueden exceder 1000 caracteres' USING ERRCODE = 'P0001';
    END IF;

    IF v_beneficiary IS NOT NULL AND length(v_beneficiary) > 200 THEN
        RAISE EXCEPTION 'El nombre del beneficiario no puede superar los 200 caracteres' USING ERRCODE = 'P0001';
    END IF;
    IF v_beneficiary IS NOT NULL AND v_doc_type <> 'SIN_DOCUMENTO' THEN
        RAISE EXCEPTION 'El beneficiario libre solo se permite en gastos directos sin factura' USING ERRCODE = 'P0001';
    END IF;

    IF p_supplier_id IS NULL THEN
        IF v_doc_type <> 'SIN_DOCUMENTO' THEN
            RAISE EXCEPTION 'Un gasto sin proveedor ni RUT solo puede registrarse como gasto directo sin factura' USING ERRCODE = 'P0001';
        END IF;
        v_rut := NULL;
    ELSE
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
    END IF;

    IF v_status = 'PAID' THEN
        IF p_payment_date IS NULL OR NOT isfinite(p_payment_date) THEN
            RAISE EXCEPTION 'La fecha de pago es obligatoria para un gasto pagado' USING ERRCODE = 'P0001';
        END IF;
        IF p_payment_date > (now() AT TIME ZONE 'America/Santiago')::date THEN
            RAISE EXCEPTION 'La fecha efectiva del pago no puede ser futura respecto de Chile (America/Santiago)'
                USING ERRCODE = 'P0001';
        END IF;
        IF p_origin_account_id IS NULL THEN
            RAISE EXCEPTION 'Debe seleccionar una cuenta de origen para un gasto pagado' USING ERRCODE = 'P0001';
        END IF;
        IF v_payment_method IS NULL OR v_payment_method NOT IN ('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER') THEN
            RAISE EXCEPTION 'Debe seleccionar un medio de pago válido para un gasto pagado' USING ERRCODE = 'P0001';
        END IF;
        IF v_payment_reference IS NOT NULL AND length(v_payment_reference) > 500 THEN
            RAISE EXCEPTION 'La referencia u observación no puede superar los 500 caracteres' USING ERRCODE = 'P0001';
        END IF;
    ELSE
        v_payment_method := NULL;
        v_payment_reference := NULL;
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
        beneficiary_name,
        direct_expense_operation_id,
        direct_expense_initial_status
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
        v_beneficiary,
        p_operation_id,
        v_status
    )
    RETURNING * INTO v_inserted;

    IF v_status = 'PAID' THEN
        v_payment_result := public.cxp_register_invoice_payment(
            p_invoice_id => v_inserted.id,
            p_payment_date => p_payment_date,
            p_amount => v_total,
            p_operation_id => v_payment_operation_id,
            p_reference => v_payment_reference,
            p_bsale_document_id => NULL,
            p_origin_account_id => p_origin_account_id,
            p_payment_method => v_payment_method,
            p_bank_reference => p_payment_bank_reference,
            p_voucher_storage_path => p_payment_voucher_storage_path,
            p_voucher_file_name => p_payment_voucher_file_name,
            p_voucher_mime_type => p_payment_voucher_mime_type
        );
        v_payment_json := v_payment_result -> 'payment';
        v_balance := coalesce(v_payment_result -> 'balance', cuentas_por_pagar.compute_invoice_balance(v_inserted, v_total));
    ELSE
        v_payment_json := NULL;
        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inserted, 0);
    END IF;

    RETURN jsonb_build_object(
        'invoice_id', v_inserted.id,
        'supplier_id', v_inserted.supplier_id,
        'issuer_rut', v_inserted.issuer_rut,
        'beneficiary_name', v_inserted.beneficiary_name,
        'document_type', v_inserted.document_type,
        'document_folio', v_inserted.document_folio,
        'issue_date', v_inserted.issue_date,
        'due_date', v_inserted.due_date,
        'total_amount', v_inserted.total_amount,
        'expense_category', v_inserted.expense_category,
        'is_direct_expense', v_inserted.is_direct_expense,
        'validation_status', v_inserted.validation_status,
        'status', v_status,
        'idempotent_replay', false,
        'payment', v_payment_json,
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean, text, text, date, uuid, text, uuid, text, text, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean, text, text, date, uuid, text, uuid, text, text, text, text, text) TO authenticated;

-- 5. Programación: tolera obligaciones sin identidad documental (sin proveedor ni RUT).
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
        IF v_inv.issuer_rut IS NOT NULL AND v_inv.document_folio IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_inv.issuer_rut || ':' || v_inv.document_folio, 0));
        END IF;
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
        IF v_inv.issuer_rut IS NOT NULL AND v_inv.document_folio IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_inv.issuer_rut || ':' || v_inv.document_folio, 0));
        END IF;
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

REVOKE ALL ON FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(uuid, uuid, bigint)
    FROM PUBLIC, anon, authenticated, service_role;

-- 6. Reversión: preserva idempotencia, auditoría y programaciones con locks seguros para identidad nula.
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
    IF v_invoice.issuer_rut IS NOT NULL AND v_invoice.document_folio IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_invoice.issuer_rut || ':' || v_invoice.document_folio, 0));
    END IF;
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

-- 7. Historial de pagos con metadatos de cuenta, medio y comprobante.
CREATE OR REPLACE FUNCTION public.cxp_invoice_payments(p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_module_paid numeric(18,2) := 0;
    v_reversed_amount numeric(18,2) := 0;
    v_payment_count integer := 0;
    v_reversed_count integer := 0;
    v_payments jsonb := '[]'::jsonb;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_invoice_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar la factura a consultar' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_invoice
    FROM cuentas_por_pagar.invoices
    WHERE id = p_invoice_id
      AND company_id = v_company_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001';
    END IF;

    SELECT
        coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2),
        coalesce(sum(p.amount) FILTER (WHERE r.id IS NOT NULL), 0)::numeric(18,2),
        count(*) FILTER (WHERE r.id IS NULL)::integer,
        count(*) FILTER (WHERE r.id IS NOT NULL)::integer,
        coalesce(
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
                    'origin_account_name', oa.name,
                    'payment_method', p.payment_method,
                    'bank_reference', p.bank_reference,
                    'voucher_storage_path', p.voucher_storage_path,
                    'voucher_file_name', p.voucher_file_name,
                    'created_at', p.created_at,
                    'created_by', p.created_by,
                    'created_by_name', coalesce(
                        nullif(btrim(concat_ws(' ', u.nombre, u.apellido)), ''),
                        nullif(btrim(u.email), '')
                    ),
                    'is_reversed', (r.id IS NOT NULL),
                    'status', CASE WHEN r.id IS NOT NULL THEN 'REVERSED' ELSE 'ACTIVE' END,
                    'reversal', CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
                        'id', r.id,
                        'reason', r.reason,
                        'operation_id', r.operation_id,
                        'created_at', r.created_at,
                        'created_by', r.created_by,
                        'created_by_name', coalesce(
                            nullif(btrim(concat_ws(' ', ru.nombre, ru.apellido)), ''),
                            nullif(btrim(ru.email), '')
                        )
                    ) ELSE NULL END
                )
                ORDER BY p.payment_date ASC, p.created_at ASC, p.id ASC
            ),
            '[]'::jsonb
        )
    INTO v_module_paid, v_reversed_amount, v_payment_count, v_reversed_count, v_payments
    FROM cuentas_por_pagar.invoice_payments p
    LEFT JOIN cuentas_por_pagar.payment_origin_accounts oa
        ON oa.company_id = p.company_id AND oa.id = p.origin_account_id
    LEFT JOIN portal.users u
        ON u.id = p.created_by
    LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
        ON r.company_id = p.company_id AND r.payment_id = p.id
    LEFT JOIN portal.users ru
        ON ru.id = r.created_by
    WHERE p.company_id = v_company_id
      AND p.invoice_id = v_invoice.id;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_invoice, v_module_paid);

    RETURN v_balance || jsonb_build_object(
        'payment_count', v_payment_count,
        'reversed_payment_count', v_reversed_count,
        'reversed_amount', v_reversed_amount,
        'payments', v_payments
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_invoice_payments(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_invoice_payments(uuid) TO authenticated;

-- 8. Detalle de obligación accesible para gastos directos sin proveedor.
CREATE OR REPLACE FUNCTION public.cxp_invoice_detail(p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_inv record;
    v_purchase_orders jsonb;
    v_receipts jsonb;
    v_documents jsonb;
    v_reference jsonb;
    v_unlinked_completed_count integer := 0;
BEGIN
    IF NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_invoice_id IS NULL THEN
        RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001';
    END IF;

    SELECT
        i.*,
        s.business_name AS supplier_name,
        s.fantasy_name AS supplier_fantasy_name,
        coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')) AS supplier_rut,
        s.payment_terms AS supplier_payment_terms,
        s.credit_days AS supplier_credit_days,
        nullif(btrim(concat_ws(' ', u.nombre, u.apellido)), '') AS validated_by_name
    INTO v_inv
    FROM cuentas_por_pagar.invoices i
    LEFT JOIN adquisiciones.suppliers s ON s.id = i.supplier_id
    LEFT JOIN portal.users u ON u.id = i.validated_by
    WHERE i.id = p_invoice_id AND i.company_id = v_company_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001';
    END IF;

    SELECT coalesce(jsonb_agg(po_row ORDER BY po_row.correlative), '[]'::jsonb)
    INTO v_purchase_orders
    FROM (
        SELECT DISTINCT ON (po.id)
            po.id,
            po.correlative,
            po.issue_date,
            po.status,
            po.receipt_status,
            po.payment_terms,
            po.grand_total
        FROM cuentas_por_pagar.invoice_receipt_links l
        LEFT JOIN logistica.purchase_receipts r
            ON r.id = l.receipt_id AND r.company_id = v_company_id
        JOIN adquisiciones.purchase_orders po
            ON po.id = coalesce(r.purchase_order_id, l.purchase_order_id)
           AND po.company_id = v_company_id
        WHERE l.invoice_id = v_inv.id AND l.company_id = v_company_id
        ORDER BY po.id, po.correlative
    ) po_row;

    WITH linked_receipts AS (
        SELECT DISTINCT ON (r.id)
            r.id,
            r.receipt_number,
            r.receiving_type,
            r.status,
            r.received_at,
            r.document_type,
            r.document_number,
            r.document_date,
            r.receipt_total_net,
            r.receipt_total_tax,
            r.receipt_total_gross,
            po.id AS purchase_order_id,
            po.correlative AS purchase_order_correlative
        FROM cuentas_por_pagar.invoice_receipt_links l
        JOIN logistica.purchase_receipts r
            ON r.id = l.receipt_id AND r.company_id = v_company_id
        JOIN adquisiciones.purchase_orders po
            ON po.id = r.purchase_order_id AND po.company_id = v_company_id
        WHERE l.invoice_id = v_inv.id AND l.company_id = v_company_id
        ORDER BY r.id
    ),
    receipt_docs AS (
        SELECT
            d.id,
            d.receipt_id,
            lr.receipt_number,
            d.document_number,
            d.file_name,
            d.mime_type,
            (nullif(btrim(d.storage_path), '') IS NOT NULL
             AND coalesce(d.storage_bucket, 'recepciones') = 'recepciones') AS has_file
        FROM linked_receipts lr
        JOIN logistica.receipt_documents d
            ON d.receipt_id = lr.id AND d.company_id = v_company_id
        WHERE d.document_type = 'FA'
          AND (nullif(btrim(d.document_number), '') IS NULL
               OR (btrim(d.document_number) ~ '^[0-9]+$'
                   AND regexp_replace(btrim(d.document_number), '^0+([0-9])', '\1') = v_inv.document_folio))
    )
    SELECT
        coalesce((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', lr.id,
                    'receipt_number', lr.receipt_number,
                    'receiving_type', lr.receiving_type,
                    'status', lr.status,
                    'received_at', lr.received_at,
                    'document_type', lr.document_type,
                    'document_number', lr.document_number,
                    'document_date', lr.document_date,
                    'receipt_total_net', lr.receipt_total_net,
                    'receipt_total_tax', lr.receipt_total_tax,
                    'receipt_total_gross', lr.receipt_total_gross,
                    'purchase_order_id', lr.purchase_order_id,
                    'purchase_order_correlative', lr.purchase_order_correlative,
                    'documents', coalesce((
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'id', rd.id,
                                'receipt_id', rd.receipt_id,
                                'receipt_number', rd.receipt_number,
                                'document_number', rd.document_number,
                                'file_name', rd.file_name,
                                'mime_type', rd.mime_type,
                                'has_file', rd.has_file
                            )
                            ORDER BY rd.has_file DESC, rd.id
                        )
                        FROM receipt_docs rd
                        WHERE rd.receipt_id = lr.id
                    ), '[]'::jsonb)
                )
                ORDER BY lr.document_date NULLS LAST, lr.received_at, lr.receipt_number
            )
            FROM linked_receipts lr
        ), '[]'::jsonb),
        coalesce((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', dd.id,
                    'receipt_id', dd.receipt_id,
                    'receipt_number', dd.receipt_number,
                    'document_number', dd.document_number,
                    'file_name', dd.file_name,
                    'mime_type', dd.mime_type,
                    'has_file', dd.has_file
                )
                ORDER BY dd.has_file DESC, dd.receipt_number, dd.id
            )
            FROM (
                SELECT DISTINCT ON (rd.id)
                    rd.id,
                    rd.receipt_id,
                    rd.receipt_number,
                    rd.document_number,
                    rd.file_name,
                    rd.mime_type,
                    rd.has_file
                FROM receipt_docs rd
                ORDER BY rd.id
            ) dd
        ), '[]'::jsonb)
    INTO v_receipts, v_documents;

    IF v_inv.attachment_storage_path IS NOT NULL THEN
        v_documents := v_documents || jsonb_build_array(
            jsonb_build_object(
                'id', v_inv.id,
                'receipt_id', NULL,
                'receipt_number', 'Factura directa',
                'document_number', v_inv.document_folio,
                'file_name', v_inv.attachment_file_name,
                'mime_type', v_inv.attachment_mime_type,
                'has_file', true
            )
        );
    END IF;

    IF v_inv.origin = 'RECEIPT' AND v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
        SELECT count(*)::integer
        INTO v_unlinked_completed_count
        FROM logistica.purchase_receipts r
        JOIN adquisiciones.purchase_orders p
            ON p.id = r.purchase_order_id AND p.company_id = r.company_id
        JOIN adquisiciones.suppliers s
            ON s.id = p.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
        WHERE r.company_id = v_company_id
          AND r.status = 'COMPLETED'
          AND r.document_type = 'FA'
          AND r.receiving_type = 'WAREHOUSE'
          AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_inv.issuer_rut
          AND btrim(r.document_number) ~ '^[0-9]+$'
          AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_inv.document_folio
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.invoice_receipt_links l
              WHERE l.invoice_id = v_inv.id
                AND l.company_id = v_company_id
                AND l.receipt_id = r.id
          );
    END IF;

    SELECT jsonb_build_object(
        'linked_receipts_count', count(*) FILTER (WHERE r.status = 'COMPLETED'),
        'cancelled_linked_receipts_count', count(*) FILTER (WHERE r.status <> 'COMPLETED'),
        'unlinked_completed_receipts_count', v_unlinked_completed_count,
        'reference_net_amount', coalesce(sum(r.receipt_total_net) FILTER (WHERE r.status = 'COMPLETED'), 0),
        'reference_tax_amount', coalesce(sum(r.receipt_total_tax) FILTER (WHERE r.status = 'COMPLETED'), 0),
        'reference_gross_amount', coalesce(sum(r.receipt_total_gross) FILTER (WHERE r.status = 'COMPLETED'), 0),
        'reference_gross_rounded', round(coalesce(sum(r.receipt_total_gross) FILTER (WHERE r.status = 'COMPLETED'), 0), 0),
        'receipt_document_dates', coalesce(
            array_agg(DISTINCT r.document_date ORDER BY r.document_date)
                FILTER (WHERE r.status = 'COMPLETED' AND r.document_date IS NOT NULL),
            ARRAY[]::date[]
        ),
        'missing_receipt_dates_count', count(*) FILTER (WHERE r.status = 'COMPLETED' AND r.document_date IS NULL)
    )
    INTO v_reference
    FROM cuentas_por_pagar.invoice_receipt_links l
    JOIN logistica.purchase_receipts r
        ON r.id = l.receipt_id AND r.company_id = v_company_id
    WHERE l.invoice_id = v_inv.id AND l.company_id = v_company_id;

    RETURN jsonb_build_object(
        'invoice', jsonb_build_object(
            'id', v_inv.id,
            'company_id', v_inv.company_id,
            'supplier_id', v_inv.supplier_id,
            'issuer_rut', v_inv.issuer_rut,
            'document_type', v_inv.document_type,
            'document_folio', v_inv.document_folio,
            'issue_date', v_inv.issue_date,
            'due_date', v_inv.due_date,
            'net_amount', v_inv.net_amount,
            'tax_amount', v_inv.tax_amount,
            'total_amount', v_inv.total_amount,
            'prior_payment_status', v_inv.prior_payment_status,
            'historical_initial_balance', v_inv.historical_initial_balance,
            'historical_balance_cutoff_date', v_inv.historical_balance_cutoff_date,
            'discrepancy_status', v_inv.discrepancy_status,
            'discrepancy_resolution_note', v_inv.discrepancy_resolution_note,
            'origin', v_inv.origin,
            'purchase_type', v_inv.purchase_type,
            'service_description', v_inv.service_description,
            'service_delivery_status', v_inv.service_delivery_status,
            'validation_status', v_inv.validation_status,
            'validated_at', v_inv.validated_at,
            'validated_by', v_inv.validated_by,
            'validated_by_name', v_inv.validated_by_name,
            'beneficiary_name', v_inv.beneficiary_name,
            'expense_category', v_inv.expense_category,
            'expense_notes', v_inv.expense_notes,
            'is_direct_expense', v_inv.is_direct_expense
        ),
        'supplier', jsonb_build_object(
            'id', v_inv.supplier_id,
            'business_name', v_inv.supplier_name,
            'fantasy_name', v_inv.supplier_fantasy_name,
            'rut', v_inv.supplier_rut,
            'payment_terms', v_inv.supplier_payment_terms,
            'credit_days', v_inv.supplier_credit_days
        ),
        'purchase_orders', v_purchase_orders,
        'receipts', v_receipts,
        'documents', v_documents,
        'reference', v_reference
    );
END;
$$;

NOTIFY pgrst, 'reload schema';
