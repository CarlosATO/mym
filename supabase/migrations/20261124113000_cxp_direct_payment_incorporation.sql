-- Cuentas por Pagar | Incorporación automática al primer pago y tratamiento verificable de NC (DTE 61) / ND (DTE 56).
-- 1) Soporta debit_note_amount_clp (+ saldo) junto a credit_note_amount_clp (- saldo) en invoices, prepare_invoice() y compute_invoice_balance().
-- 2) En cxp_enable_historical_pending_invoice(bigint):
--    - Vía 1 (70 facturas Excel): conserva exactamente el descuento histórico del Excel sin duplicarlo.
--    - Vía 2 (nuevas facturas Bsale por emisión > 2026-11-20 o sincronización tardía first_seen_at > lote):
--      vincula NC (61) / ND (56) ÚNICAMENTE cuando exista referencia documental verificable en raw_json->'references'.
--      Las notas sin referencia comprobada permanecen pendientes de asociación sin alterar saldos.
--    - Mantiene excluidas las 700 pagadas y los 7 documentos históricos sin clasificar.

ALTER TABLE cuentas_por_pagar.invoices
    ADD COLUMN IF NOT EXISTS debit_note_amount_clp numeric(18,2) NOT NULL DEFAULT 0;

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_debit_note_amount_chk,
    ADD CONSTRAINT invoices_debit_note_amount_chk
        CHECK (debit_note_amount_clp >= 0);

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_credit_note_amount_chk,
    ADD CONSTRAINT invoices_credit_note_amount_chk
        CHECK (
            credit_note_amount_clp >= 0
            AND (total_amount IS NULL OR credit_note_amount_clp <= round(total_amount + debit_note_amount_clp, 2))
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
                AND historical_initial_balance < round(total_amount - credit_note_amount_clp + debit_note_amount_clp, 2))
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
           (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type)
           IS DISTINCT FROM
           (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type)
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
    v_debit_note numeric(18,2) := round(coalesce(p_invoice.debit_note_amount_clp, 0), 2);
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
            'debit_note_amount_clp', v_debit_note,
            'net_payable_amount', CASE
                WHEN p_invoice.total_amount IS NOT NULL THEN round(greatest(0, p_invoice.total_amount - v_credit_note + v_debit_note), 2)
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

    IF v_credit_note < 0 OR v_debit_note < 0 THEN
        RAISE EXCEPTION 'Las notas de crédito y débito no pueden ser negativas' USING ERRCODE = 'P0001';
    END IF;

    v_net_payable := round(v_total_amount - v_credit_note + v_debit_note, 2);

    IF v_net_payable < 0 THEN
        RAISE EXCEPTION 'El monto neto tras notas de crédito/débito (%) no puede ser negativo', v_net_payable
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
            RAISE EXCEPTION 'El saldo inicial (%) debe ser mayor a 0 y menor al monto neto tras notas (%)',
                v_initial_balance, v_net_payable
                USING ERRCODE = 'P0001';
        END IF;
    ELSIF p_invoice.prior_payment_status = 'FULLY_PAID_PRIOR' THEN
        v_initial_balance := 0.00::numeric(18,2);
    ELSE
        RAISE EXCEPTION 'Estado de pagos anteriores inválido para cálculo de saldo: %', p_invoice.prior_payment_status
            USING ERRCODE = 'P0001';
    END IF;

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
        'debit_note_amount_clp', v_debit_note,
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

DROP FUNCTION IF EXISTS public.cxp_enable_historical_pending_invoice(bigint, numeric);
DROP FUNCTION IF EXISTS public.cxp_enable_historical_pending_invoice(bigint);

CREATE FUNCTION public.cxp_enable_historical_pending_invoice(
    p_bsale_document_id bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_historical_cutoff constant date := '2026-11-20'::date;
    v_batch_imported_at timestamptz;
    v_actor uuid := auth.uid();
    v_issuer_rut text;
    v_folio text;
    v_issue_date date;
    v_due_date date;
    v_original_amount numeric(18,2);
    v_credit_note_amount numeric(18,2) := 0;
    v_debit_note_amount numeric(18,2) := 0;
    v_is_excel_pending boolean := false;
    v_supplier_id uuid;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_existing_count integer := 0;
    v_module_paid numeric(18,2) := 0;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_bsale_document_id IS NULL OR p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'Debe indicar un identificador de documento Bsale válido' USING ERRCODE = 'P0001';
    END IF;

    SELECT coalesce(max(b.imported_at), '2026-11-23T20:20:11Z'::timestamptz)
    INTO v_batch_imported_at
    FROM cuentas_por_pagar.historical_pending_excel_batches b
    WHERE b.company_id = v_company_id;

    -- Vía 1: Factura pendiente conciliada en Excel (70 facturas) — conserva descuento Excel sin duplicar
    SELECT
        v.issuer_rut_normalized,
        v.document_folio,
        v.sii_emission_date,
        v.excel_due_date,
        round(v.original_amount_clp, 2),
        round(coalesce(v.credit_note_amount_clp, 0), 2),
        true
    INTO
        v_issuer_rut,
        v_folio,
        v_issue_date,
        v_due_date,
        v_original_amount,
        v_credit_note_amount,
        v_is_excel_pending
    FROM cuentas_por_pagar.vw_historical_pending_excel_sii_match v
    WHERE v.company_id = v_company_id
      AND v.sii_document_id = p_bsale_document_id
      AND v.sii_match_status = 'EXACT'
      AND v.sii_matches = 1
      AND v.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
      AND v.pending_balance_clp > 0
      AND NOT EXISTS (
          SELECT 1
          FROM cuentas_por_pagar.historical_paid_excel_records hp
          WHERE hp.company_id = v.company_id
            AND hp.issuer_rut_normalized = v.issuer_rut_normalized
            AND hp.document_folio = v.document_folio
      )
    LIMIT 1;

    -- Vía 2: Nueva factura de compra sincronizada desde Bsale (por emisión > 2026-11-20 o sincronización tardía)
    IF NOT FOUND THEN
        SELECT
            d.issuer_rut_normalized,
            regexp_replace(btrim(d.document_number::text), '^0+([0-9])', '\1'),
            d.emission_date,
            NULL::date,
            round(d.total_amount, 2),
            0.00::numeric(18,2),
            false
        INTO
            v_issuer_rut,
            v_folio,
            v_issue_date,
            v_due_date,
            v_original_amount,
            v_credit_note_amount,
            v_is_excel_pending
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = v_company_id
          AND d.bsale_document_id = p_bsale_document_id
          AND d.code_sii IN ('33', '34')
          AND d.total_amount > 0
          AND (d.emission_date > v_historical_cutoff OR d.first_seen_at > v_batch_imported_at)
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.historical_paid_excel_records hp
              WHERE hp.company_id = d.company_id
                AND hp.issuer_rut_normalized = d.issuer_rut_normalized
                AND hp.document_folio = regexp_replace(btrim(d.document_number::text), '^0+([0-9])', '\1')
          )
        LIMIT 1;
    END IF;

    IF v_issuer_rut IS NULL THEN
        RAISE EXCEPTION 'El documento no está habilitado para pago directo (excluido por pagado históricamente o sin clasificación histórica)'
            USING ERRCODE = 'P0001';
    END IF;

    -- Vinculación automática de DTE 61 (NC) y DTE 56 (ND) ÚNICAMENTE cuando exista referencia documental verificable
    -- en raw_json->'references'. Para facturas del Excel histórico, no se duplican notas del período histórico.
    SELECT
        coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '61'), 0)::numeric(18,2),
        coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '56'), 0)::numeric(18,2)
    INTO v_credit_note_amount, v_debit_note_amount
    FROM integraciones.bsale_third_party_documents n
    WHERE n.company_id = v_company_id
      AND n.issuer_rut_normalized = v_issuer_rut
      AND n.code_sii IN ('61', '56')
      AND n.total_amount > 0
      AND (NOT v_is_excel_pending OR n.emission_date > v_historical_cutoff OR n.first_seen_at > v_batch_imported_at)
      AND jsonb_typeof(n.raw_json -> 'references') = 'array'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(n.raw_json -> 'references') ref
          WHERE coalesce(ref ->> 'codeSii', ref ->> 'TpoDocRef', '') IN ('33', '34')
            AND regexp_replace(btrim(coalesce(ref ->> 'number', ref ->> 'FolioRef', '')), '^0+([0-9])', '\1') = v_folio
      );

    IF v_is_excel_pending THEN
        -- Conservar los descuentos históricos ya acreditados mediante Excel
        SELECT round(coalesce(v.credit_note_amount_clp, 0), 2) + v_credit_note_amount
        INTO v_credit_note_amount
        FROM cuentas_por_pagar.vw_historical_pending_excel_sii_match v
        WHERE v.company_id = v_company_id
          AND v.sii_document_id = p_bsale_document_id
        LIMIT 1;
    END IF;

    IF round(v_original_amount - v_credit_note_amount + v_debit_note_amount, 2) < 0 THEN
        RAISE EXCEPTION 'Las notas de crédito verificables (%) superan el monto adeudado', v_credit_note_amount
            USING ERRCODE = 'P0001';
    END IF;

    PERFORM pg_advisory_xact_lock(
        hashtextextended('cxp:' || v_issuer_rut || ':' || v_folio, 0)
    );

    SELECT count(*)::integer INTO v_existing_count
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND i.issuer_rut = v_issuer_rut
      AND i.document_folio = v_folio
      AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34');

    IF v_existing_count > 1 THEN
        RAISE EXCEPTION 'Identidad documental ambigua en Cuentas por Pagar' USING ERRCODE = 'P0001';
    END IF;

    IF v_existing_count = 1 THEN
        SELECT * INTO v_existing
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = v_company_id
          AND i.issuer_rut = v_issuer_rut
          AND i.document_folio = v_folio
          AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
        FOR UPDATE;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_company_id
          AND p.invoice_id = v_existing.id;

        IF v_existing.validation_status = 'VALIDATED' THEN
            v_balance := cuentas_por_pagar.compute_invoice_balance(v_existing, v_module_paid);
            RETURN jsonb_build_object(
                'idempotent_replay', true,
                'invoice_id', v_existing.id,
                'validation_status', v_existing.validation_status,
                'origin', v_existing.origin,
                'due_date', v_existing.due_date,
                'balance', v_balance
            );
        END IF;

        UPDATE cuentas_por_pagar.invoices
        SET
            issue_date = v_issue_date,
            due_date = coalesce(due_date, v_due_date, v_issue_date),
            total_amount = v_original_amount,
            credit_note_amount_clp = greatest(coalesce(credit_note_amount_clp, 0), v_credit_note_amount),
            debit_note_amount_clp = greatest(coalesce(debit_note_amount_clp, 0), v_debit_note_amount),
            prior_payment_status = 'NO_PRIOR_PAYMENTS',
            historical_initial_balance = NULL,
            historical_balance_cutoff_date = NULL,
            discrepancy_status = CASE WHEN v_existing.discrepancy_status = 'UNRESOLVED' THEN 'RESOLVED' ELSE v_existing.discrepancy_status END,
            discrepancy_resolution_note = CASE
                WHEN v_existing.discrepancy_status = 'UNRESOLVED'
                    THEN coalesce(v_existing.discrepancy_resolution_note, 'Conciliación Bodega informativa; pago directo en Cuentas por Pagar.')
                ELSE v_existing.discrepancy_resolution_note
            END,
            validation_status = 'VALIDATED'
        WHERE id = v_existing.id
          AND company_id = v_company_id
        RETURNING * INTO v_inv;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
        RETURN jsonb_build_object(
            'idempotent_replay', false,
            'invoice_id', v_inv.id,
            'validation_status', v_inv.validation_status,
            'origin', v_inv.origin,
            'due_date', v_inv.due_date,
            'balance', v_balance
        );
    END IF;

    SELECT s.id INTO v_supplier_id
    FROM adquisiciones.suppliers s
    WHERE (s.company_id = v_company_id OR s.company_id IS NULL)
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_issuer_rut
    ORDER BY (s.company_id = v_company_id) DESC, s.is_active DESC NULLS LAST, s.id
    LIMIT 1;

    IF v_supplier_id IS NULL THEN
        RAISE EXCEPTION 'No existe proveedor registrado en el catálogo maestro para el RUT %',
            v_issuer_rut
            USING ERRCODE = 'P0001';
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
        credit_note_amount_clp,
        debit_note_amount_clp,
        prior_payment_status,
        discrepancy_status,
        origin,
        validation_status
    ) VALUES (
        v_company_id,
        v_supplier_id,
        v_issuer_rut,
        'FA',
        v_folio,
        v_issue_date,
        v_due_date,
        v_original_amount,
        v_credit_note_amount,
        v_debit_note_amount,
        'NO_PRIOR_PAYMENTS',
        'NONE',
        'HISTORICAL_IMPORT',
        'PENDING'
    )
    RETURNING * INTO v_inv;

    UPDATE cuentas_por_pagar.invoices
    SET validation_status = 'VALIDATED'
    WHERE id = v_inv.id
      AND company_id = v_company_id
    RETURNING * INTO v_inv;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, 0);

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'invoice_id', v_inv.id,
        'validation_status', v_inv.validation_status,
        'origin', v_inv.origin,
        'due_date', v_inv.due_date,
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_enable_historical_pending_invoice(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_enable_historical_pending_invoice(bigint) TO authenticated;

NOTIFY pgrst, 'reload schema';
