-- Cuentas por Pagar | Tratamiento financiero explícito de notas de crédito (sin contabilizarlas como pagos).
-- Separa monto original (total_amount), notas de crédito (credit_note_amount_clp),
-- pagos anteriores (prior_paid_amount), pagos del módulo (module_paid_amount) y saldo pendiente (current_balance).

ALTER TABLE cuentas_por_pagar.invoices
    ADD COLUMN IF NOT EXISTS credit_note_amount_clp numeric(18,2) NOT NULL DEFAULT 0;

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_credit_note_amount_chk,
    ADD CONSTRAINT invoices_credit_note_amount_chk
        CHECK (
            credit_note_amount_clp >= 0
            AND (total_amount IS NULL OR credit_note_amount_clp <= total_amount)
        );

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_prior_payment_balance_chk,
    ADD CONSTRAINT invoices_prior_payment_balance_chk
        CHECK (
            (prior_payment_status IN ('UNREVIEWED', 'NO_PRIOR_PAYMENTS')
                AND historical_initial_balance IS NULL
                AND historical_balance_cutoff_date IS NULL)
            OR (prior_payment_status = 'PARTIAL_PRIOR_PAYMENTS'
                AND historical_initial_balance IS NOT NULL
                AND historical_balance_cutoff_date IS NOT NULL
                AND total_amount IS NOT NULL
                AND historical_initial_balance > 0
                AND historical_initial_balance < round(total_amount - credit_note_amount_clp, 2))
            OR (prior_payment_status = 'FULLY_PAID_PRIOR'
                AND historical_initial_balance = 0
                AND historical_balance_cutoff_date IS NOT NULL
                AND total_amount IS NOT NULL)
        );

CREATE OR REPLACE FUNCTION cuentas_por_pagar.prepare_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_actor uuid := auth.uid();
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
    IF NEW.purchase_type = 'SERVICES' AND (TG_OP = 'INSERT' OR NEW.attachment_storage_path IS DISTINCT FROM OLD.attachment_storage_path) THEN
        IF nullif(btrim(coalesce(NEW.attachment_storage_path, '')), '') IS NULL THEN
            RAISE EXCEPTION 'Una factura de servicios requiere archivo de respaldo' USING ERRCODE = '23514';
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
    IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere un usuario autenticado para auditoría' USING ERRCODE = '42501'; END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.validation_status <> 'PENDING' THEN RAISE EXCEPTION 'Una factura nueva debe estar pendiente' USING ERRCODE = '23514'; END IF;
        NEW.created_at := now(); NEW.created_by := v_actor;
    ELSE
        NEW.created_at := OLD.created_at; NEW.created_by := OLD.created_by;
        IF (NEW.company_id, NEW.supplier_id) IS DISTINCT FROM (OLD.company_id, OLD.supplier_id)
           AND EXISTS (SELECT 1 FROM cuentas_por_pagar.invoice_receipt_links WHERE invoice_id = OLD.id) THEN
            RAISE EXCEPTION 'No se puede cambiar empresa o proveedor con vínculos existentes' USING ERRCODE = '23514';
        END IF;
        IF NEW.credit_note_amount_clp IS DISTINCT FROM OLD.credit_note_amount_clp
           AND EXISTS (
               SELECT 1
               FROM cuentas_por_pagar.invoice_payments p
               LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
                   ON r.company_id = p.company_id AND r.payment_id = p.id
               WHERE p.company_id = OLD.company_id
                 AND p.invoice_id = OLD.id
                 AND r.id IS NULL
           ) THEN
            RAISE EXCEPTION 'No se puede modificar el monto de notas de crédito mientras existan pagos activos vigentes; anule primero los pagos activos'
                USING ERRCODE = 'P0001';
        END IF;
        IF OLD.validation_status = 'VALIDATED' AND
           (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type)
           IS DISTINCT FROM
           (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type)
        THEN NEW.validation_status := 'PENDING'; END IF;
    END IF;
    NEW.updated_at := now(); NEW.updated_by := v_actor;
    IF NEW.validation_status = 'VALIDATED' THEN
        IF TG_OP = 'INSERT' OR OLD.validation_status <> 'VALIDATED' THEN
            NEW.validated_at := now(); NEW.validated_by := v_actor;
        ELSE NEW.validated_at := OLD.validated_at; NEW.validated_by := OLD.validated_by; END IF;
    ELSE NEW.validated_at := NULL; NEW.validated_by := NULL; END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.prepare_invoice() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION cuentas_por_pagar.compute_invoice_balance(
    p_invoice cuentas_por_pagar.invoices,
    p_module_paid numeric
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_module_paid numeric(18,2) := round(coalesce(p_module_paid, 0), 2);
    v_total_amount numeric(18,2);
    v_credit_note numeric(18,2) := round(coalesce(p_invoice.credit_note_amount_clp, 0), 2);
    v_net_payable numeric(18,2);
    v_initial_balance numeric(18,2);
    v_prior_paid numeric(18,2);
    v_total_paid numeric(18,2);
    v_current_balance numeric(18,2);
    v_is_validated boolean := (p_invoice.validation_status = 'VALIDATED' AND p_invoice.total_amount IS NOT NULL AND p_invoice.total_amount > 0);
BEGIN
    IF NOT v_is_validated THEN
        RETURN jsonb_build_object(
            'invoice_id', p_invoice.id,
            'company_id', p_invoice.company_id,
            'validation_status', p_invoice.validation_status,
            'total_amount', p_invoice.total_amount,
            'credit_note_amount_clp', v_credit_note,
            'net_payable_amount', CASE
                WHEN p_invoice.total_amount IS NOT NULL THEN round(greatest(0, p_invoice.total_amount - v_credit_note), 2)
                ELSE NULL
            END,
            'prior_payment_status', p_invoice.prior_payment_status,
            'historical_initial_balance', p_invoice.historical_initial_balance,
            'historical_balance_cutoff_date', p_invoice.historical_balance_cutoff_date,
            'initial_balance', NULL,
            'prior_paid_amount', NULL,
            'module_paid_amount', v_module_paid,
            'total_paid_amount', NULL,
            'current_balance', NULL,
            'is_fully_paid', false,
            'can_register_payment', false
        );
    END IF;

    IF v_module_paid < 0 THEN
        RAISE EXCEPTION 'El monto pagado en el módulo (%) no puede ser negativo', v_module_paid
            USING ERRCODE = 'P0001';
    END IF;

    v_total_amount := round(p_invoice.total_amount, 2);

    IF v_credit_note < 0 OR v_credit_note > v_total_amount THEN
        RAISE EXCEPTION 'La nota de crédito (%) supera el monto original (%)', v_credit_note, v_total_amount
            USING ERRCODE = 'P0001';
    END IF;

    v_net_payable := round(v_total_amount - v_credit_note, 2);

    IF v_net_payable < 0 THEN
        RAISE EXCEPTION 'El monto neto tras notas de crédito (%) no puede ser negativo', v_net_payable
            USING ERRCODE = 'P0001';
    END IF;

    IF p_invoice.prior_payment_status = 'NO_PRIOR_PAYMENTS' THEN
        v_initial_balance := v_net_payable;
    ELSIF p_invoice.prior_payment_status = 'PARTIAL_PRIOR_PAYMENTS' THEN
        IF p_invoice.historical_initial_balance IS NULL THEN
            RAISE EXCEPTION 'Factura con pago parcial previo sin saldo inicial histórico' USING ERRCODE = 'P0001';
        END IF;
        v_initial_balance := round(p_invoice.historical_initial_balance, 2);
        IF v_initial_balance <= 0 OR v_initial_balance >= v_net_payable THEN
            RAISE EXCEPTION 'El saldo inicial (%) debe ser mayor a 0 y menor al monto neto tras notas de crédito (%)',
                v_initial_balance, v_net_payable
                USING ERRCODE = 'P0001';
        END IF;
    ELSIF p_invoice.prior_payment_status = 'FULLY_PAID_PRIOR' THEN
        v_initial_balance := 0.00::numeric(18,2);
    ELSE
        RAISE EXCEPTION 'Estado de pagos anteriores inválido para cálculo de saldo: %', p_invoice.prior_payment_status
            USING ERRCODE = 'P0001';
    END IF;

    -- Las notas de crédito reducen v_net_payable, nunca se suman como pagos anteriores ni pagos del módulo.
    v_prior_paid := round(greatest(0, v_net_payable - v_initial_balance), 2);
    v_total_paid := round(v_prior_paid + v_module_paid, 2);
    v_current_balance := round(v_initial_balance - v_module_paid, 2);

    IF v_current_balance < 0 THEN
        RAISE EXCEPTION 'El saldo pendiente (%) no puede ser negativo', v_current_balance
            USING ERRCODE = 'P0001';
    END IF;

    RETURN jsonb_build_object(
        'invoice_id', p_invoice.id,
        'company_id', p_invoice.company_id,
        'validation_status', p_invoice.validation_status,
        'total_amount', v_total_amount,
        'credit_note_amount_clp', v_credit_note,
        'net_payable_amount', v_net_payable,
        'prior_payment_status', p_invoice.prior_payment_status,
        'historical_initial_balance', p_invoice.historical_initial_balance,
        'historical_balance_cutoff_date', p_invoice.historical_balance_cutoff_date,
        'initial_balance', v_initial_balance,
        'prior_paid_amount', v_prior_paid,
        'module_paid_amount', v_module_paid,
        'total_paid_amount', v_total_paid,
        'current_balance', v_current_balance,
        'is_fully_paid', (v_current_balance = 0),
        'can_register_payment', (v_current_balance > 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.compute_invoice_balance(cuentas_por_pagar.invoices, numeric) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.cxp_invoice_summaries();
CREATE FUNCTION public.cxp_invoice_summaries()
RETURNS TABLE (
    id uuid,
    validation_status text,
    issue_date date,
    due_date date,
    net_amount numeric,
    tax_amount numeric,
    total_amount numeric,
    credit_note_amount_clp numeric,
    prior_payment_status text,
    historical_initial_balance numeric,
    historical_balance_cutoff_date date,
    discrepancy_status text,
    validated_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        i.id,
        i.validation_status,
        i.issue_date,
        i.due_date,
        i.net_amount,
        i.tax_amount,
        i.total_amount,
        i.credit_note_amount_clp,
        i.prior_payment_status,
        i.historical_initial_balance,
        i.historical_balance_cutoff_date,
        i.discrepancy_status,
        i.validated_at
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
    ORDER BY i.issue_date DESC, i.created_at DESC, i.id;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_invoice_summaries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_invoice_summaries() TO authenticated;

NOTIFY pgrst, 'reload schema';
