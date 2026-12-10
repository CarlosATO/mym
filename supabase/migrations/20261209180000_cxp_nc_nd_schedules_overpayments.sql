-- CxP-10.24: programaciones, sobrepagos y saldos a favor asociados a la aplicación automática de NC/ND.
-- 1) Capacidad transaccional para que solo apply_tributary_financial_adjustment modifique NC/ND con pagos activos,
--    sin reabrir la validación ni alterar pagos, abonos ni programaciones existentes.
-- 2) compute_invoice_balance: saldo = factura - NC + ND - pagos activos; excedente pagado por NC tributaria
--    se expone como saldo a favor (credit_balance_clp) sin generar deuda negativa ni compensaciones.
-- 3) Reducción automática de programaciones que excedan el nuevo saldo, preservando primero las cuotas más próximas,
--    conservando fechas y registrando trazabilidad. Una ND nunca aumenta programaciones.
-- 4) Guardia backend contra sobrepagos individuales y agrupados con bloqueo de la factura.
-- La aplicación automática NC/ND permanece desactivada (tributary_financial_application_settings.enabled = false).

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.tributary_adjustment_capabilities (
  transaction_id bigint NOT NULL,
  backend_pid integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (transaction_id, backend_pid)
);
ALTER TABLE cuentas_por_pagar.tributary_adjustment_capabilities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.tributary_adjustment_capabilities FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.payment_schedule_balance_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE RESTRICT,
  schedule_id uuid NOT NULL REFERENCES cuentas_por_pagar.invoice_payment_schedules(id) ON DELETE RESTRICT,
  invoice_id uuid NOT NULL REFERENCES cuentas_por_pagar.invoices(id) ON DELETE RESTRICT,
  application_id uuid REFERENCES cuentas_por_pagar.tributary_financial_adjustment_applications(id) ON DELETE RESTRICT,
  scheduled_payment_date date NOT NULL,
  previous_amount_clp numeric(18,2) NOT NULL CHECK (previous_amount_clp > 0),
  new_amount_clp numeric(18,2) NOT NULL CHECK (new_amount_clp >= 0),
  allocated_amount_clp numeric(18,2) NOT NULL CHECK (allocated_amount_clp >= 0),
  previous_status text NOT NULL,
  new_status text NOT NULL CHECK (new_status IN ('ACTIVE', 'FULFILLED', 'CANCELLED')),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (new_amount_clp < previous_amount_clp)
);
CREATE INDEX IF NOT EXISTS payment_schedule_balance_adjustments_invoice_idx
  ON cuentas_por_pagar.payment_schedule_balance_adjustments (company_id, invoice_id, created_at DESC);
ALTER TABLE cuentas_por_pagar.payment_schedule_balance_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.payment_schedule_balance_adjustments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE cuentas_por_pagar.payment_schedule_balance_adjustments TO authenticated;
CREATE POLICY payment_schedule_balance_adjustments_read
  ON cuentas_por_pagar.payment_schedule_balance_adjustments FOR SELECT TO authenticated
  USING (cuentas_por_pagar.can_access(company_id));

-- 1. prepare_invoice: idéntica a CxP-10.11A, más el contexto tributario acotado a NC/ND.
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

    -- CxP-10.24: contexto tributario exclusivo. Solo cambian NC/ND; cualquier otro cambio lo invalida.
    IF TG_OP = 'UPDATE'
       AND EXISTS (
           SELECT 1
           FROM cuentas_por_pagar.tributary_adjustment_capabilities cap
           WHERE cap.transaction_id = txid_current()
             AND cap.backend_pid = pg_backend_pid()
       )
       AND NEW.validation_status IS NOT DISTINCT FROM OLD.validation_status
       AND (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id, NEW.is_direct_expense, NEW.expense_category, NEW.expense_notes, NEW.direct_expense_operation_id)
           IS NOT DISTINCT FROM
           (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type, OLD.source_bsale_document_id, OLD.is_direct_expense, OLD.expense_category, OLD.expense_notes, OLD.direct_expense_operation_id) THEN
        v_is_tributary_ctx := true;
    END IF;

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
           AND (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type, NEW.source_bsale_document_id, NEW.is_direct_expense, NEW.expense_category, NEW.expense_notes, NEW.direct_expense_operation_id)
               IS DISTINCT FROM
               (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type, OLD.source_bsale_document_id, OLD.is_direct_expense, OLD.expense_category, OLD.expense_notes, OLD.direct_expense_operation_id)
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

-- 2. Saldo vigente: factura - NC + ND - pagos activos, con saldo a favor explícito.
CREATE OR REPLACE FUNCTION cuentas_por_pagar.compute_invoice_balance(
  p_invoice cuentas_por_pagar.invoices,
  p_module_paid numeric
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
  v_module_paid numeric(18,2) := round(coalesce(p_module_paid, 0), 2);
  v_total numeric(18,2) := round(coalesce(p_invoice.total_amount, 0), 2);
  v_nc numeric(18,2) := round(coalesce(p_invoice.credit_note_amount_clp, 0), 2);
  v_nd numeric(18,2) := round(coalesce(p_invoice.debit_note_amount_clp, 0), 2);
  v_net numeric(18,2) := round(v_total - v_nc + v_nd, 2);
  v_historical numeric(18,2);
  v_initial numeric(18,2);
  v_prior_paid numeric(18,2);
  v_raw_balance numeric(18,2);
  v_current numeric(18,2);
  v_credit numeric(18,2);
  v_excel_paid boolean := false;
BEGIN
  IF p_invoice.validation_status <> 'VALIDATED' OR p_invoice.total_amount IS NULL OR p_invoice.total_amount <= 0 THEN
    RETURN jsonb_build_object('invoice_id', p_invoice.id, 'company_id', p_invoice.company_id, 'validation_status', p_invoice.validation_status, 'total_amount', p_invoice.total_amount, 'credit_note_amount_clp', v_nc, 'debit_note_amount_clp', v_nd, 'net_payable_amount', CASE WHEN p_invoice.total_amount IS NULL THEN NULL ELSE greatest(v_net, 0) END, 'initial_balance', NULL, 'prior_paid_amount', NULL, 'module_paid_amount', v_module_paid, 'total_paid_amount', NULL, 'current_balance', NULL, 'credit_balance_clp', 0, 'is_fully_paid', false, 'can_register_payment', false);
  END IF;
  IF v_module_paid < 0 OR v_nc < 0 OR v_nd < 0 OR v_net < 0 THEN
    RAISE EXCEPTION 'Montos de pago o notas inválidos' USING ERRCODE = 'P0001';
  END IF;

  -- El histórico Excel pagado ya incluye cualquier NC informada en ese archivo.
  -- No convertir esa NC histórica nuevamente en saldo a favor.
  v_excel_paid := p_invoice.origin = 'HISTORICAL_IMPORT'
    AND p_invoice.prior_payment_status = 'FULLY_PAID_PRIOR'
    AND EXISTS (
      SELECT 1
      FROM cuentas_por_pagar.historical_paid_excel_records hp
      WHERE hp.company_id = p_invoice.company_id
        AND hp.issuer_rut_normalized = upper(regexp_replace(btrim(p_invoice.issuer_rut), '[^0-9Kk]', '', 'g'))
        AND regexp_replace(btrim(hp.document_folio), '^0+([0-9])', '\1') = p_invoice.document_folio
    );

  IF p_invoice.prior_payment_status = 'NO_PRIOR_PAYMENTS' THEN
    v_prior_paid := 0;
    v_initial := v_net;
  ELSIF p_invoice.prior_payment_status = 'PARTIAL_PRIOR_PAYMENTS' THEN
    v_historical := round(coalesce(p_invoice.historical_initial_balance, -1), 2);
    IF v_historical <= 0 OR v_historical >= v_total THEN RAISE EXCEPTION 'Saldo inicial histórico inválido' USING ERRCODE = 'P0001'; END IF;
    -- El saldo histórico representa el saldo antes de las notas nuevas. Los pagos
    -- históricos permanecen intactos y se descuentan del neto actualizado.
    v_prior_paid := round(v_total - v_historical, 2);
    v_initial := round(v_net - v_prior_paid, 2);
  ELSIF p_invoice.prior_payment_status = 'FULLY_PAID_PRIOR' THEN
    v_prior_paid := v_total;
    v_initial := CASE WHEN v_excel_paid THEN 0 ELSE round(v_net - v_prior_paid, 2) END;
  ELSE
    RAISE EXCEPTION 'Estado de pagos anteriores inválido' USING ERRCODE = 'P0001';
  END IF;

  v_raw_balance := round(v_initial - v_module_paid, 2);
  v_current := greatest(v_raw_balance, 0);
  v_credit := greatest(-v_raw_balance, 0);

  RETURN jsonb_build_object('invoice_id', p_invoice.id, 'company_id', p_invoice.company_id, 'validation_status', p_invoice.validation_status, 'total_amount', v_total, 'credit_note_amount_clp', v_nc, 'debit_note_amount_clp', v_nd, 'net_payable_amount', v_net, 'prior_payment_status', p_invoice.prior_payment_status, 'historical_initial_balance', p_invoice.historical_initial_balance, 'historical_balance_cutoff_date', p_invoice.historical_balance_cutoff_date, 'initial_balance', v_initial, 'prior_paid_amount', v_prior_paid, 'module_paid_amount', v_module_paid, 'total_paid_amount', round(v_prior_paid + v_module_paid, 2), 'current_balance', v_current, 'credit_balance_clp', v_credit, 'is_fully_paid', v_current = 0, 'can_register_payment', v_current > 0);
END;
$$;

-- 3. Reducción de programaciones al nuevo saldo (solo reduce; nunca aumenta).
CREATE OR REPLACE FUNCTION cuentas_por_pagar.reduce_payment_schedules_to_balance(
  p_company_id uuid,
  p_invoice_id uuid,
  p_application_id uuid,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
  v_inv cuentas_por_pagar.invoices%ROWTYPE;
  v_sched cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
  v_module_paid numeric(18,2);
  v_balance jsonb;
  v_budget numeric(18,2);
  v_paid numeric(18,2);
  v_pending numeric(18,2);
  v_keep numeric(18,2);
  v_new_amount numeric(18,2);
  v_new_status text;
  v_reduced integer := 0;
  v_cancelled integer := 0;
  v_reduced_total numeric(18,2) := 0;
BEGIN
  -- El llamador mantiene la fila de la factura bloqueada (FOR UPDATE) y los bloqueos canónicos cxp:sched:*.
  SELECT * INTO v_inv
  FROM cuentas_por_pagar.invoices
  WHERE id = p_invoice_id AND company_id = p_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('reduced_count', 0, 'cancelled_count', 0, 'reduced_amount_clp', 0);
  END IF;

  SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
  INTO v_module_paid
  FROM cuentas_por_pagar.invoice_payments p
  LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
    ON r.company_id = p.company_id AND r.payment_id = p.id
  WHERE p.company_id = p_company_id AND p.invoice_id = v_inv.id;

  v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
  v_budget := coalesce((v_balance ->> 'current_balance')::numeric(18,2), 0);

  -- Preservar primero las cuotas más próximas.
  FOR v_sched IN
    SELECT s.*
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.company_id = p_company_id
      AND s.status = 'ACTIVE'
      AND (
        s.invoice_id = v_inv.id
        OR (v_inv.source_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_inv.source_bsale_document_id)
      )
    ORDER BY s.scheduled_payment_date ASC, s.created_at ASC, s.id ASC
    FOR UPDATE
  LOOP
    SELECT coalesce(sum(a.allocated_amount), 0)::numeric(18,2)
    INTO v_paid
    FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
    WHERE a.company_id = p_company_id
      AND a.schedule_id = v_sched.id
      AND a.reversed_at IS NULL;

    v_pending := greatest(round(v_sched.scheduled_amount - v_paid, 2), 0);
    v_keep := least(v_pending, v_budget);
    v_budget := round(v_budget - v_keep, 2);

    IF v_keep < v_pending THEN
      v_new_amount := round(v_paid + v_keep, 2);
      v_new_status := CASE
        WHEN v_new_amount <= 0 THEN 'CANCELLED'
        WHEN v_keep = 0 THEN 'FULFILLED'
        ELSE 'ACTIVE'
      END;

      UPDATE cuentas_por_pagar.invoice_payment_schedules s
      SET scheduled_amount = CASE WHEN v_new_amount > 0 THEN v_new_amount ELSE s.scheduled_amount END,
          status = v_new_status,
          invoice_id = coalesce(s.invoice_id, v_inv.id),
          cancelled_at = CASE WHEN v_new_status = 'CANCELLED' THEN now() ELSE s.cancelled_at END,
          cancellation_reason = CASE WHEN v_new_status = 'CANCELLED' THEN left(p_reason, 500) ELSE s.cancellation_reason END,
          fulfilled_at = CASE WHEN v_new_status = 'FULFILLED' THEN coalesce(s.fulfilled_at, now()) ELSE s.fulfilled_at END,
          updated_at = now()
      WHERE s.id = v_sched.id;

      INSERT INTO cuentas_por_pagar.payment_schedule_balance_adjustments (
        company_id, schedule_id, invoice_id, application_id, scheduled_payment_date,
        previous_amount_clp, new_amount_clp, allocated_amount_clp, previous_status, new_status, reason
      ) VALUES (
        p_company_id, v_sched.id, v_inv.id, p_application_id, v_sched.scheduled_payment_date,
        v_sched.scheduled_amount, greatest(v_new_amount, 0), v_paid, v_sched.status, v_new_status, p_reason
      );

      v_reduced_total := round(v_reduced_total + (v_pending - v_keep), 2);
      IF v_new_status = 'CANCELLED' THEN
        v_cancelled := v_cancelled + 1;
      ELSE
        v_reduced := v_reduced + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'reduced_count', v_reduced,
    'cancelled_count', v_cancelled,
    'reduced_amount_clp', v_reduced_total,
    'current_balance', v_balance -> 'current_balance',
    'credit_balance_clp', v_balance -> 'credit_balance_clp'
  );
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.reduce_payment_schedules_to_balance(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- 4. Guardia backend contra sobrepagos (individuales y agrupados).
-- Bloquea la fila de la factura (compatible con el orden canónico de los RPC de pago, que ya la
-- mantienen bloqueada) y revalida contra el saldo actualizado incluyendo NC/ND tributarias.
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

DROP TRIGGER IF EXISTS invoice_payments_guard_balance ON cuentas_por_pagar.invoice_payments;
CREATE TRIGGER invoice_payments_guard_balance
  BEFORE INSERT ON cuentas_por_pagar.invoice_payments
  FOR EACH ROW
  EXECUTE FUNCTION cuentas_por_pagar.guard_invoice_payment_balance();
