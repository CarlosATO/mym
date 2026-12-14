-- CXP-REG-01 / CXP-REG-01A: Vinculación documental entre facturas (FA / DTE 33-34) y guías de despacho (GD).
-- Propuesta de migración dirigida para revisión. No altera recepciones físicas, stock,
-- costos, pagos, saldos ni obligaciones financieras existentes.

CREATE TABLE IF NOT EXISTS logistica.receipt_document_links (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    supplier_id uuid NOT NULL REFERENCES adquisiciones.suppliers(id),
    issuer_rut text,
    guide_receipt_id uuid NOT NULL REFERENCES logistica.purchase_receipts(id) ON DELETE CASCADE,
    invoice_receipt_id uuid REFERENCES logistica.purchase_receipts(id) ON DELETE SET NULL,
    cxp_invoice_id uuid REFERENCES cuentas_por_pagar.invoices(id) ON DELETE SET NULL,
    bsale_third_party_document_id uuid REFERENCES integraciones.bsale_third_party_documents(id) ON DELETE SET NULL,
    invoice_folio text NOT NULL,
    invoice_document_type varchar(30) NOT NULL DEFAULT 'FA' CHECK (invoice_document_type IN ('FA')),
    invoice_dte_code varchar(10) CHECK (invoice_dte_code IS NULL OR invoice_dte_code IN ('33', '34')),
    invoice_date date,
    link_source varchar(30) NOT NULL DEFAULT 'POST_RECEIPT'
        CHECK (link_source IN ('DURING_GD_RECEIPT', 'DURING_FA_RECEIPT', 'POST_RECEIPT')),
    idempotency_key uuid,
    request_fingerprint jsonb,
    notes text,
    is_active boolean NOT NULL DEFAULT true,
    unlinked_at timestamptz,
    unlinked_by uuid REFERENCES portal.users(id),
    unlink_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid NOT NULL REFERENCES portal.users(id),
    CONSTRAINT receipt_document_links_target_chk
        CHECK (num_nonnulls(invoice_receipt_id, cxp_invoice_id, bsale_third_party_document_id) >= 1),
    CONSTRAINT receipt_document_links_folio_chk
        CHECK (invoice_folio ~ '^(0|[1-9][0-9]*)$'),
    CONSTRAINT receipt_document_links_different_receipts_chk
        CHECK (invoice_receipt_id IS NULL OR invoice_receipt_id <> guide_receipt_id),
    CONSTRAINT receipt_document_links_active_state_chk
        CHECK (
            (is_active = true AND unlinked_at IS NULL AND unlinked_by IS NULL AND unlink_reason IS NULL)
            OR (is_active = false AND unlinked_at IS NOT NULL AND unlinked_by IS NOT NULL AND nullif(btrim(unlink_reason), '') IS NOT NULL)
        )
);

-- Única factura activa por recepción GD (permite corregir desvinculando y conservando historial).
CREATE UNIQUE INDEX IF NOT EXISTS receipt_document_links_active_guide_uidx
    ON logistica.receipt_document_links(guide_receipt_id)
    WHERE is_active = true;

CREATE INDEX IF NOT EXISTS receipt_document_links_company_idempotency_idx
    ON logistica.receipt_document_links(company_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS receipt_document_links_company_supplier_folio_idx
    ON logistica.receipt_document_links(company_id, supplier_id, invoice_folio)
    WHERE is_active = true;

CREATE INDEX IF NOT EXISTS receipt_document_links_invoice_receipt_idx
    ON logistica.receipt_document_links(invoice_receipt_id)
    WHERE invoice_receipt_id IS NOT NULL AND is_active = true;

CREATE INDEX IF NOT EXISTS receipt_document_links_cxp_invoice_idx
    ON logistica.receipt_document_links(cxp_invoice_id)
    WHERE cxp_invoice_id IS NOT NULL AND is_active = true;

CREATE INDEX IF NOT EXISTS receipt_document_links_bsale_doc_idx
    ON logistica.receipt_document_links(bsale_third_party_document_id)
    WHERE bsale_third_party_document_id IS NOT NULL AND is_active = true;

ALTER TABLE logistica.receipt_document_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_receipt_document_links_select ON logistica.receipt_document_links;
CREATE POLICY rls_receipt_document_links_select
    ON logistica.receipt_document_links FOR SELECT TO authenticated
    USING (
        portal.has_permission('system.admin')
        OR core.has_company_access(auth.uid(), company_id)
    );

-- Escritura centralizada exclusivamente mediante RPCs autorizadas (sin INSERT/UPDATE directo de authenticated).
DROP POLICY IF EXISTS rls_receipt_document_links_insert ON logistica.receipt_document_links;

REVOKE ALL ON logistica.receipt_document_links FROM PUBLIC, anon, authenticated;
GRANT SELECT ON logistica.receipt_document_links TO authenticated;
GRANT SELECT, INSERT, UPDATE ON logistica.receipt_document_links TO service_role;

CREATE OR REPLACE FUNCTION logistica.normalize_document_folio(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
    SELECT CASE
        WHEN nullif(btrim(p_raw), '') IS NULL THEN NULL
        WHEN btrim(p_raw) ~ '^[0-9]+$' THEN regexp_replace(btrim(p_raw), '^0+([0-9])', '\1')
        ELSE NULL
    END;
$$;

CREATE OR REPLACE FUNCTION logistica.normalize_rut(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
    SELECT nullif(upper(regexp_replace(coalesce(btrim(p_raw), ''), '[.[:space:]-]', '', 'g')), '');
$$;

CREATE OR REPLACE FUNCTION logistica.prepare_receipt_document_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica, adquisiciones, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_guide logistica.purchase_receipts%ROWTYPE;
    v_guide_po adquisiciones.purchase_orders%ROWTYPE;
    v_supplier_rut text;
    v_fa_receipt logistica.purchase_receipts%ROWTYPE;
    v_fa_po adquisiciones.purchase_orders%ROWTYPE;
    v_cxp_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_bsale_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_norm_folio text;
    v_dte_code text;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Se requiere un usuario autenticado para registrar vinculaciones.' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'UPDATE' THEN
        -- Solo se permite desvincular (transición de is_active = true a false) manteniendo la relación original intacta.
        IF OLD.is_active = false THEN
            RAISE EXCEPTION 'No se puede modificar un vínculo histórico ya desvinculado.' USING ERRCODE = '23514';
        END IF;
        IF NEW.is_active = true THEN
            RAISE EXCEPTION 'No se permite modificar los datos de una vinculación activa; desvincule con motivo para corregir.' USING ERRCODE = '23514';
        END IF;
        IF (
            NEW.company_id IS DISTINCT FROM OLD.company_id
            OR NEW.supplier_id IS DISTINCT FROM OLD.supplier_id
            OR NEW.issuer_rut IS DISTINCT FROM OLD.issuer_rut
            OR NEW.guide_receipt_id IS DISTINCT FROM OLD.guide_receipt_id
            OR NEW.invoice_receipt_id IS DISTINCT FROM OLD.invoice_receipt_id
            OR NEW.cxp_invoice_id IS DISTINCT FROM OLD.cxp_invoice_id
            OR NEW.bsale_third_party_document_id IS DISTINCT FROM OLD.bsale_third_party_document_id
            OR NEW.invoice_folio IS DISTINCT FROM OLD.invoice_folio
            OR NEW.invoice_document_type IS DISTINCT FROM OLD.invoice_document_type
            OR NEW.invoice_dte_code IS DISTINCT FROM OLD.invoice_dte_code
            OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
            OR NEW.link_source IS DISTINCT FROM OLD.link_source
            OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
            OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
            OR NEW.created_at IS DISTINCT FROM OLD.created_at
            OR NEW.created_by IS DISTINCT FROM OLD.created_by
        ) THEN
            RAISE EXCEPTION 'La desvinculación debe conservar íntegramente la relación documental original.' USING ERRCODE = '23514';
        END IF;
        IF nullif(btrim(NEW.unlink_reason), '') IS NULL THEN
            RAISE EXCEPTION 'Debe indicar un motivo obligatorio para desvincular.' USING ERRCODE = '22023';
        END IF;
        NEW.unlinked_by := v_actor;
        NEW.unlinked_at := coalesce(NEW.unlinked_at, now());
        NEW.unlink_reason := btrim(NEW.unlink_reason);
        RETURN NEW;
    END IF;

    SELECT * INTO v_guide
    FROM logistica.purchase_receipts
    WHERE id = NEW.guide_receipt_id
      AND company_id = NEW.company_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Recepción de guía de despacho no encontrada para la empresa.' USING ERRCODE = '23503';
    END IF;

    IF v_guide.status <> 'COMPLETED' OR v_guide.document_type <> 'GD' THEN
        RAISE EXCEPTION 'Solo se pueden vincular recepciones completadas con documento GD.' USING ERRCODE = '23514';
    END IF;

    SELECT * INTO v_guide_po
    FROM adquisiciones.purchase_orders
    WHERE id = v_guide.purchase_order_id
      AND company_id = NEW.company_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Orden de compra de la guía no encontrada o pertenece a otra empresa.' USING ERRCODE = '23514';
    END IF;

    IF NEW.supplier_id IS NULL THEN
        NEW.supplier_id := v_guide_po.supplier_id;
    ELSIF NEW.supplier_id <> v_guide_po.supplier_id THEN
        RAISE EXCEPTION 'El proveedor de la vinculación no coincide con la orden de compra de la guía.' USING ERRCODE = '23514';
    END IF;

    SELECT logistica.normalize_rut(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')))
    INTO v_supplier_rut
    FROM adquisiciones.suppliers s
    WHERE s.id = NEW.supplier_id;

    IF NEW.issuer_rut IS NULL THEN
        NEW.issuer_rut := v_supplier_rut;
    ELSIF v_supplier_rut IS NOT NULL AND logistica.normalize_rut(NEW.issuer_rut) <> v_supplier_rut THEN
        RAISE EXCEPTION 'El RUT emisor no coincide con el proveedor de la recepción.' USING ERRCODE = '23514';
    END IF;

    NEW.invoice_document_type := 'FA';
    v_norm_folio := logistica.normalize_document_folio(NEW.invoice_folio);
    v_dte_code := nullif(btrim(NEW.invoice_dte_code), '');

    IF NEW.invoice_receipt_id IS NOT NULL THEN
        SELECT * INTO v_fa_receipt
        FROM logistica.purchase_receipts
        WHERE id = NEW.invoice_receipt_id
          AND company_id = NEW.company_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Recepción de factura no encontrada para la empresa.' USING ERRCODE = '23503';
        END IF;

        IF v_fa_receipt.status <> 'COMPLETED' OR v_fa_receipt.document_type <> 'FA' THEN
            RAISE EXCEPTION 'La recepción destino debe estar completada y corresponder a una factura (FA).' USING ERRCODE = '23514';
        END IF;

        SELECT * INTO v_fa_po
        FROM adquisiciones.purchase_orders
        WHERE id = v_fa_receipt.purchase_order_id
          AND company_id = NEW.company_id;

        IF NOT FOUND OR v_fa_po.supplier_id <> NEW.supplier_id THEN
            RAISE EXCEPTION 'La factura seleccionada pertenece a otro proveedor o empresa.' USING ERRCODE = '23514';
        END IF;

        IF v_norm_folio IS NULL THEN
            v_norm_folio := logistica.normalize_document_folio(v_fa_receipt.document_number);
        ELSIF logistica.normalize_document_folio(v_fa_receipt.document_number) IS DISTINCT FROM v_norm_folio THEN
            RAISE EXCEPTION 'El folio de la factura recepción (%) no coincide con el folio vinculado (%).',
                v_fa_receipt.document_number, v_norm_folio USING ERRCODE = '23514';
        END IF;

        IF NEW.invoice_date IS NULL THEN
            NEW.invoice_date := v_fa_receipt.document_date;
        END IF;
    END IF;

    IF NEW.cxp_invoice_id IS NOT NULL THEN
        SELECT * INTO v_cxp_invoice
        FROM cuentas_por_pagar.invoices
        WHERE id = NEW.cxp_invoice_id
          AND company_id = NEW.company_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Factura en Cuentas por Pagar no encontrada para la empresa.' USING ERRCODE = '23503';
        END IF;

        IF v_cxp_invoice.supplier_id <> NEW.supplier_id THEN
            RAISE EXCEPTION 'La factura en Cuentas por Pagar pertenece a otro proveedor.' USING ERRCODE = '23514';
        END IF;

        IF upper(btrim(v_cxp_invoice.document_type)) NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
            RAISE EXCEPTION 'El documento financiero destino no corresponde a una factura.' USING ERRCODE = '23514';
        END IF;

        IF upper(btrim(v_cxp_invoice.document_type)) IN ('33', '34') THEN
            IF v_dte_code IS NULL THEN
                v_dte_code := upper(btrim(v_cxp_invoice.document_type));
            ELSIF v_dte_code <> upper(btrim(v_cxp_invoice.document_type)) THEN
                RAISE EXCEPTION 'El tipo DTE (%) no coincide con la factura CxP (%).',
                    v_dte_code, v_cxp_invoice.document_type USING ERRCODE = '23514';
            END IF;
        END IF;

        IF v_norm_folio IS NULL THEN
            v_norm_folio := logistica.normalize_document_folio(v_cxp_invoice.document_folio);
        ELSIF logistica.normalize_document_folio(v_cxp_invoice.document_folio) IS DISTINCT FROM v_norm_folio THEN
            RAISE EXCEPTION 'El folio de la factura CxP (%) no coincide con el folio vinculado (%).',
                v_cxp_invoice.document_folio, v_norm_folio USING ERRCODE = '23514';
        END IF;

        IF NEW.invoice_date IS NULL THEN
            NEW.invoice_date := v_cxp_invoice.issue_date;
        END IF;
    END IF;

    IF NEW.bsale_third_party_document_id IS NOT NULL THEN
        SELECT * INTO v_bsale_doc
        FROM integraciones.bsale_third_party_documents
        WHERE id = NEW.bsale_third_party_document_id
          AND company_id = NEW.company_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Documento Bsale no encontrado para la empresa.' USING ERRCODE = '23503';
        END IF;

        IF coalesce(v_bsale_doc.canceled, 0) <> 0 THEN
            RAISE EXCEPTION 'No se puede vincular un documento tributario anulado en Bsale.' USING ERRCODE = '23514';
        END IF;

        IF v_bsale_doc.code_sii NOT IN ('33', '34') THEN
            RAISE EXCEPTION 'El documento Bsale debe corresponder a factura (DTE 33 o 34).' USING ERRCODE = '23514';
        END IF;

        IF v_supplier_rut IS NULL OR logistica.normalize_rut(v_bsale_doc.issuer_rut_normalized) <> v_supplier_rut THEN
            RAISE EXCEPTION 'El RUT emisor del documento Bsale no coincide con el proveedor.' USING ERRCODE = '23514';
        END IF;

        IF v_dte_code IS NULL THEN
            v_dte_code := v_bsale_doc.code_sii;
        ELSIF v_dte_code <> v_bsale_doc.code_sii THEN
            RAISE EXCEPTION 'El tipo DTE (%) no coincide con el documento Bsale (DTE %).',
                v_dte_code, v_bsale_doc.code_sii USING ERRCODE = '23514';
        END IF;

        IF v_norm_folio IS NULL THEN
            v_norm_folio := logistica.normalize_document_folio(v_bsale_doc.document_folio);
        ELSIF logistica.normalize_document_folio(v_bsale_doc.document_folio) IS DISTINCT FROM v_norm_folio THEN
            RAISE EXCEPTION 'El folio del documento Bsale (%) no coincide con el folio vinculado (%).',
                v_bsale_doc.document_folio, v_norm_folio USING ERRCODE = '23514';
        END IF;

        IF NEW.invoice_date IS NULL THEN
            NEW.invoice_date := v_bsale_doc.emission_date;
        END IF;
    END IF;

    IF v_norm_folio IS NULL THEN
        RAISE EXCEPTION 'El folio de la factura destino debe ser numérico.' USING ERRCODE = '23514';
    END IF;

    NEW.invoice_folio := v_norm_folio;
    NEW.invoice_dte_code := v_dte_code;
    NEW.created_by := v_actor;
    NEW.created_at := coalesce(NEW.created_at, now());
    NEW.is_active := true;
    NEW.unlinked_at := NULL;
    NEW.unlinked_by := NULL;
    NEW.unlink_reason := NULL;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prepare_receipt_document_link ON logistica.receipt_document_links;
CREATE TRIGGER trg_prepare_receipt_document_link
    BEFORE INSERT OR UPDATE ON logistica.receipt_document_links
    FOR EACH ROW
    EXECUTE FUNCTION logistica.prepare_receipt_document_link();

CREATE OR REPLACE FUNCTION logistica.audit_receipt_document_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, portal
AS $$
BEGIN
    INSERT INTO portal.audit_logs (
        schema_name,
        module_code,
        table_name,
        record_id,
        action,
        old_data,
        new_data,
        performed_by,
        event_type
    ) VALUES (
        'logistica',
        'LOGISTICA',
        TG_TABLE_NAME,
        NEW.id,
        TG_OP,
        CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END,
        to_jsonb(NEW),
        auth.uid(),
        CASE
            WHEN TG_OP = 'UPDATE' AND OLD.is_active = true AND NEW.is_active = false THEN 'RECEIPT_DOCUMENT_LINK_UNLINKED'
            ELSE 'RECEIPT_DOCUMENT_LINK_CREATED'
        END
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_receipt_document_link ON logistica.receipt_document_links;
CREATE TRIGGER trg_audit_receipt_document_link
    AFTER INSERT OR UPDATE ON logistica.receipt_document_links
    FOR EACH ROW
    EXECUTE FUNCTION logistica.audit_receipt_document_link();

CREATE OR REPLACE FUNCTION logistica.search_linkable_invoice_candidates(
    p_company_id uuid,
    p_supplier_id uuid,
    p_purchase_order_id uuid DEFAULT NULL,
    p_search text DEFAULT NULL
)
RETURNS TABLE (
    candidate_key text,
    invoice_folio text,
    dte_code text,
    issue_date date,
    supplier_id uuid,
    supplier_name text,
    supplier_rut text,
    invoice_receipt_id uuid,
    invoice_receipt_ids uuid[],
    invoice_receipt_numbers text[],
    cxp_invoice_id uuid,
    cxp_validation_status text,
    bsale_third_party_document_id uuid,
    source_kind text,
    is_ambiguous boolean,
    purchase_order_ids uuid[],
    purchase_order_correlatives text[],
    is_same_purchase_order boolean,
    total_amount numeric,
    has_attachment boolean,
    linked_guide_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica, adquisiciones, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_search text := nullif(btrim(p_search), '');
    v_supplier_name text;
    v_supplier_rut text;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Usuario no autenticado.' USING ERRCODE = '42501';
    END IF;
    IF NOT (
        core.has_company_access(v_actor, p_company_id)
        AND (
            portal.has_permission('system.admin')
            OR core.has_permission_for_company(v_actor, p_company_id, 'logistica.receptions.create')
        )
    ) THEN
        RAISE EXCEPTION 'Acceso denegado para consultar facturas candidatas.' USING ERRCODE = '42501';
    END IF;

    SELECT
        s.business_name::text,
        logistica.normalize_rut(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')))
    INTO v_supplier_name, v_supplier_rut
    FROM adquisiciones.suppliers s
    WHERE s.id = p_supplier_id
      AND (s.company_id IS NULL OR s.company_id = p_company_id);

    IF NOT FOUND THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH fa_receipts AS (
        SELECT
            r.id AS receipt_id,
            r.receipt_number::text AS receipt_number,
            logistica.normalize_document_folio(r.document_number) AS folio,
            r.document_date,
            r.receipt_total_gross,
            po.id AS po_id,
            po.correlative::text AS po_correlative,
            EXISTS (
                SELECT 1
                FROM logistica.receipt_documents d
                WHERE d.receipt_id = r.id
                  AND d.company_id = r.company_id
                  AND d.document_type = 'FA'
                  AND (nullif(btrim(d.storage_path), '') IS NOT NULL OR nullif(btrim(d.file_url), '') IS NOT NULL)
            ) AS has_file
        FROM logistica.purchase_receipts r
        JOIN adquisiciones.purchase_orders po
            ON po.id = r.purchase_order_id AND po.company_id = r.company_id
        WHERE r.company_id = p_company_id
          AND po.supplier_id = p_supplier_id
          AND r.status = 'COMPLETED'
          AND r.document_type = 'FA'
          AND logistica.normalize_document_folio(r.document_number) IS NOT NULL
    ),
    grouped_fa AS (
        SELECT
            fr.folio,
            min(fr.document_date) AS issue_date,
            (array_agg(
                fr.receipt_id
                ORDER BY (p_purchase_order_id IS NOT NULL AND fr.po_id = p_purchase_order_id) DESC, fr.receipt_id
            ))[1] AS primary_receipt_id,
            array_agg(fr.receipt_id ORDER BY fr.receipt_number, fr.receipt_id) AS receipt_ids,
            array_agg(fr.receipt_number ORDER BY fr.receipt_number, fr.receipt_id) AS receipt_numbers,
            array_agg(DISTINCT fr.po_id) AS po_ids,
            array_agg(DISTINCT fr.po_correlative ORDER BY fr.po_correlative) AS po_correlatives,
            bool_or(p_purchase_order_id IS NOT NULL AND fr.po_id = p_purchase_order_id) AS same_po,
            sum(coalesce(fr.receipt_total_gross, 0)) AS receipt_amount,
            bool_or(fr.has_file) AS has_attachment
        FROM fa_receipts fr
        GROUP BY fr.folio
    ),
    cxp_fa AS (
        SELECT
            logistica.normalize_document_folio(i.document_folio) AS folio,
            CASE WHEN upper(btrim(i.document_type)) IN ('33', '34') THEN upper(btrim(i.document_type)) ELSE NULL END AS dte_code,
            count(DISTINCT i.id) AS row_count,
            (array_agg(i.id ORDER BY i.created_at DESC, i.id))[1] AS cxp_invoice_id,
            (array_agg(i.validation_status ORDER BY i.created_at DESC, i.id))[1] AS validation_status,
            min(i.issue_date) AS issue_date,
            max(i.total_amount) AS total_amount,
            bool_or(i.attachment_storage_path IS NOT NULL) AS has_cxp_attachment,
            array_remove(array_agg(DISTINCT po.id), NULL) AS linked_po_ids,
            array_remove(array_agg(DISTINCT po.correlative::text), NULL) AS linked_po_correlatives
        FROM cuentas_por_pagar.invoices i
        LEFT JOIN cuentas_por_pagar.invoice_receipt_links l
            ON l.invoice_id = i.id AND l.company_id = i.company_id
        LEFT JOIN logistica.purchase_receipts lr
            ON lr.id = l.receipt_id AND lr.company_id = i.company_id
        LEFT JOIN adquisiciones.purchase_orders po
            ON po.id = coalesce(l.purchase_order_id, lr.purchase_order_id) AND po.company_id = i.company_id
        WHERE i.company_id = p_company_id
          AND i.supplier_id = p_supplier_id
          AND upper(btrim(i.document_type)) IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
          AND logistica.normalize_document_folio(i.document_folio) IS NOT NULL
        GROUP BY
            logistica.normalize_document_folio(i.document_folio),
            CASE WHEN upper(btrim(i.document_type)) IN ('33', '34') THEN upper(btrim(i.document_type)) ELSE NULL END
    ),
    bsale_fa AS (
        SELECT
            logistica.normalize_document_folio(b.document_folio) AS folio,
            b.code_sii::text AS dte_code,
            count(*) AS row_count,
            CASE WHEN count(*) = 1 THEN (array_agg(b.id ORDER BY b.id))[1] ELSE NULL END AS bsale_doc_id,
            min(b.emission_date) AS emission_date,
            max(b.total_amount) AS total_amount,
            bool_or(nullif(btrim(b.url_pdf), '') IS NOT NULL) AS has_bsale_pdf
        FROM integraciones.bsale_third_party_documents b
        WHERE b.company_id = p_company_id
          AND v_supplier_rut ~ '^[0-9]{1,8}[0-9K]$'
          AND b.issuer_rut_normalized = v_supplier_rut
          AND b.code_sii IN ('33', '34')
          AND coalesce(b.canceled, 0) = 0
          AND logistica.normalize_document_folio(b.document_folio) IS NOT NULL
        GROUP BY logistica.normalize_document_folio(b.document_folio), b.code_sii
    ),
    folio_dte_keys AS (
        SELECT b.folio, b.dte_code FROM bsale_fa b
        UNION
        SELECT c.folio, c.dte_code
        FROM cxp_fa c
        WHERE c.dte_code IS NOT NULL
           OR NOT EXISTS (SELECT 1 FROM bsale_fa b WHERE b.folio = c.folio)
        UNION
        SELECT g.folio, NULL::text AS dte_code
        FROM grouped_fa g
        WHERE NOT EXISTS (SELECT 1 FROM bsale_fa b WHERE b.folio = g.folio)
          AND NOT EXISTS (SELECT 1 FROM cxp_fa c WHERE c.folio = g.folio)
    ),
    merged AS (
        SELECT
            k.folio AS invoice_folio,
            k.dte_code,
            coalesce(b.emission_date, c.issue_date, g.issue_date) AS issue_date,
            p_supplier_id AS supplier_id,
            v_supplier_name AS supplier_name,
            v_supplier_rut AS supplier_rut,
            g.primary_receipt_id AS invoice_receipt_id,
            coalesce(g.receipt_ids, ARRAY[]::uuid[]) AS invoice_receipt_ids,
            coalesce(g.receipt_numbers, ARRAY[]::text[]) AS invoice_receipt_numbers,
            CASE WHEN c.row_count = 1 THEN c.cxp_invoice_id ELSE NULL END AS cxp_invoice_id,
            CASE WHEN c.row_count = 1 THEN c.validation_status::text ELSE NULL END AS cxp_validation_status,
            b.bsale_doc_id AS bsale_third_party_document_id,
            CASE
                WHEN g.primary_receipt_id IS NOT NULL THEN 'RECEIPT'
                WHEN c.cxp_invoice_id IS NOT NULL THEN 'CXP'
                ELSE 'BSALE'
            END AS source_kind,
            (coalesce(b.row_count, 0) > 1 OR coalesce(c.row_count, 0) > 1) AS is_ambiguous,
            coalesce(g.po_ids, c.linked_po_ids, ARRAY[]::uuid[]) AS purchase_order_ids,
            coalesce(g.po_correlatives, c.linked_po_correlatives, ARRAY[]::text[]) AS purchase_order_correlatives,
            coalesce(
                g.same_po,
                p_purchase_order_id IS NOT NULL AND p_purchase_order_id = ANY(coalesce(c.linked_po_ids, ARRAY[]::uuid[])),
                false
            ) AS is_same_purchase_order,
            coalesce(c.total_amount, b.total_amount, g.receipt_amount, 0) AS total_amount,
            coalesce(g.has_attachment, false) OR coalesce(c.has_cxp_attachment, false) OR coalesce(b.has_bsale_pdf, false) AS has_attachment
        FROM folio_dte_keys k
        LEFT JOIN bsale_fa b
            ON b.folio = k.folio AND b.dte_code = k.dte_code
        LEFT JOIN cxp_fa c
            ON c.folio = k.folio AND (c.dte_code IS NOT DISTINCT FROM k.dte_code OR (c.dte_code IS NULL AND k.dte_code IS NOT NULL))
        LEFT JOIN grouped_fa g
            ON g.folio = k.folio
    )
    SELECT
        coalesce(m.dte_code, 'FA') || ':' || m.invoice_folio AS candidate_key,
        m.invoice_folio,
        m.dte_code,
        m.issue_date,
        m.supplier_id,
        m.supplier_name,
        m.supplier_rut,
        m.invoice_receipt_id,
        m.invoice_receipt_ids,
        m.invoice_receipt_numbers,
        m.cxp_invoice_id,
        m.cxp_validation_status,
        m.bsale_third_party_document_id,
        m.source_kind,
        m.is_ambiguous,
        m.purchase_order_ids,
        m.purchase_order_correlatives,
        m.is_same_purchase_order,
        m.total_amount,
        m.has_attachment,
        (
            SELECT count(*)::integer
            FROM logistica.receipt_document_links l
            WHERE l.company_id = p_company_id
              AND l.supplier_id = p_supplier_id
              AND l.invoice_folio = m.invoice_folio
              AND (m.dte_code IS NULL OR l.invoice_dte_code IS NULL OR l.invoice_dte_code = m.dte_code)
              AND l.is_active = true
        ) AS linked_guide_count
    FROM merged m
    WHERE (
        v_search IS NULL
        OR m.invoice_folio ILIKE '%' || v_search || '%'
        OR m.supplier_name ILIKE '%' || v_search || '%'
        OR coalesce(m.dte_code, '') ILIKE '%' || v_search || '%'
        OR array_to_string(m.purchase_order_correlatives, ' ') ILIKE '%' || v_search || '%'
        OR array_to_string(m.invoice_receipt_numbers, ' ') ILIKE '%' || v_search || '%'
    )
    ORDER BY
        m.is_same_purchase_order DESC,
        m.issue_date DESC NULLS LAST,
        m.invoice_folio DESC,
        m.dte_code NULLS LAST
    LIMIT 100;
END;
$$;

CREATE OR REPLACE FUNCTION logistica.search_linkable_guide_candidates(
    p_company_id uuid,
    p_supplier_id uuid,
    p_purchase_order_id uuid DEFAULT NULL,
    p_search text DEFAULT NULL
)
RETURNS TABLE (
    guide_receipt_id uuid,
    receipt_number text,
    guide_folio text,
    document_date date,
    received_at timestamptz,
    supplier_id uuid,
    supplier_name text,
    purchase_order_id uuid,
    purchase_order_correlative text,
    is_same_purchase_order boolean,
    receipt_total_gross numeric,
    has_attachment boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica, adquisiciones
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_search text := nullif(btrim(p_search), '');
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Usuario no autenticado.' USING ERRCODE = '42501';
    END IF;
    IF NOT (
        core.has_company_access(v_actor, p_company_id)
        AND (
            portal.has_permission('system.admin')
            OR core.has_permission_for_company(v_actor, p_company_id, 'logistica.receptions.create')
        )
    ) THEN
        RAISE EXCEPTION 'Acceso denegado para consultar guías candidatas.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        r.id AS guide_receipt_id,
        r.receipt_number::text,
        logistica.normalize_document_folio(r.document_number) AS guide_folio,
        r.document_date,
        r.received_at,
        po.supplier_id,
        s.business_name::text AS supplier_name,
        po.id AS purchase_order_id,
        po.correlative::text AS purchase_order_correlative,
        (p_purchase_order_id IS NOT NULL AND po.id = p_purchase_order_id) AS is_same_purchase_order,
        coalesce(r.receipt_total_gross, 0) AS receipt_total_gross,
        EXISTS (
            SELECT 1
            FROM logistica.receipt_documents d
            WHERE d.receipt_id = r.id
              AND d.company_id = r.company_id
              AND (nullif(btrim(d.storage_path), '') IS NOT NULL OR nullif(btrim(d.file_url), '') IS NOT NULL)
        ) AS has_attachment
    FROM logistica.purchase_receipts r
    JOIN adquisiciones.purchase_orders po
        ON po.id = r.purchase_order_id AND po.company_id = r.company_id
    JOIN adquisiciones.suppliers s
        ON s.id = po.supplier_id AND (s.company_id IS NULL OR s.company_id = r.company_id)
    WHERE r.company_id = p_company_id
      AND po.supplier_id = p_supplier_id
      AND r.status = 'COMPLETED'
      AND r.document_type = 'GD'
      AND logistica.normalize_document_folio(r.document_number) IS NOT NULL
      AND NOT EXISTS (
          SELECT 1
          FROM logistica.receipt_document_links l
          WHERE l.guide_receipt_id = r.id
            AND l.is_active = true
      )
      AND (
          v_search IS NULL
          OR r.document_number ILIKE '%' || v_search || '%'
          OR r.receipt_number ILIKE '%' || v_search || '%'
          OR po.correlative ILIKE '%' || v_search || '%'
          OR s.business_name ILIKE '%' || v_search || '%'
      )
    ORDER BY
        (p_purchase_order_id IS NOT NULL AND po.id = p_purchase_order_id) DESC,
        r.document_date DESC NULLS LAST,
        r.received_at DESC
    LIMIT 100;
END;
$$;

CREATE OR REPLACE FUNCTION logistica.link_receipt_documents(
    p_company_id uuid,
    p_links jsonb,
    p_idempotency_key uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica, adquisiciones, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_item jsonb;
    v_guide_id uuid;
    v_invoice_receipt_id uuid;
    v_cxp_invoice_id uuid;
    v_bsale_doc_id uuid;
    v_invoice_folio text;
    v_dte_code text;
    v_link_source text;
    v_notes text;
    v_guide logistica.purchase_receipts%ROWTYPE;
    v_guide_po adquisiciones.purchase_orders%ROWTYPE;
    v_supplier_rut text;
    v_fa_receipt logistica.purchase_receipts%ROWTYPE;
    v_cxp_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_bsale_doc integraciones.bsale_third_party_documents%ROWTYPE;
    v_existing logistica.receipt_document_links%ROWTYPE;
    v_link_id uuid;
    v_created_count integer := 0;
    v_existing_count integer := 0;
    v_links_out jsonb := '[]'::jsonb;
    v_seen_guides uuid[] := ARRAY[]::uuid[];
    v_req_canonical jsonb;
    v_idem_canonical jsonb;
    v_idem_out jsonb;
    v_bsale_match_count integer;
    v_bsale_match_id uuid;
    v_cxp_match_count integer;
    v_cxp_match_id uuid;
    v_item_fingerprint jsonb;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Usuario no autenticado.' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        core.has_company_access(v_actor, p_company_id)
        AND (
            portal.has_permission('system.admin')
            OR core.has_permission_for_company(v_actor, p_company_id, 'logistica.receptions.create')
        )
    ) THEN
        RAISE EXCEPTION 'Acceso denegado para vincular documentos de recepción.' USING ERRCODE = '42501';
    END IF;

    IF p_links IS NULL OR jsonb_typeof(p_links) <> 'array' OR jsonb_array_length(p_links) = 0 THEN
        RAISE EXCEPTION 'Debe especificar al menos una vinculación documental.' USING ERRCODE = '22023';
    END IF;

    IF jsonb_array_length(p_links) > 50 THEN
        RAISE EXCEPTION 'No se pueden procesar más de 50 vinculaciones por operación.' USING ERRCODE = '22023';
    END IF;

    SELECT jsonb_agg(
        jsonb_build_object(
            'guide_receipt_id', nullif(btrim(val->>'guide_receipt_id'), '')::uuid,
            'invoice_receipt_id', nullif(btrim(val->>'invoice_receipt_id'), '')::uuid,
            'cxp_invoice_id', nullif(btrim(val->>'cxp_invoice_id'), '')::uuid,
            'bsale_third_party_document_id', nullif(btrim(val->>'bsale_third_party_document_id'), '')::uuid,
            'invoice_folio', logistica.normalize_document_folio(val->>'invoice_folio'),
            'invoice_dte_code', nullif(btrim(val->>'invoice_dte_code'), '')
        )
        ORDER BY nullif(btrim(val->>'guide_receipt_id'), '')::uuid
    )
    INTO v_req_canonical
    FROM jsonb_array_elements(p_links) AS val;

    IF p_idempotency_key IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(
            hashtextextended('receipt_doc_link:' || p_company_id::text || ':' || p_idempotency_key::text, 0)
        );

        SELECT
            jsonb_agg(
                coalesce(
                    l.request_fingerprint,
                    jsonb_build_object(
                        'guide_receipt_id', l.guide_receipt_id,
                        'invoice_receipt_id', l.invoice_receipt_id,
                        'cxp_invoice_id', l.cxp_invoice_id,
                        'bsale_third_party_document_id', l.bsale_third_party_document_id,
                        'invoice_folio', l.invoice_folio,
                        'invoice_dte_code', l.invoice_dte_code
                    )
                )
                ORDER BY l.guide_receipt_id
            ),
            jsonb_agg(
                jsonb_build_object(
                    'id', l.id,
                    'guide_receipt_id', l.guide_receipt_id,
                    'invoice_receipt_id', l.invoice_receipt_id,
                    'cxp_invoice_id', l.cxp_invoice_id,
                    'bsale_third_party_document_id', l.bsale_third_party_document_id,
                    'invoice_folio', l.invoice_folio,
                    'invoice_dte_code', l.invoice_dte_code,
                    'is_active', l.is_active,
                    'idempotent', true
                )
                ORDER BY l.guide_receipt_id
            )
        INTO v_idem_canonical, v_idem_out
        FROM logistica.receipt_document_links l
        WHERE l.company_id = p_company_id
          AND l.idempotency_key = p_idempotency_key;

        IF v_idem_canonical IS NOT NULL THEN
            IF v_idem_canonical IS DISTINCT FROM v_req_canonical THEN
                RAISE EXCEPTION 'Llave de idempotencia ya utilizada con una selección documental diferente.' USING ERRCODE = '23505';
            END IF;
            RETURN jsonb_build_object(
                'success', true,
                'idempotent', true,
                'created_count', 0,
                'existing_count', jsonb_array_length(v_idem_out),
                'links', v_idem_out
            );
        END IF;
    END IF;

    -- Orden determinista por guide_receipt_id para evitar deadlocks en bloqueos concurrentes.
    FOR v_item IN
        SELECT val
        FROM jsonb_array_elements(p_links) AS val
        ORDER BY nullif(btrim(val->>'guide_receipt_id'), '')::uuid
    LOOP
        v_guide_id := nullif(btrim(v_item->>'guide_receipt_id'), '')::uuid;
        v_invoice_receipt_id := nullif(btrim(v_item->>'invoice_receipt_id'), '')::uuid;
        v_cxp_invoice_id := nullif(btrim(v_item->>'cxp_invoice_id'), '')::uuid;
        v_bsale_doc_id := nullif(btrim(v_item->>'bsale_third_party_document_id'), '')::uuid;
        v_invoice_folio := logistica.normalize_document_folio(v_item->>'invoice_folio');
        v_dte_code := nullif(btrim(v_item->>'invoice_dte_code'), '');
        v_link_source := coalesce(nullif(btrim(v_item->>'link_source'), ''), 'POST_RECEIPT');
        v_notes := nullif(btrim(v_item->>'notes'), '');

        v_item_fingerprint := jsonb_build_object(
            'guide_receipt_id', v_guide_id,
            'invoice_receipt_id', v_invoice_receipt_id,
            'cxp_invoice_id', v_cxp_invoice_id,
            'bsale_third_party_document_id', v_bsale_doc_id,
            'invoice_folio', v_invoice_folio,
            'invoice_dte_code', v_dte_code
        );

        IF v_guide_id IS NULL THEN
            RAISE EXCEPTION 'Falta el identificador de la guía de despacho.' USING ERRCODE = '22023';
        END IF;

        IF v_guide_id = ANY(v_seen_guides) THEN
            RAISE EXCEPTION 'La solicitud contiene guías de despacho duplicadas.' USING ERRCODE = '23505';
        END IF;
        v_seen_guides := array_append(v_seen_guides, v_guide_id);

        SELECT r.* INTO v_guide
        FROM logistica.purchase_receipts r
        WHERE r.id = v_guide_id
          AND r.company_id = p_company_id
        FOR UPDATE OF r;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Guía de despacho no encontrada para esta empresa.' USING ERRCODE = '23503';
        END IF;

        IF v_guide.status <> 'COMPLETED' OR v_guide.document_type <> 'GD' THEN
            RAISE EXCEPTION 'La recepción % no corresponde a una guía de despacho completada.', v_guide.receipt_number USING ERRCODE = '23514';
        END IF;

        IF logistica.normalize_document_folio(v_guide.document_number) IS NULL THEN
            RAISE EXCEPTION 'La recepción % no tiene folio numérico real de guía de despacho.', v_guide.receipt_number USING ERRCODE = '23514';
        END IF;

        SELECT * INTO v_guide_po
        FROM adquisiciones.purchase_orders
        WHERE id = v_guide.purchase_order_id
          AND company_id = p_company_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Orden de compra de la guía no encontrada.' USING ERRCODE = '23503';
        END IF;

        SELECT logistica.normalize_rut(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), '')))
        INTO v_supplier_rut
        FROM adquisiciones.suppliers s
        WHERE s.id = v_guide_po.supplier_id;

        v_fa_receipt := NULL;
        v_cxp_invoice := NULL;
        v_bsale_doc := NULL;

        IF v_invoice_receipt_id IS NOT NULL THEN
            SELECT * INTO v_fa_receipt
            FROM logistica.purchase_receipts
            WHERE id = v_invoice_receipt_id
              AND company_id = p_company_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Recepción de factura no encontrada para esta empresa.' USING ERRCODE = '23503';
            END IF;

            IF v_invoice_folio IS NULL THEN
                v_invoice_folio := logistica.normalize_document_folio(v_fa_receipt.document_number);
            END IF;
        END IF;

        IF v_cxp_invoice_id IS NOT NULL THEN
            SELECT * INTO v_cxp_invoice
            FROM cuentas_por_pagar.invoices
            WHERE id = v_cxp_invoice_id
              AND company_id = p_company_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Factura en Cuentas por Pagar no encontrada para esta empresa.' USING ERRCODE = '23503';
            END IF;

            IF v_invoice_folio IS NULL THEN
                v_invoice_folio := logistica.normalize_document_folio(v_cxp_invoice.document_folio);
            END IF;
            IF v_dte_code IS NULL AND upper(btrim(v_cxp_invoice.document_type)) IN ('33', '34') THEN
                v_dte_code := upper(btrim(v_cxp_invoice.document_type));
            END IF;
        END IF;

        IF v_bsale_doc_id IS NOT NULL THEN
            SELECT * INTO v_bsale_doc
            FROM integraciones.bsale_third_party_documents
            WHERE id = v_bsale_doc_id
              AND company_id = p_company_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Documento Bsale no encontrado para esta empresa.' USING ERRCODE = '23503';
            END IF;

            IF v_invoice_folio IS NULL THEN
                v_invoice_folio := logistica.normalize_document_folio(v_bsale_doc.document_folio);
            END IF;
            IF v_dte_code IS NULL THEN
                v_dte_code := v_bsale_doc.code_sii;
            END IF;
        END IF;

        IF v_invoice_folio IS NULL THEN
            RAISE EXCEPTION 'Debe especificar un folio de factura numérico válido.' USING ERRCODE = '23514';
        END IF;

        -- Enriquecimiento pasivo no ambiguo desde CxP y Bsale cuando exista coincidencia única exacta.
        IF v_cxp_invoice_id IS NULL THEN
            SELECT count(*), (array_agg(i.id ORDER BY i.id))[1]
            INTO v_cxp_match_count, v_cxp_match_id
            FROM cuentas_por_pagar.invoices i
            WHERE i.company_id = p_company_id
              AND i.supplier_id = v_guide_po.supplier_id
              AND upper(btrim(i.document_type)) IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
              AND logistica.normalize_document_folio(i.document_folio) = v_invoice_folio
              AND (v_dte_code IS NULL OR upper(btrim(i.document_type)) NOT IN ('33', '34') OR upper(btrim(i.document_type)) = v_dte_code);

            IF v_cxp_match_count > 1 THEN
                RAISE EXCEPTION 'Coincidencia ambigua en Cuentas por Pagar para folio % (existen múltiples facturas coincidentes). Seleccione la factura específica.',
                    v_invoice_folio USING ERRCODE = '23514';
            ELSIF v_cxp_match_count = 1 THEN
                v_cxp_invoice_id := v_cxp_match_id;
            END IF;
        END IF;

        IF v_bsale_doc_id IS NULL AND v_supplier_rut ~ '^[0-9]{1,8}[0-9K]$' THEN
            SELECT count(*), (array_agg(b.id ORDER BY b.id))[1]
            INTO v_bsale_match_count, v_bsale_match_id
            FROM integraciones.bsale_third_party_documents b
            WHERE b.company_id = p_company_id
              AND b.issuer_rut_normalized = v_supplier_rut
              AND b.code_sii IN ('33', '34')
              AND coalesce(b.canceled, 0) = 0
              AND logistica.normalize_document_folio(b.document_folio) = v_invoice_folio
              AND (v_dte_code IS NULL OR b.code_sii = v_dte_code);

            IF v_bsale_match_count > 1 THEN
                RAISE EXCEPTION 'Coincidencia ambigua en Bsale para folio % (existen múltiples documentos coincidentes). Seleccione el documento específico.',
                    v_invoice_folio USING ERRCODE = '23514';
            ELSIF v_bsale_match_count = 1 THEN
                v_bsale_doc_id := v_bsale_match_id;
                SELECT * INTO v_bsale_doc
                FROM integraciones.bsale_third_party_documents
                WHERE id = v_bsale_doc_id;
                IF v_dte_code IS NULL THEN
                    v_dte_code := v_bsale_doc.code_sii;
                END IF;
            END IF;
        END IF;

        SELECT * INTO v_existing
        FROM logistica.receipt_document_links l
        WHERE l.guide_receipt_id = v_guide_id
          AND l.is_active = true
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing.company_id = p_company_id
               AND v_existing.supplier_id = v_guide_po.supplier_id
               AND v_existing.invoice_folio = v_invoice_folio
               AND (v_dte_code IS NULL OR v_existing.invoice_dte_code IS NULL OR v_existing.invoice_dte_code = v_dte_code)
               AND (v_invoice_receipt_id IS NULL OR v_existing.invoice_receipt_id IS NULL OR v_existing.invoice_receipt_id = v_invoice_receipt_id)
               AND (v_cxp_invoice_id IS NULL OR v_existing.cxp_invoice_id IS NULL OR v_existing.cxp_invoice_id = v_cxp_invoice_id)
               AND (v_bsale_doc_id IS NULL OR v_existing.bsale_third_party_document_id IS NULL OR v_existing.bsale_third_party_document_id = v_bsale_doc_id) THEN
                v_existing_count := v_existing_count + 1;
                v_links_out := v_links_out || jsonb_build_array(
                    jsonb_build_object(
                        'id', v_existing.id,
                        'guide_receipt_id', v_existing.guide_receipt_id,
                        'invoice_receipt_id', v_existing.invoice_receipt_id,
                        'cxp_invoice_id', v_existing.cxp_invoice_id,
                        'bsale_third_party_document_id', v_existing.bsale_third_party_document_id,
                        'invoice_folio', v_existing.invoice_folio,
                        'invoice_dte_code', v_existing.invoice_dte_code,
                        'idempotent', true
                    )
                );
                CONTINUE;
            END IF;

            RAISE EXCEPTION 'La guía de despacho % ya se encuentra asociada a otra factura (FA %). Desvincule primero si requiere corregir.',
                v_guide.receipt_number, v_existing.invoice_folio USING ERRCODE = '23505';
        END IF;

        INSERT INTO logistica.receipt_document_links (
            company_id,
            supplier_id,
            issuer_rut,
            guide_receipt_id,
            invoice_receipt_id,
            cxp_invoice_id,
            bsale_third_party_document_id,
            invoice_folio,
            invoice_document_type,
            invoice_dte_code,
            invoice_date,
            link_source,
            idempotency_key,
            request_fingerprint,
            notes,
            created_by
        ) VALUES (
            p_company_id,
            v_guide_po.supplier_id,
            v_supplier_rut,
            v_guide_id,
            v_invoice_receipt_id,
            v_cxp_invoice_id,
            v_bsale_doc_id,
            v_invoice_folio,
            'FA',
            v_dte_code,
            coalesce(v_bsale_doc.emission_date, v_fa_receipt.document_date, v_cxp_invoice.issue_date),
            v_link_source,
            p_idempotency_key,
            v_item_fingerprint,
            v_notes,
            v_actor
        )
        RETURNING id INTO v_link_id;

        v_created_count := v_created_count + 1;
        v_links_out := v_links_out || jsonb_build_array(
            jsonb_build_object(
                'id', v_link_id,
                'guide_receipt_id', v_guide_id,
                'invoice_receipt_id', v_invoice_receipt_id,
                'cxp_invoice_id', v_cxp_invoice_id,
                'bsale_third_party_document_id', v_bsale_doc_id,
                'invoice_folio', v_invoice_folio,
                'invoice_dte_code', v_dte_code,
                'idempotent', false
            )
        );
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'idempotent', v_created_count = 0 AND v_existing_count > 0,
        'created_count', v_created_count,
        'existing_count', v_existing_count,
        'links', v_links_out
    );
END;
$$;

CREATE OR REPLACE FUNCTION logistica.unlink_receipt_document(
    p_company_id uuid,
    p_link_id uuid,
    p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_reason text := nullif(btrim(p_reason), '');
    v_existing logistica.receipt_document_links%ROWTYPE;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Usuario no autenticado.' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        core.has_company_access(v_actor, p_company_id)
        AND portal.has_permission('system.admin')
    ) THEN
        RAISE EXCEPTION 'Acceso denegado: la desvinculación documental requiere permiso administrativo.' USING ERRCODE = '42501';
    END IF;

    IF p_link_id IS NULL THEN
        RAISE EXCEPTION 'Identificador de vinculación inválido.' USING ERRCODE = '22023';
    END IF;

    IF v_reason IS NULL OR char_length(v_reason) < 3 THEN
        RAISE EXCEPTION 'Debe ingresar un motivo obligatorio (mínimo 3 caracteres) para desvincular.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing
    FROM logistica.receipt_document_links
    WHERE id = p_link_id
      AND company_id = p_company_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Vinculación documental no encontrada para esta empresa.' USING ERRCODE = '23503';
    END IF;

    IF v_existing.is_active = false THEN
        RETURN jsonb_build_object(
            'success', true,
            'idempotent', true,
            'link_id', v_existing.id,
            'guide_receipt_id', v_existing.guide_receipt_id,
            'invoice_folio', v_existing.invoice_folio
        );
    END IF;

    UPDATE logistica.receipt_document_links
    SET is_active = false,
        unlinked_at = now(),
        unlinked_by = v_actor,
        unlink_reason = left(v_reason, 500)
    WHERE id = v_existing.id;

    RETURN jsonb_build_object(
        'success', true,
        'idempotent', false,
        'link_id', v_existing.id,
        'guide_receipt_id', v_existing.guide_receipt_id,
        'invoice_folio', v_existing.invoice_folio
    );
END;
$$;

CREATE OR REPLACE FUNCTION logistica.create_purchase_receipt_with_links_db(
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
    p_attachment jsonb DEFAULT NULL,
    p_document_links jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica, adquisiciones, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_receipt_result jsonb;
    v_receipt_id uuid;
    v_links_payload jsonb := '[]'::jsonb;
    v_link_item jsonb;
    v_link_result jsonb;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Usuario no autenticado.' USING ERRCODE = '42501';
    END IF;

    IF p_user_id IS NOT NULL AND p_user_id <> v_actor THEN
        RAISE EXCEPTION 'No está permitido suplantar al usuario de recepción.' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        core.has_company_access(v_actor, p_company_id)
        AND (
            portal.has_permission('system.admin')
            OR core.has_permission_for_company(v_actor, p_company_id, 'logistica.receptions.create')
        )
    ) THEN
        RAISE EXCEPTION 'Acceso denegado para registrar recepciones con vinculación.' USING ERRCODE = '42501';
    END IF;

    v_receipt_result := logistica.create_purchase_receipt_db(
        p_company_id,
        p_purchase_order_id,
        p_receiving_type,
        p_warehouse_id,
        p_notes,
        p_document_type,
        p_document_number,
        p_document_date,
        p_items,
        v_actor,
        p_idempotency_key,
        p_attachment
    );

    IF coalesce((v_receipt_result->>'success')::boolean, false) IS NOT TRUE THEN
        RETURN v_receipt_result;
    END IF;

    v_receipt_id := nullif(btrim(v_receipt_result->>'receipt_id'), '')::uuid;

    IF p_document_links IS NOT NULL AND jsonb_typeof(p_document_links) = 'array' AND jsonb_array_length(p_document_links) > 0 THEN
        IF p_document_type = 'GD' THEN
            IF jsonb_array_length(p_document_links) <> 1 THEN
                RAISE EXCEPTION 'Una guía de despacho solo puede asociarse a una factura.' USING ERRCODE = '22023';
            END IF;
            v_link_item := p_document_links->0;
            v_links_payload := jsonb_build_array(
                jsonb_build_object(
                    'guide_receipt_id', v_receipt_id,
                    'invoice_receipt_id', v_link_item->>'invoice_receipt_id',
                    'cxp_invoice_id', v_link_item->>'cxp_invoice_id',
                    'bsale_third_party_document_id', v_link_item->>'bsale_third_party_document_id',
                    'invoice_folio', v_link_item->>'invoice_folio',
                    'invoice_dte_code', v_link_item->>'invoice_dte_code',
                    'link_source', 'DURING_GD_RECEIPT',
                    'notes', v_link_item->>'notes'
                )
            );
        ELSIF p_document_type = 'FA' THEN
            FOR v_link_item IN SELECT value FROM jsonb_array_elements(p_document_links) LOOP
                v_links_payload := v_links_payload || jsonb_build_array(
                    jsonb_build_object(
                        'guide_receipt_id', v_link_item->>'guide_receipt_id',
                        'invoice_receipt_id', v_receipt_id,
                        'cxp_invoice_id', v_link_item->>'cxp_invoice_id',
                        'bsale_third_party_document_id', v_link_item->>'bsale_third_party_document_id',
                        'invoice_folio', p_document_number,
                        'invoice_dte_code', v_link_item->>'invoice_dte_code',
                        'link_source', 'DURING_FA_RECEIPT',
                        'notes', v_link_item->>'notes'
                    )
                );
            END LOOP;
        ELSE
            RAISE EXCEPTION 'Solo se admiten vinculaciones documentales en recepciones GD o FA.' USING ERRCODE = '23514';
        END IF;

        v_link_result := logistica.link_receipt_documents(
            p_company_id,
            v_links_payload,
            p_idempotency_key
        );

        RETURN v_receipt_result || jsonb_build_object('document_links', v_link_result);
    END IF;

    RETURN v_receipt_result;
END;
$$;

REVOKE ALL ON FUNCTION
    logistica.normalize_document_folio(text),
    logistica.normalize_rut(text),
    logistica.prepare_receipt_document_link(),
    logistica.audit_receipt_document_link(),
    logistica.search_linkable_invoice_candidates(uuid, uuid, uuid, text),
    logistica.search_linkable_guide_candidates(uuid, uuid, uuid, text),
    logistica.link_receipt_documents(uuid, jsonb, uuid),
    logistica.unlink_receipt_document(uuid, uuid, text),
    logistica.create_purchase_receipt_with_links_db(uuid, uuid, text, uuid, text, text, text, date, jsonb, uuid, uuid, jsonb, jsonb)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
    logistica.normalize_document_folio(text),
    logistica.normalize_rut(text),
    logistica.search_linkable_invoice_candidates(uuid, uuid, uuid, text),
    logistica.search_linkable_guide_candidates(uuid, uuid, uuid, text),
    logistica.link_receipt_documents(uuid, jsonb, uuid),
    logistica.unlink_receipt_document(uuid, uuid, text),
    logistica.create_purchase_receipt_with_links_db(uuid, uuid, text, uuid, text, text, text, date, jsonb, uuid, uuid, jsonb, jsonb)
TO authenticated, service_role;
