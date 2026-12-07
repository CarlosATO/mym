-- CxP-05B: Reconocimiento automático de obligaciones por mercadería
-- Mantiene la automatización desactivada por defecto (enabled = false, activation_cutoff_date = NULL)
-- hasta definir el corte de activación antes de publicar.

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.auto_recognition_settings (
    company_id uuid PRIMARY KEY REFERENCES core.companies(id) ON DELETE CASCADE,
    enabled boolean NOT NULL DEFAULT false,
    activation_cutoff_date date NULL,
    monetary_tolerance_clp numeric(18,2) NOT NULL DEFAULT 500
        CHECK (monetary_tolerance_clp >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid NULL REFERENCES portal.users(id)
);

ALTER TABLE cuentas_por_pagar.auto_recognition_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auto_recognition_settings_select ON cuentas_por_pagar.auto_recognition_settings;
CREATE POLICY auto_recognition_settings_select
    ON cuentas_por_pagar.auto_recognition_settings
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access(company_id));

REVOKE ALL ON TABLE cuentas_por_pagar.auto_recognition_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.auto_recognition_settings TO authenticated;
GRANT ALL ON TABLE cuentas_por_pagar.auto_recognition_settings TO service_role;

INSERT INTO cuentas_por_pagar.auto_recognition_settings (
    company_id,
    enabled,
    activation_cutoff_date,
    monetary_tolerance_clp
)
VALUES (
    'd1000000-0000-0000-0000-000000000001'::uuid,
    false,
    NULL,
    500.00
)
ON CONFLICT (company_id) DO NOTHING;

ALTER TABLE cuentas_por_pagar.invoices
    ADD COLUMN IF NOT EXISTS auto_recognized boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS auto_recognized_at timestamptz NULL,
    ADD COLUMN IF NOT EXISTS auto_recognition_rule text NULL,
    ADD COLUMN IF NOT EXISTS auto_recognition_evidence jsonb NULL,
    ADD COLUMN IF NOT EXISTS reopened_at timestamptz NULL;

ALTER TABLE cuentas_por_pagar.invoices
    ALTER COLUMN created_by DROP NOT NULL,
    ALTER COLUMN updated_by DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'cuentas_por_pagar.invoices'::regclass
          AND conname = 'invoices_actor_or_auto_recognized_chk'
    ) THEN
        ALTER TABLE cuentas_por_pagar.invoices
            ADD CONSTRAINT invoices_actor_or_auto_recognized_chk
            CHECK (auto_recognized = true OR (created_by IS NOT NULL AND updated_by IS NOT NULL));
    END IF;
END $$;

ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_check3,
    ADD CONSTRAINT invoices_check3 CHECK (
        (validation_status = 'VALIDATED'::text) = (
            validated_at IS NOT NULL
            AND (validated_by IS NOT NULL OR auto_recognized = true)
        )
    );

ALTER TABLE cuentas_por_pagar.invoice_receipt_links
    ALTER COLUMN created_by DROP NOT NULL;

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.auto_recognition_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    bsale_document_id bigint NULL,
    receipt_id uuid NULL,
    invoice_id uuid NULL REFERENCES cuentas_por_pagar.invoices(id) ON DELETE SET NULL,
    issuer_rut text NULL,
    document_type text NULL,
    document_folio text NULL,
    trigger_source text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('RECOGNIZED', 'SKIPPED_INELIGIBLE', 'FLAGGED_POST_CHANGE', 'ERROR')),
    rule_code text NULL,
    sii_status_snapshot text NULL,
    sii_total_amount_clp numeric(18,2) NULL,
    receipt_total_amount_clp numeric(18,2) NULL,
    monetary_difference_clp numeric(18,2) NULL,
    tolerance_clp numeric(18,2) NULL,
    evidence jsonb NULL,
    error_message text NULL,
    resolved_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.auto_recognition_capabilities (
    transaction_id bigint NOT NULL,
    backend_pid integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (transaction_id, backend_pid)
);

REVOKE ALL ON TABLE cuentas_por_pagar.auto_recognition_capabilities FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX IF NOT EXISTS idx_cxp_auto_recognition_events_retry
    ON cuentas_por_pagar.auto_recognition_events (company_id, outcome, created_at DESC)
    WHERE resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_cxp_auto_recognition_events_identity
    ON cuentas_por_pagar.auto_recognition_events (company_id, issuer_rut, document_folio, created_at DESC);

ALTER TABLE cuentas_por_pagar.auto_recognition_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auto_recognition_events_select ON cuentas_por_pagar.auto_recognition_events;
CREATE POLICY auto_recognition_events_select
    ON cuentas_por_pagar.auto_recognition_events
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access(company_id));

REVOKE ALL ON TABLE cuentas_por_pagar.auto_recognition_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.auto_recognition_events TO authenticated;
GRANT ALL ON TABLE cuentas_por_pagar.auto_recognition_events TO service_role;

CREATE OR REPLACE FUNCTION public.cxp_auto_recognition_settings()
RETURNS TABLE (
    company_id uuid,
    enabled boolean,
    activation_cutoff_date date,
    monetary_tolerance_clp numeric,
    updated_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF auth.uid() IS NULL OR cuentas_por_pagar.can_access(v_caylo_id) IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Acceso denegado a configuración de reconocimiento automático.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        s.company_id,
        s.enabled,
        s.activation_cutoff_date,
        s.monetary_tolerance_clp,
        s.updated_at
    FROM cuentas_por_pagar.auto_recognition_settings s
    WHERE s.company_id = v_caylo_id;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_auto_recognition_settings() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_auto_recognition_settings() TO authenticated;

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

    IF v_actor IS NULL AND NOT v_is_auto_ctx THEN
        RAISE EXCEPTION 'Se requiere un usuario autenticado para auditoría' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.validation_status <> 'PENDING' AND NOT v_is_auto_ctx THEN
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
           (NEW.company_id, NEW.supplier_id, NEW.issuer_rut, NEW.document_type, NEW.document_folio, NEW.issue_date, NEW.due_date, NEW.net_amount, NEW.tax_amount, NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.historical_initial_balance, NEW.historical_balance_cutoff_date, NEW.origin, NEW.receipt_document_id, NEW.purchase_order_document_id, NEW.prior_payment_status, NEW.discrepancy_status, NEW.discrepancy_resolution_note, NEW.purchase_type, NEW.service_description, NEW.service_delivery_status, NEW.attachment_storage_bucket, NEW.attachment_storage_path, NEW.attachment_file_name, NEW.attachment_mime_type)
           IS DISTINCT FROM
           (OLD.company_id, OLD.supplier_id, OLD.issuer_rut, OLD.document_type, OLD.document_folio, OLD.issue_date, OLD.due_date, OLD.net_amount, OLD.tax_amount, OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.historical_initial_balance, OLD.historical_balance_cutoff_date, OLD.origin, OLD.receipt_document_id, OLD.purchase_order_document_id, OLD.prior_payment_status, OLD.discrepancy_status, OLD.discrepancy_resolution_note, OLD.purchase_type, OLD.service_description, OLD.service_delivery_status, OLD.attachment_storage_bucket, OLD.attachment_storage_path, OLD.attachment_file_name, OLD.attachment_mime_type)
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

CREATE OR REPLACE FUNCTION cuentas_por_pagar.prepare_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_is_auto_ctx boolean;
BEGIN
    SELECT * INTO v_invoice FROM cuentas_por_pagar.invoices WHERE id = NEW.invoice_id AND company_id = NEW.company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Factura incompatible' USING ERRCODE = '23503'; END IF;
    v_is_auto_ctx := (
        v_invoice.auto_recognized = true
        AND EXISTS (
            SELECT 1
            FROM cuentas_por_pagar.auto_recognition_capabilities cap
            WHERE cap.transaction_id = txid_current()
              AND cap.backend_pid = pg_backend_pid()
        )
    );
    IF NEW.receipt_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM logistica.purchase_receipts r JOIN adquisiciones.purchase_orders p ON p.id = r.purchase_order_id
        WHERE r.id = NEW.receipt_id AND r.company_id = NEW.company_id AND p.company_id = NEW.company_id AND p.supplier_id = v_invoice.supplier_id
    ) THEN RAISE EXCEPTION 'Recepción incompatible' USING ERRCODE = '23514'; END IF;
    IF NEW.receipt_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM logistica.purchase_receipts r
        WHERE r.id = NEW.receipt_id AND r.document_type = 'FA'
          AND (v_invoice.document_type NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') OR
               (btrim(r.document_number) ~ '^[0-9]+$' AND
                regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') <> v_invoice.document_folio))
    ) THEN RAISE EXCEPTION 'Identidad de factura incompatible con recepción' USING ERRCODE = '23514'; END IF;
    IF NEW.purchase_order_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM adquisiciones.purchase_orders p WHERE p.id = NEW.purchase_order_id AND p.company_id = NEW.company_id AND p.supplier_id = v_invoice.supplier_id
    ) THEN RAISE EXCEPTION 'OC incompatible' USING ERRCODE = '23514'; END IF;
    IF auth.uid() IS NULL AND NOT v_is_auto_ctx THEN
        RAISE EXCEPTION 'Se requiere un usuario autenticado para auditoría' USING ERRCODE = '42501';
    END IF;
    NEW.created_by := CASE WHEN v_is_auto_ctx THEN NULL ELSE auth.uid() END;
    NEW.created_at := now();
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION cuentas_por_pagar.try_auto_recognize_invoices(
    p_company_id uuid,
    p_bsale_document_ids bigint[] DEFAULT NULL,
    p_receipt_id uuid DEFAULT NULL,
    p_trigger_source text DEFAULT 'BSALE_SYNC'
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar, integraciones, logistica, adquisiciones AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_settings cuentas_por_pagar.auto_recognition_settings%ROWTYPE;
    v_cand record;
    v_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_doc_count integer;
    v_rcpt record;
    v_item_stats record;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_count integer;
    v_inv_id uuid;
    v_diff numeric(18,2);
    v_sii_total numeric(18,2);
    v_due_date date;
    v_nc_amount numeric(18,2);
    v_nd_amount numeric(18,2);
    v_discrepancy_status text;
    v_discrepancy_note text;
    v_is_sii_accepted boolean;
    v_has_sii_claim_or_pag boolean;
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

        -- 1. Verificar documento tributario Bsale inequívoco
        SELECT count(*)::integer INTO v_doc_count
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = p_company_id
          AND d.issuer_rut_normalized = v_cand.rut
          AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_cand.folio
          AND d.code_sii IN ('33', '34')
          AND coalesce(d.canceled, 0) = 0;

        IF v_doc_count <> 1 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        SELECT * INTO v_doc
        FROM integraciones.bsale_third_party_documents d
        WHERE d.company_id = p_company_id
          AND d.issuer_rut_normalized = v_cand.rut
          AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_cand.folio
          AND d.code_sii IN ('33', '34')
          AND coalesce(d.canceled, 0) = 0
        LIMIT 1;

        v_is_sii_accepted := btrim(coalesce(v_doc.sii_status, '')) IN ('[ERM]', '[ACD ERM]');
        v_has_sii_claim_or_pag := coalesce(v_doc.sii_status, '') ~ '(PAG|RCD|RFP|RFT)';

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

            -- Si ya fue reconocida automáticamente y ahora perdió elegibilidad tributaria, marcar para revisión sin borrar deuda/historial
            IF v_existing.validation_status = 'VALIDATED'
               AND v_existing.auto_recognized = true
               AND (NOT v_is_sii_accepted OR v_has_sii_claim_or_pag OR coalesce(v_doc.canceled, 0) <> 0) THEN
                UPDATE cuentas_por_pagar.invoices
                SET discrepancy_status = 'UNRESOLVED',
                    discrepancy_resolution_note = 'Cambio tributario posterior al reconocimiento automático (' || coalesce(v_doc.sii_status, 'NULL') || '); pagos bloqueados hasta revisión.',
                    validation_status = 'PENDING'
                WHERE id = v_existing.id AND company_id = p_company_id;

                INSERT INTO cuentas_por_pagar.auto_recognition_events (
                    company_id, bsale_document_id, receipt_id, invoice_id, issuer_rut, document_type, document_folio,
                    trigger_source, outcome, rule_code, sii_status_snapshot, sii_total_amount_clp, tolerance_clp
                ) VALUES (
                    p_company_id, v_doc.bsale_document_id, p_receipt_id, v_existing.id, v_cand.rut, v_doc.code_sii, v_cand.folio,
                    p_trigger_source, 'FLAGGED_POST_CHANGE', 'POST_RECOGNITION_SII_CHANGE', v_doc.sii_status, v_doc.total_amount, v_settings.monetary_tolerance_clp
                );
                v_flagged_count := v_flagged_count + 1;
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
                -- Si ya fue reconocida automáticamente y sigue VALIDATED, verificar también cambios posteriores en recepción o monto más abajo
                IF NOT (v_existing.validation_status = 'VALIDATED' AND v_existing.auto_recognized = true) THEN
                    v_skipped_count := v_skipped_count + 1;
                    CONTINUE;
                END IF;
            END IF;
        END IF;

        -- 3. Corte de activación y exclusión de deuda histórica Excel
        IF v_doc.emission_date <= v_settings.activation_cutoff_date OR coalesce(v_doc.total_amount, 0) <= 0 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        IF NOT v_is_sii_accepted OR v_has_sii_claim_or_pag THEN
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

        -- 4. Verificar recepciones físicas completas, conformes y sin faltantes/rechazos
        SELECT
            count(*)::integer AS receipt_count,
            count(*) FILTER (WHERE r.status <> 'COMPLETED' OR r.receiving_type <> 'WAREHOUSE')::integer AS non_completed_or_non_wh,
            count(*) FILTER (WHERE coalesce(p.is_active, true) = false OR coalesce(p.po_type, 'PRODUCTOS') = 'SERVICIOS' OR p.status IN ('CANCELADA', 'RECHAZADA', 'BORRADOR'))::integer AS invalid_po_count,
            count(*) FILTER (WHERE p.receipt_status <> 'RECEPCION_TOTAL')::integer AS non_total_po_count,
            count(DISTINCT p.supplier_id)::integer AS supplier_count,
            (array_agg(p.supplier_id ORDER BY p.supplier_id))[1] AS supplier_id,
            count(DISTINCT r.document_date)::integer AS date_count,
            count(*) FILTER (WHERE r.document_date IS NULL)::integer AS missing_date_count,
            min(r.document_date) AS receipt_doc_date,
            coalesce(sum(r.receipt_total_gross), 0)::numeric(18,2) AS receipt_total_gross,
            array_agg(r.id ORDER BY r.id) AS receipt_ids
        INTO v_rcpt
        FROM logistica.purchase_receipts r
        JOIN adquisiciones.purchase_orders p ON p.id = r.purchase_order_id AND p.company_id = r.company_id
        JOIN adquisiciones.suppliers s ON s.id = p.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
        WHERE r.company_id = p_company_id
          AND r.document_type = 'FA'
          AND upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g')) = v_cand.rut
          AND btrim(coalesce(r.document_number, '')) ~ '^[0-9]+$'
          AND regexp_replace(btrim(r.document_number), '^0+([0-9])', '\1') = v_cand.folio;

        IF coalesce(v_rcpt.receipt_count, 0) = 0
           OR v_rcpt.non_completed_or_non_wh > 0
           OR v_rcpt.invalid_po_count > 0
           OR v_rcpt.non_total_po_count > 0
           OR v_rcpt.supplier_count <> 1
           OR v_rcpt.date_count <> 1
           OR v_rcpt.missing_date_count > 0 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        SELECT
            count(*)::integer AS item_count,
            count(*) FILTER (WHERE coalesce(ri.condition, '') <> 'CONFORME')::integer AS non_conforme_count,
            count(*) FILTER (WHERE coalesce(ri.quantity_rejected, 0) > 0)::integer AS rejected_count,
            count(*) FILTER (WHERE coalesce(ri.quantity_missing, 0) > 0)::integer AS missing_count,
            count(*) FILTER (WHERE coalesce(ri.quantity_pending_after, 0) > 0)::integer AS pending_count
        INTO v_item_stats
        FROM logistica.purchase_receipt_items ri
        WHERE ri.company_id = p_company_id
          AND ri.receipt_id = ANY(v_rcpt.receipt_ids);

        IF coalesce(v_item_stats.item_count, 0) = 0
           OR v_item_stats.non_conforme_count > 0
           OR v_item_stats.rejected_count > 0
           OR v_item_stats.missing_count > 0
           OR v_item_stats.pending_count > 0 THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        -- 5. Verificar tolerancia monetaria
        v_sii_total := round(v_doc.total_amount, 2);
        v_diff := abs(round(v_sii_total, 0) - round(v_rcpt.receipt_total_gross, 0));

        IF v_diff > v_settings.monetary_tolerance_clp THEN
            IF v_existing.id IS NOT NULL
               AND v_existing.validation_status = 'VALIDATED'
               AND v_existing.auto_recognized = true THEN
                UPDATE cuentas_por_pagar.invoices
                SET discrepancy_status = 'UNRESOLVED',
                    discrepancy_resolution_note = format('Cambio monetario posterior al reconocimiento automático ($%s CLP > tolerancia $%s CLP); pagos bloqueados hasta revisión.', v_diff::bigint, v_settings.monetary_tolerance_clp::bigint),
                    validation_status = 'PENDING'
                WHERE id = v_existing.id AND company_id = p_company_id;

                INSERT INTO cuentas_por_pagar.auto_recognition_events (
                    company_id, bsale_document_id, receipt_id, invoice_id, issuer_rut, document_type, document_folio,
                    trigger_source, outcome, rule_code, sii_status_snapshot, sii_total_amount_clp,
                    receipt_total_amount_clp, monetary_difference_clp, tolerance_clp
                ) VALUES (
                    p_company_id, v_doc.bsale_document_id, p_receipt_id, v_existing.id, v_cand.rut, v_doc.code_sii, v_cand.folio,
                    p_trigger_source, 'FLAGGED_POST_CHANGE', 'POST_RECOGNITION_MONETARY_CHANGE', v_doc.sii_status, v_sii_total,
                    v_rcpt.receipt_total_gross, v_diff, v_settings.monetary_tolerance_clp
                );
                v_flagged_count := v_flagged_count + 1;
                CONTINUE;
            END IF;
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        IF v_existing.id IS NOT NULL
           AND v_existing.validation_status = 'VALIDATED'
           AND v_existing.auto_recognized = true THEN
            v_skipped_count := v_skipped_count + 1;
            CONTINUE;
        END IF;

        -- 6. Vincular NC/ND verificables (sin excluir por activation_cutoff_date)
        SELECT
            coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '61'), 0)::numeric(18,2),
            coalesce(sum(round(n.total_amount, 2)) FILTER (WHERE n.code_sii = '56'), 0)::numeric(18,2)
        INTO v_nc_amount, v_nd_amount
        FROM integraciones.bsale_third_party_documents n
        WHERE n.company_id = p_company_id
          AND n.issuer_rut_normalized = v_cand.rut
          AND n.code_sii IN ('61', '56')
          AND n.total_amount > 0
          AND jsonb_typeof(n.raw_json -> 'references') = 'array'
          AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(n.raw_json -> 'references') ref
              WHERE coalesce(ref ->> 'codeSii', ref ->> 'TpoDocRef', '') IN ('33', '34')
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

        v_discrepancy_status := CASE WHEN v_diff = 0 THEN 'NONE' ELSE 'RESOLVED' END;
        v_discrepancy_note := CASE
            WHEN v_diff = 0 THEN NULL
            ELSE format('Diferencia monetaria de $%s CLP dentro de tolerancia automática ($%s CLP).', v_diff::bigint, v_settings.monetary_tolerance_clp::bigint)
        END;
        v_rule := CASE
            WHEN v_diff = 0 THEN 'AUTO_EXACT_MATCH'
            ELSE 'AUTO_WITHIN_TOLERANCE'
        END;
        v_evidence := jsonb_build_object(
            'bsale_document_id', v_doc.bsale_document_id,
            'code_sii', v_doc.code_sii,
            'sii_status', v_doc.sii_status,
            'sii_total_clp', v_sii_total,
            'receipt_ids', v_rcpt.receipt_ids,
            'receipt_count', v_rcpt.receipt_count,
            'receipt_total_gross_clp', v_rcpt.receipt_total_gross,
            'monetary_difference_clp', v_diff,
            'tolerance_clp', v_settings.monetary_tolerance_clp,
            'trigger_source', p_trigger_source
        );

        IF v_existing.id IS NOT NULL THEN
            UPDATE cuentas_por_pagar.invoices
            SET
                issue_date = v_doc.emission_date,
                due_date = coalesce(due_date, v_due_date),
                net_amount = round(v_doc.net_amount, 2),
                tax_amount = round(v_doc.iva_amount, 2),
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
                auto_recognized,
                auto_recognized_at,
                auto_recognition_rule,
                auto_recognition_evidence
            )
            VALUES (
                p_company_id,
                v_rcpt.supplier_id,
                v_cand.rut,
                v_doc.code_sii,
                v_cand.folio,
                v_doc.emission_date,
                v_due_date,
                round(v_doc.net_amount, 2),
                round(v_doc.iva_amount, 2),
                v_sii_total,
                v_nc_amount,
                v_nd_amount,
                'NO_PRIOR_PAYMENTS',
                'RECEIPT',
                'PENDING',
                v_discrepancy_status,
                v_discrepancy_note,
                'PRODUCTS',
                true,
                now(),
                v_rule,
                v_evidence
            )
            ON CONFLICT (company_id, issuer_rut, document_type, document_folio) DO NOTHING
            RETURNING id INTO v_inv_id;
        END IF;

        IF v_inv_id IS NOT NULL THEN
            INSERT INTO cuentas_por_pagar.invoice_receipt_links (company_id, invoice_id, receipt_id)
            SELECT p_company_id, v_inv_id, rid
            FROM unnest(v_rcpt.receipt_ids) rid
            ON CONFLICT (invoice_id, receipt_id) WHERE receipt_id IS NOT NULL DO NOTHING;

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
                p_trigger_source, 'RECOGNIZED', v_rule, v_doc.sii_status, v_sii_total,
                v_rcpt.receipt_total_gross, v_diff, v_settings.monetary_tolerance_clp, v_evidence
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

-- Integración selectiva 1: al persistir documentos Bsale en integraciones.upsert_bsale_third_party_documents_sync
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
            NULLIF(btrim(d->>'sii_in_progress'), '')::integer AS sii_in_progress,
            CASE
                WHEN NULLIF(btrim(d->>'sii_status'), '') IS NOT NULL THEN btrim(d->>'sii_status')
                WHEN jsonb_typeof(d->'sii_status_tokens') = 'array' AND jsonb_array_length(d->'sii_status_tokens') > 0 THEN
                    '[' || array_to_string(ARRAY(SELECT jsonb_array_elements_text(d->'sii_status_tokens')), ' ') || ']'
                ELSE NULL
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

-- Integración selectiva 2: al finalizar una recepción en Bodega (logistica.create_purchase_receipt_db)
CREATE OR REPLACE FUNCTION logistica.create_purchase_receipt_db(
    p_company_id uuid,
    p_purchase_order_id uuid,
    p_receiving_type text,
    p_warehouse_id uuid,
    p_notes text,
    p_document_type text,
    p_document_number text,
    p_document_date date,
    p_items jsonb,
    p_user_id uuid,
    p_idempotency_key uuid,
    p_attachment jsonb DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, auth, core, logistica, adquisiciones, cuentas_por_pagar AS $$
DECLARE
  v_po adquisiciones.purchase_orders%ROWTYPE;
  v_existing logistica.purchase_receipts%ROWTYPE;
  v_existing_json jsonb;
  v_effective_warehouse uuid;
  v_fingerprint jsonb;
  v_managed boolean := false;
  v_result jsonb;
  v_receipt uuid;
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS NULL OR auth.uid()<>p_user_id OR p_company_id IS NULL OR NOT coalesce(core.has_company_access(p_user_id,p_company_id),false) OR NOT coalesce(core.has_permission_for_company(p_user_id,p_company_id,'logistica.receptions.create'),false) THEN
    RETURN jsonb_build_object('success',false,'error','No tiene permiso para registrar recepciones');
  END IF;
  IF p_idempotency_key IS NULL THEN
    RETURN jsonb_build_object('success',false,'error','La clave de idempotencia es obligatoria');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_company_id::text), hashtext(p_idempotency_key::text));

  SELECT * INTO v_existing
  FROM logistica.purchase_receipts
  WHERE company_id = p_company_id AND idempotency_key = p_idempotency_key;

  IF FOUND AND v_existing.purchase_order_id IS DISTINCT FROM p_purchase_order_id THEN
    RAISE EXCEPTION 'La clave de idempotencia ya pertenece a otra orden de compra' USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_po
  FROM adquisiciones.purchase_orders
  WHERE id = p_purchase_order_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_existing.id IS NOT NULL THEN
      RAISE EXCEPTION 'La clave de idempotencia ya pertenece a otra orden de compra' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object('success',false,'error','Orden de Compra no encontrada');
  END IF;

  v_effective_warehouse := CASE
    WHEN p_receiving_type = 'WAREHOUSE' THEN coalesce(p_warehouse_id, (to_jsonb(v_po)->>'warehouse_id')::uuid)
    ELSE NULL
  END;

  v_fingerprint := logistica.purchase_receipt_request_fingerprint(
    p_purchase_order_id,
    p_receiving_type,
    v_effective_warehouse,
    p_notes,
    p_document_type,
    p_document_number,
    p_document_date,
    p_items,
    p_attachment
  );

  IF v_existing.id IS NOT NULL THEN
    v_existing_json := to_jsonb(v_existing);
    IF v_existing.idempotency_request_fingerprint IS NOT NULL THEN
      IF v_existing.idempotency_request_fingerprint IS DISTINCT FROM v_fingerprint THEN
        RAISE EXCEPTION 'La clave de idempotencia ya fue utilizada con parámetros incompatibles' USING ERRCODE = '23505';
      END IF;
    ELSIF NOT logistica.purchase_receipt_matches_legacy(v_existing_json, p_company_id, v_fingerprint) THEN
      RAISE EXCEPTION 'La clave de idempotencia ya fue utilizada con parámetros incompatibles' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'receipt_id', v_existing.id,
      'receipt_number', v_existing_json->>'receipt_number',
      'idempotent', true
    );
  END IF;

  PERFORM 1 FROM adquisiciones.purchase_order_items WHERE po_id = p_purchase_order_id AND company_id = p_company_id ORDER BY id FOR UPDATE;

  SELECT coalesce(v_po.commercial_draft_revision, 0) > 0 OR EXISTS (
    SELECT 1 FROM adquisiciones.purchase_order_items i
    WHERE i.po_id = v_po.id AND i.company_id = v_po.company_id
      AND (i.purchase_unit_factor_snapshot IS NOT NULL OR i.commercial_unit_price_snapshot IS NOT NULL)
  ) INTO v_managed;

  IF coalesce(v_managed, false) THEN
    IF NOT EXISTS (SELECT 1 FROM adquisiciones.purchase_order_snapshots WHERE po_id = p_purchase_order_id AND company_id = p_company_id AND snapshot_type = 'CONFIRMED') THEN
      RAISE EXCEPTION 'Falta el snapshot comercial confirmado';
    END IF;
    INSERT INTO logistica.commercial_receipt_capabilities VALUES(txid_current(), pg_backend_pid(), p_purchase_order_id);
    INSERT INTO adquisiciones.commercial_draft_write_capabilities VALUES(txid_current(), pg_backend_pid());
  END IF;

  v_result := logistica.create_purchase_receipt_db_before_commercial(
    p_company_id, p_purchase_order_id, p_receiving_type, p_warehouse_id, p_notes,
    p_document_type, p_document_number, p_document_date, p_items, p_user_id, p_idempotency_key, p_attachment
  );

  IF coalesce((v_result->>'success')::boolean, false) AND NOT coalesce((v_result->>'idempotent')::boolean, false) THEN
    v_receipt := (v_result->>'receipt_id')::uuid;
    UPDATE logistica.purchase_receipts
    SET idempotency_request_fingerprint = v_fingerprint
    WHERE id = v_receipt AND company_id = p_company_id;

    IF coalesce(v_managed, false) THEN
      UPDATE logistica.purchase_receipts r SET receipt_total_net=x.net,receipt_total_tax=x.tax,receipt_total_gross=x.gross FROM
        (SELECT coalesce(sum(net_amount),0) net,coalesce(sum(tax_amount),0) tax,coalesce(sum(gross_amount),0) gross FROM logistica.purchase_receipt_items WHERE receipt_id=v_receipt AND company_id=p_company_id) x WHERE r.id=v_receipt AND r.company_id=p_company_id;
      UPDATE logistica.kardex_movements k SET unit_cost=i.unit_cost,total_cost=i.net_amount FROM logistica.purchase_receipt_items i
        WHERE k.source_type='PURCHASE_RECEIPT' AND k.source_id=v_receipt AND k.source_line_id=i.id AND k.company_id=p_company_id AND i.company_id=p_company_id;
    END IF;

    BEGIN
      PERFORM cuentas_por_pagar.try_auto_recognize_invoices(
        p_company_id,
        NULL,
        v_receipt,
        'WAREHOUSE_RECEIPT'
      );
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO cuentas_por_pagar.auto_recognition_events (
        company_id, receipt_id, trigger_source, outcome, error_message
      ) VALUES (
        p_company_id, v_receipt, 'WAREHOUSE_RECEIPT', 'ERROR', SQLERRM
      );
    END;
  END IF;

  IF coalesce(v_managed, false) THEN
    DELETE FROM adquisiciones.commercial_draft_write_capabilities WHERE transaction_id = txid_current() AND backend_pid = pg_backend_pid();
    DELETE FROM logistica.commercial_receipt_capabilities WHERE transaction_id = txid_current() AND backend_pid = pg_backend_pid();
  END IF;

  RETURN v_result;
END $$;

REVOKE ALL ON FUNCTION logistica.create_purchase_receipt_db(uuid,uuid,text,uuid,text,text,text,date,jsonb,uuid,uuid,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION logistica.create_purchase_receipt_db(uuid,uuid,text,uuid,text,text,text,date,jsonb,uuid,uuid,jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
