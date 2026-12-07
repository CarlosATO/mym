-- CxP-09: Pagos agrupados, cuentas de origen, medios de pago, comprobante único
-- y asignación de pagos a programaciones CxP-08, más corrección focalizada de
-- resolve_schedulable_obligation (coincidencia exacta DTE 33/34 y unicidad).

-- 1. Corrección focalizada de resolve_schedulable_obligation (CxP-08)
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
LANGUAGE plpgsql
SECURITY DEFINER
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
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(uuid, uuid, bigint)
    FROM PUBLIC, anon, authenticated, service_role;

-- 2. Catálogo de cuentas de origen para Cuentas por Pagar (sin números ni credenciales)
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.payment_origin_accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    code text NOT NULL,
    name text NOT NULL,
    account_kind text NOT NULL CHECK (account_kind IN ('BANK', 'CASH', 'OTHER')),
    financial_bank_account_id uuid NULL,
    is_active boolean NOT NULL DEFAULT true,
    sort_order integer NOT NULL DEFAULT 100,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT payment_origin_accounts_company_code_uidx UNIQUE (company_id, code),
    CONSTRAINT payment_origin_accounts_company_id_uidx UNIQUE (id, company_id)
);

ALTER TABLE cuentas_por_pagar.payment_origin_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.payment_origin_accounts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.payment_origin_accounts TO authenticated;

DROP POLICY IF EXISTS payment_origin_accounts_read ON cuentas_por_pagar.payment_origin_accounts;
CREATE POLICY payment_origin_accounts_read
    ON cuentas_por_pagar.payment_origin_accounts
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access(company_id));

-- Sembrar desde comercial.financial_bank_accounts (activas de Caylo) + Caja
INSERT INTO cuentas_por_pagar.payment_origin_accounts (
    company_id, code, name, account_kind, financial_bank_account_id, is_active, sort_order
)
SELECT
    fba.company_id,
    'BANK_' || upper(replace(fba.id::text, '-', '')),
    fba.bank_name,
    'BANK',
    fba.id,
    fba.is_active,
    row_number() OVER (ORDER BY fba.created_at) * 10
FROM comercial.financial_bank_accounts fba
WHERE fba.company_id = 'd1000000-0000-0000-0000-000000000001'::uuid
  AND fba.is_active = true
ON CONFLICT ON CONSTRAINT payment_origin_accounts_company_code_uidx DO NOTHING;

INSERT INTO cuentas_por_pagar.payment_origin_accounts (
    company_id, code, name, account_kind, financial_bank_account_id, is_active, sort_order
) VALUES (
    'd1000000-0000-0000-0000-000000000001'::uuid,
    'CAJA',
    'Caja',
    'CASH',
    NULL,
    true,
    90
)
ON CONFLICT ON CONSTRAINT payment_origin_accounts_company_code_uidx DO NOTHING;

CREATE OR REPLACE FUNCTION public.cxp_payment_origin_accounts()
RETURNS TABLE (
    id uuid,
    company_id uuid,
    code text,
    name text,
    account_kind text,
    is_active boolean,
    sort_order integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF auth.uid() IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a cuentas de origen de Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        a.id,
        a.company_id,
        a.code,
        a.name,
        a.account_kind,
        a.is_active,
        a.sort_order
    FROM cuentas_por_pagar.payment_origin_accounts a
    WHERE a.company_id = v_caylo_company_id
      AND a.is_active = true
    ORDER BY a.sort_order ASC, a.name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_payment_origin_accounts() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_payment_origin_accounts() TO authenticated;

-- 3. Cabecera de operación de pago (individual o agrupado)
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.payment_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL CHECK (company_id = 'd1000000-0000-0000-0000-000000000001'::uuid),
    supplier_id uuid NOT NULL REFERENCES adquisiciones.suppliers(id) ON DELETE RESTRICT,
    payment_date date NOT NULL,
    origin_account_id uuid NOT NULL,
    payment_method text NOT NULL CHECK (payment_method IN ('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER')),
    bank_reference text NULL CHECK (bank_reference IS NULL OR (length(btrim(bank_reference)) > 0 AND length(bank_reference) <= 200)),
    notes text NULL CHECK (notes IS NULL OR (length(btrim(notes)) > 0 AND length(notes) <= 500)),
    total_amount numeric(18,2) NOT NULL CHECK (total_amount > 0 AND total_amount = round(total_amount, 2)),
    voucher_storage_bucket text NULL,
    voucher_storage_path text NULL,
    voucher_file_name text NULL,
    voucher_mime_type text NULL,
    operation_id uuid NOT NULL,
    payload_hash text NOT NULL,
    created_by uuid NOT NULL REFERENCES portal.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT payment_batches_company_op_uidx UNIQUE (company_id, operation_id),
    CONSTRAINT payment_batches_id_company_uidx UNIQUE (id, company_id),
    CONSTRAINT payment_batches_origin_account_fkey
        FOREIGN KEY (origin_account_id, company_id)
        REFERENCES cuentas_por_pagar.payment_origin_accounts(id, company_id)
        ON DELETE RESTRICT
);

ALTER TABLE cuentas_por_pagar.payment_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.payment_batches FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.payment_batches TO authenticated;

DROP POLICY IF EXISTS payment_batches_read ON cuentas_por_pagar.payment_batches;
CREATE POLICY payment_batches_read
    ON cuentas_por_pagar.payment_batches
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access(company_id));

-- 4. Extensión de invoice_payments con metadatos de cuenta, medio, lote y comprobante
ALTER TABLE cuentas_por_pagar.invoice_payments
    ADD COLUMN IF NOT EXISTS payment_batch_id uuid NULL,
    ADD COLUMN IF NOT EXISTS origin_account_id uuid NULL,
    ADD COLUMN IF NOT EXISTS payment_method text NULL,
    ADD COLUMN IF NOT EXISTS bank_reference text NULL,
    ADD COLUMN IF NOT EXISTS voucher_storage_bucket text NULL,
    ADD COLUMN IF NOT EXISTS voucher_storage_path text NULL,
    ADD COLUMN IF NOT EXISTS voucher_file_name text NULL,
    ADD COLUMN IF NOT EXISTS voucher_mime_type text NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'cuentas_por_pagar'
          AND c.relname = 'invoice_payments'
          AND con.conname = 'invoice_payments_payment_method_chk'
    ) THEN
        ALTER TABLE cuentas_por_pagar.invoice_payments
            ADD CONSTRAINT invoice_payments_payment_method_chk
                CHECK (payment_method IS NULL OR payment_method IN ('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'cuentas_por_pagar'
          AND c.relname = 'invoice_payments'
          AND con.conname = 'invoice_payments_batch_company_fkey'
    ) THEN
        ALTER TABLE cuentas_por_pagar.invoice_payments
            ADD CONSTRAINT invoice_payments_batch_company_fkey
                FOREIGN KEY (payment_batch_id, company_id)
                REFERENCES cuentas_por_pagar.payment_batches(id, company_id)
                ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'cuentas_por_pagar'
          AND c.relname = 'invoice_payments'
          AND con.conname = 'invoice_payments_origin_account_company_fkey'
    ) THEN
        ALTER TABLE cuentas_por_pagar.invoice_payments
            ADD CONSTRAINT invoice_payments_origin_account_company_fkey
                FOREIGN KEY (origin_account_id, company_id)
                REFERENCES cuentas_por_pagar.payment_origin_accounts(id, company_id)
                ON DELETE RESTRICT;
    END IF;
END;
$$;

-- 5. Asignación explícita de pagos a programaciones CxP-08
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.invoice_payment_schedule_allocations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL CHECK (company_id = 'd1000000-0000-0000-0000-000000000001'::uuid),
    payment_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    schedule_id uuid NOT NULL REFERENCES cuentas_por_pagar.invoice_payment_schedules(id) ON DELETE RESTRICT,
    allocated_amount numeric(18,2) NOT NULL CHECK (allocated_amount > 0 AND allocated_amount = round(allocated_amount, 2)),
    reversed_at timestamptz NULL,
    reversed_by uuid NULL,
    reversal_id uuid NULL REFERENCES cuentas_por_pagar.invoice_payment_reversals(id) ON DELETE RESTRICT,
    created_by uuid NOT NULL REFERENCES portal.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT invoice_payment_schedule_allocations_payment_sched_uidx UNIQUE (company_id, payment_id, schedule_id),
    CONSTRAINT invoice_payment_schedule_allocations_payment_fkey
        FOREIGN KEY (payment_id, company_id, invoice_id)
        REFERENCES cuentas_por_pagar.invoice_payments(id, company_id, invoice_id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS invoice_payment_schedule_allocations_sched_active_idx
    ON cuentas_por_pagar.invoice_payment_schedule_allocations (company_id, schedule_id)
    WHERE reversed_at IS NULL;

ALTER TABLE cuentas_por_pagar.invoice_payment_schedule_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.invoice_payment_schedule_allocations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.invoice_payment_schedule_allocations TO authenticated;

DROP POLICY IF EXISTS invoice_payment_schedule_allocations_read ON cuentas_por_pagar.invoice_payment_schedule_allocations;
CREATE POLICY invoice_payment_schedule_allocations_read
    ON cuentas_por_pagar.invoice_payment_schedule_allocations
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access(company_id));

-- 6. Sincronización de programaciones ante pagos, asignaciones y reversas
CREATE OR REPLACE FUNCTION cuentas_por_pagar.sync_payment_schedules_for_invoice(
    p_company_id uuid,
    p_invoice_id uuid,
    p_actor uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_module_paid numeric(18,2) := 0;
    v_balance jsonb;
    v_is_fully_paid boolean := false;
    v_actor uuid := coalesce(p_actor, auth.uid());
BEGIN
    SELECT * INTO v_inv
    FROM cuentas_por_pagar.invoices
    WHERE id = p_invoice_id
      AND company_id = p_company_id;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
    INTO v_module_paid
    FROM cuentas_por_pagar.invoice_payments p
    LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
        ON r.company_id = p.company_id AND r.payment_id = p.id
    WHERE p.company_id = p_company_id
      AND p.invoice_id = v_inv.id;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
    v_is_fully_paid := coalesce((v_balance->>'is_fully_paid')::boolean, false);

    IF v_is_fully_paid THEN
        UPDATE cuentas_por_pagar.invoice_payment_schedules s
        SET
            status = 'FULFILLED',
            invoice_id = coalesce(s.invoice_id, v_inv.id),
            fulfilled_by = coalesce(v_actor, s.updated_by),
            fulfilled_at = coalesce(s.fulfilled_at, now()),
            updated_by = coalesce(v_actor, s.updated_by),
            updated_at = now()
        WHERE s.company_id = p_company_id
          AND s.status = 'ACTIVE'
          AND (
              s.invoice_id = v_inv.id
              OR (v_inv.source_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_inv.source_bsale_document_id)
          );
    ELSE
        -- Si una cuota tiene cobertura 100% vigente por asignaciones no reversadas, permanece FULFILLED;
        -- en caso contrario vuelve a ACTIVE preservando el monto pendiente.
        UPDATE cuentas_por_pagar.invoice_payment_schedules s
        SET
            status = 'ACTIVE',
            fulfilled_by = NULL,
            fulfilled_at = NULL,
            updated_by = coalesce(v_actor, s.updated_by),
            updated_at = now()
        WHERE s.company_id = p_company_id
          AND s.status = 'FULFILLED'
          AND (
              s.invoice_id = v_inv.id
              OR (v_inv.source_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_inv.source_bsale_document_id)
          )
          AND (
              SELECT coalesce(sum(a.allocated_amount), 0)
              FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
              WHERE a.company_id = s.company_id
                AND a.schedule_id = s.id
                AND a.reversed_at IS NULL
          ) < s.scheduled_amount;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.sync_payment_schedules_for_invoice(uuid, uuid, uuid)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
BEGIN
    IF pg_catalog.current_setting('cxp.skip_schedule_sync', true) = '1' THEN
        RETURN NEW;
    END IF;
    PERFORM cuentas_por_pagar.sync_payment_schedules_for_invoice(NEW.company_id, NEW.invoice_id, NEW.created_by);
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.trg_sync_schedules_on_payment()
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_reversal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
BEGIN
    UPDATE cuentas_por_pagar.invoice_payment_schedule_allocations a
    SET
        reversed_at = now(),
        reversed_by = NEW.created_by,
        reversal_id = NEW.id
    WHERE a.company_id = NEW.company_id
      AND a.payment_id = NEW.payment_id
      AND a.reversed_at IS NULL;

    PERFORM cuentas_por_pagar.sync_payment_schedules_for_invoice(NEW.company_id, NEW.invoice_id, NEW.created_by);
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.trg_sync_schedules_on_reversal()
    FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS invoice_payment_reversals_sync_schedules ON cuentas_por_pagar.invoice_payment_reversals;
CREATE TRIGGER invoice_payment_reversals_sync_schedules
    AFTER INSERT ON cuentas_por_pagar.invoice_payment_reversals
    FOR EACH ROW
    EXECUTE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_reversal();

-- 7. Ampliar cxp_payment_schedules() para exponer paid_amount de cada cuota
DROP FUNCTION IF EXISTS public.cxp_payment_schedules();

CREATE OR REPLACE FUNCTION public.cxp_payment_schedules()
RETURNS TABLE (
    id uuid,
    company_id uuid,
    invoice_id uuid,
    bsale_document_id bigint,
    scheduled_payment_date date,
    scheduled_amount numeric(18,2),
    paid_amount numeric(18,2),
    status text,
    created_by uuid,
    created_at timestamptz,
    updated_by uuid,
    updated_at timestamptz,
    cancelled_by uuid,
    cancelled_at timestamptz,
    cancellation_reason text,
    fulfilled_by uuid,
    fulfilled_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF auth.uid() IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a programación de pagos de Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        s.id,
        s.company_id,
        s.invoice_id,
        s.bsale_document_id,
        s.scheduled_payment_date,
        s.scheduled_amount,
        coalesce((
            SELECT sum(a.allocated_amount)::numeric(18,2)
            FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
            WHERE a.company_id = s.company_id
              AND a.schedule_id = s.id
              AND a.reversed_at IS NULL
        ), 0::numeric(18,2)) AS paid_amount,
        s.status,
        s.created_by,
        s.created_at,
        s.updated_by,
        s.updated_at,
        s.cancelled_by,
        s.cancelled_at,
        s.cancellation_reason,
        s.fulfilled_by,
        s.fulfilled_at
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.company_id = v_caylo_company_id
    ORDER BY s.scheduled_payment_date ASC, s.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_payment_schedules() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_payment_schedules() TO authenticated;

-- 7b. Actualizar RPCs de programación CxP-08 para descontar asignaciones vigentes y proteger cuotas parcialmente pagadas
CREATE OR REPLACE FUNCTION public.cxp_save_obligation_payment_schedules(
    p_invoice_id uuid DEFAULT NULL,
    p_bsale_document_id bigint DEFAULT NULL,
    p_items jsonb DEFAULT '[]'::jsonb,
    p_operation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_op cuentas_por_pagar.payment_schedule_operations%ROWTYPE;
    v_payload_hash text;
    v_resolved record;
    v_item jsonb;
    v_item_id uuid;
    v_item_date date;
    v_item_amount numeric(18,2);
    v_total_pending_requested numeric(18,2) := 0;
    v_keep_ids uuid[] := ARRAY[]::uuid[];
    v_existing_row cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
    v_paid_on_sched numeric(18,2);
    v_rem_row record;
    v_result_rows jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
        RAISE EXCEPTION 'El detalle de programaciones debe ser una lista válida.' USING ERRCODE = '22023';
    END IF;

    v_payload_hash := md5(coalesce(p_invoice_id::text, '') || '|' || coalesce(p_bsale_document_id::text, '') || '|' || p_items::text);

    IF p_operation_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:op:' || p_operation_id::text, 0));
        SELECT * INTO v_op
        FROM cuentas_por_pagar.payment_schedule_operations
        WHERE company_id = v_caylo_company_id
          AND operation_id = p_operation_id;

        IF FOUND THEN
            IF v_op.operation_kind <> 'SAVE_OBLIGATION' OR v_op.payload_hash <> v_payload_hash THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros.' USING ERRCODE = 'P0001';
            END IF;
            RETURN v_op.result_payload || jsonb_build_object('idempotent_replay', true);
        END IF;
    END IF;

    SELECT * INTO v_resolved
    FROM cuentas_por_pagar.resolve_schedulable_obligation(v_caylo_company_id, p_invoice_id, p_bsale_document_id);

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'Cada programación debe ser un objeto válido.' USING ERRCODE = '22023';
        END IF;

        v_item_id := nullif(btrim(coalesce(v_item->>'id', '')), '')::uuid;
        v_item_date := (v_item->>'scheduled_payment_date')::date;
        IF v_item_date IS NULL OR NOT isfinite(v_item_date) THEN
            RAISE EXCEPTION 'Cada programación debe indicar una fecha válida.' USING ERRCODE = '22023';
        END IF;

        IF (v_item->>'scheduled_amount') IS NULL OR (v_item->>'scheduled_amount')::numeric <= 0 THEN
            RAISE EXCEPTION 'El monto programado debe ser mayor a 0.' USING ERRCODE = '22023';
        END IF;

        IF (v_item->>'scheduled_amount')::numeric <> round((v_item->>'scheduled_amount')::numeric, 2) THEN
            RAISE EXCEPTION 'El monto programado no puede tener más de 2 decimales.' USING ERRCODE = '22023';
        END IF;

        v_item_amount := round((v_item->>'scheduled_amount')::numeric, 2);
        v_paid_on_sched := 0;

        IF v_item_id IS NOT NULL THEN
            v_keep_ids := array_append(v_keep_ids, v_item_id);
            SELECT coalesce(sum(a.allocated_amount), 0)::numeric(18,2)
            INTO v_paid_on_sched
            FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
            WHERE a.company_id = v_caylo_company_id
              AND a.schedule_id = v_item_id
              AND a.reversed_at IS NULL;

            IF v_item_amount < v_paid_on_sched THEN
                RAISE EXCEPTION 'No puede reducir la programación ($%) por debajo del monto ya pagado ($%).',
                    v_item_amount, v_paid_on_sched
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;

        v_total_pending_requested := v_total_pending_requested + GREATEST(v_item_amount - v_paid_on_sched, 0);
    END LOOP;

    IF v_total_pending_requested > v_resolved.pending_balance THEN
        RAISE EXCEPTION 'La suma programada pendiente ($%) excede el saldo pendiente ($%) para %.',
            v_total_pending_requested, v_resolved.pending_balance, v_resolved.display_label
            USING ERRCODE = 'P0001';
    END IF;

    -- Impedir cancelar/eliminar cuotas activas que ya tengan pagos asignados vigentes.
    FOR v_rem_row IN
        SELECT s.id, coalesce(sum(a.allocated_amount), 0)::numeric(18,2) AS paid_amt
        FROM cuentas_por_pagar.invoice_payment_schedules s
        JOIN cuentas_por_pagar.invoice_payment_schedule_allocations a
          ON a.company_id = s.company_id AND a.schedule_id = s.id AND a.reversed_at IS NULL
        WHERE s.company_id = v_caylo_company_id
          AND s.status = 'ACTIVE'
          AND (
              (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
              OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
          )
          AND NOT (s.id = ANY(v_keep_ids))
        GROUP BY s.id
        HAVING coalesce(sum(a.allocated_amount), 0) > 0
    LOOP
        RAISE EXCEPTION 'No puede eliminar una programación con pagos asignados vigentes ($%); conserve la cuota o reverse el pago primero.',
            v_rem_row.paid_amt
            USING ERRCODE = 'P0001';
    END LOOP;

    UPDATE cuentas_por_pagar.invoice_payment_schedules s
    SET
        status = 'CANCELLED',
        cancelled_by = v_actor,
        cancelled_at = now(),
        updated_by = v_actor,
        updated_at = now()
    WHERE s.company_id = v_caylo_company_id
      AND s.status = 'ACTIVE'
      AND (
          (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
          OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
      )
      AND NOT (s.id = ANY(v_keep_ids));

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_item_id := nullif(btrim(coalesce(v_item->>'id', '')), '')::uuid;
        v_item_date := (v_item->>'scheduled_payment_date')::date;
        v_item_amount := round((v_item->>'scheduled_amount')::numeric, 2);

        IF v_item_id IS NOT NULL THEN
            SELECT * INTO v_existing_row
            FROM cuentas_por_pagar.invoice_payment_schedules s
            WHERE s.id = v_item_id
              AND s.company_id = v_caylo_company_id
              AND s.status = 'ACTIVE'
              AND (
                  (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
                  OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
              );

            IF NOT FOUND THEN
                RAISE EXCEPTION 'La programación a modificar no existe o ya no está activa.' USING ERRCODE = 'P0002';
            END IF;

            SELECT coalesce(sum(a.allocated_amount), 0)::numeric(18,2)
            INTO v_paid_on_sched
            FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
            WHERE a.company_id = v_caylo_company_id
              AND a.schedule_id = v_existing_row.id
              AND a.reversed_at IS NULL;

            UPDATE cuentas_por_pagar.invoice_payment_schedules s
            SET
                invoice_id = coalesce(s.invoice_id, v_resolved.resolved_invoice_id),
                bsale_document_id = coalesce(s.bsale_document_id, v_resolved.resolved_bsale_document_id),
                scheduled_payment_date = v_item_date,
                scheduled_amount = v_item_amount,
                status = CASE WHEN v_paid_on_sched > 0 AND v_item_amount = v_paid_on_sched THEN 'FULFILLED' ELSE 'ACTIVE' END,
                fulfilled_by = CASE WHEN v_paid_on_sched > 0 AND v_item_amount = v_paid_on_sched THEN v_actor ELSE NULL END,
                fulfilled_at = CASE WHEN v_paid_on_sched > 0 AND v_item_amount = v_paid_on_sched THEN now() ELSE NULL END,
                updated_by = v_actor,
                updated_at = now()
            WHERE s.id = v_existing_row.id;
        ELSE
            INSERT INTO cuentas_por_pagar.invoice_payment_schedules (
                company_id,
                invoice_id,
                bsale_document_id,
                scheduled_payment_date,
                scheduled_amount,
                status,
                created_by,
                updated_by
            ) VALUES (
                v_caylo_company_id,
                v_resolved.resolved_invoice_id,
                v_resolved.resolved_bsale_document_id,
                v_item_date,
                v_item_amount,
                'ACTIVE',
                v_actor,
                v_actor
            );
        END IF;
    END LOOP;

    SELECT coalesce(
        jsonb_agg(
            jsonb_build_object(
                'id', s.id,
                'company_id', s.company_id,
                'invoice_id', s.invoice_id,
                'bsale_document_id', s.bsale_document_id,
                'scheduled_payment_date', s.scheduled_payment_date,
                'scheduled_amount', s.scheduled_amount,
                'paid_amount', coalesce((
                    SELECT sum(a.allocated_amount)::numeric(18,2)
                    FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
                    WHERE a.company_id = s.company_id AND a.schedule_id = s.id AND a.reversed_at IS NULL
                ), 0::numeric(18,2)),
                'status', s.status,
                'created_at', s.created_at,
                'updated_at', s.updated_at,
                'cancelled_at', s.cancelled_at,
                'cancellation_reason', s.cancellation_reason,
                'fulfilled_at', s.fulfilled_at
            )
            ORDER BY s.scheduled_payment_date ASC, s.created_at ASC
        ),
        '[]'::jsonb
    )
    INTO v_result_rows
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.company_id = v_caylo_company_id
      AND (
          (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
          OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
      );

    IF p_operation_id IS NOT NULL THEN
        INSERT INTO cuentas_por_pagar.payment_schedule_operations (
            company_id, operation_id, operation_kind, payload_hash, result_payload, created_by
        ) VALUES (
            v_caylo_company_id,
            p_operation_id,
            'SAVE_OBLIGATION',
            v_payload_hash,
            jsonb_build_object('schedules', v_result_rows),
            v_actor
        );
    END IF;

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'schedules', v_result_rows
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_save_obligation_payment_schedules(uuid, bigint, jsonb, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_save_obligation_payment_schedules(uuid, bigint, jsonb, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_bulk_schedule_payment_obligations(
    p_scheduled_payment_date date,
    p_items jsonb,
    p_operation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_op cuentas_por_pagar.payment_schedule_operations%ROWTYPE;
    v_payload_hash text;
    v_item jsonb;
    v_inv_id uuid;
    v_bsale_id bigint;
    v_amount numeric(18,2);
    v_resolved record;
    v_existing_pending_sum numeric(18,2);
    v_inserted cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
    v_inserted_rows jsonb := '[]'::jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    IF p_scheduled_payment_date IS NULL OR NOT isfinite(p_scheduled_payment_date) THEN
        RAISE EXCEPTION 'Debe indicar una fecha de pago programada válida.' USING ERRCODE = '22023';
    END IF;

    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Debe seleccionar al menos una obligación para programar.' USING ERRCODE = '22023';
    END IF;

    v_payload_hash := md5(p_scheduled_payment_date::text || '|' || p_items::text);

    IF p_operation_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:op:' || p_operation_id::text, 0));
        SELECT * INTO v_op
        FROM cuentas_por_pagar.payment_schedule_operations
        WHERE company_id = v_caylo_company_id
          AND operation_id = p_operation_id;

        IF FOUND THEN
            IF v_op.operation_kind <> 'BULK_SCHEDULE' OR v_op.payload_hash <> v_payload_hash THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros.' USING ERRCODE = 'P0001';
            END IF;
            RETURN v_op.result_payload || jsonb_build_object('idempotent_replay', true);
        END IF;
    END IF;

    FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(p_items) AS elem
        ORDER BY coalesce(elem->>'invoice_id', ''), coalesce(elem->>'bsale_document_id', '')
    LOOP
        v_inv_id := nullif(btrim(coalesce(v_item->>'invoice_id', '')), '')::uuid;
        v_bsale_id := nullif(btrim(coalesce(v_item->>'bsale_document_id', '')), '')::bigint;

        IF (v_item->>'scheduled_amount') IS NULL OR (v_item->>'scheduled_amount')::numeric <= 0 THEN
            RAISE EXCEPTION 'Todos los montos programados deben ser mayores a 0.' USING ERRCODE = '22023';
        END IF;

        IF (v_item->>'scheduled_amount')::numeric <> round((v_item->>'scheduled_amount')::numeric, 2) THEN
            RAISE EXCEPTION 'Los montos programados no pueden tener más de 2 decimales.' USING ERRCODE = '22023';
        END IF;

        v_amount := round((v_item->>'scheduled_amount')::numeric, 2);

        SELECT * INTO v_resolved
        FROM cuentas_por_pagar.resolve_schedulable_obligation(v_caylo_company_id, v_inv_id, v_bsale_id);

        SELECT coalesce(sum(GREATEST(s.scheduled_amount - coalesce((
            SELECT sum(a.allocated_amount)
            FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
            WHERE a.company_id = s.company_id AND a.schedule_id = s.id AND a.reversed_at IS NULL
        ), 0), 0)), 0)::numeric(18,2)
        INTO v_existing_pending_sum
        FROM cuentas_por_pagar.invoice_payment_schedules s
        WHERE s.company_id = v_caylo_company_id
          AND s.status = 'ACTIVE'
          AND (
              (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
              OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
          );

        IF v_existing_pending_sum + v_amount > v_resolved.pending_balance THEN
            RAISE EXCEPTION 'El monto a programar ($%) sumado al compromiso pendiente ($%) excede el saldo pendiente ($%) para %.',
                v_amount, v_existing_pending_sum, v_resolved.pending_balance, v_resolved.display_label
                USING ERRCODE = 'P0001';
        END IF;

        INSERT INTO cuentas_por_pagar.invoice_payment_schedules (
            company_id,
            invoice_id,
            bsale_document_id,
            scheduled_payment_date,
            scheduled_amount,
            status,
            created_by,
            updated_by
        ) VALUES (
            v_caylo_company_id,
            v_resolved.resolved_invoice_id,
            v_resolved.resolved_bsale_document_id,
            p_scheduled_payment_date,
            v_amount,
            'ACTIVE',
            v_actor,
            v_actor
        )
        RETURNING * INTO v_inserted;

        v_inserted_rows := v_inserted_rows || jsonb_build_array(
            jsonb_build_object(
                'id', v_inserted.id,
                'company_id', v_inserted.company_id,
                'invoice_id', v_inserted.invoice_id,
                'bsale_document_id', v_inserted.bsale_document_id,
                'scheduled_payment_date', v_inserted.scheduled_payment_date,
                'scheduled_amount', v_inserted.scheduled_amount,
                'paid_amount', 0,
                'status', v_inserted.status,
                'created_at', v_inserted.created_at,
                'updated_at', v_inserted.updated_at
            )
        );
    END LOOP;

    IF p_operation_id IS NOT NULL THEN
        INSERT INTO cuentas_por_pagar.payment_schedule_operations (
            company_id, operation_id, operation_kind, payload_hash, result_payload, created_by
        ) VALUES (
            v_caylo_company_id,
            p_operation_id,
            'BULK_SCHEDULE',
            v_payload_hash,
            jsonb_build_object('schedules', v_inserted_rows),
            v_actor
        );
    END IF;

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'schedules', v_inserted_rows
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bulk_schedule_payment_obligations(date, jsonb, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bulk_schedule_payment_obligations(date, jsonb, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_cancel_payment_schedule_by_id(
    p_schedule_id uuid,
    p_reason text DEFAULT NULL
)
RETURNS TABLE (
    id uuid,
    invoice_id uuid,
    bsale_document_id bigint,
    status text,
    cancelled_at timestamptz,
    cancellation_reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_reason text := nullif(btrim(p_reason), '');
    v_paid_amt numeric(18,2) := 0;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para cancelar programaciones de pago en Caylo.' USING ERRCODE = '42501';
    END IF;

    IF p_schedule_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar una programación válida para cancelar.' USING ERRCODE = '22023';
    END IF;

    SELECT coalesce(sum(a.allocated_amount), 0)::numeric(18,2)
    INTO v_paid_amt
    FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
    WHERE a.company_id = v_caylo_company_id
      AND a.schedule_id = p_schedule_id
      AND a.reversed_at IS NULL;

    IF v_paid_amt > 0 THEN
        RAISE EXCEPTION 'No puede cancelar una programación con pagos asignados vigentes ($%).', v_paid_amt
            USING ERRCODE = 'P0001';
    END IF;

    RETURN QUERY
    UPDATE cuentas_por_pagar.invoice_payment_schedules s
    SET
        status = 'CANCELLED',
        cancelled_by = v_actor,
        cancelled_at = now(),
        cancellation_reason = coalesce(v_reason, s.cancellation_reason),
        updated_by = v_actor,
        updated_at = now()
    WHERE s.company_id = v_caylo_company_id
      AND s.id = p_schedule_id
      AND s.status = 'ACTIVE'
    RETURNING s.id, s.invoice_id, s.bsale_document_id, s.status, s.cancelled_at, s.cancellation_reason;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_cancel_payment_schedule_by_id(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_cancel_payment_schedule_by_id(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_upsert_payment_schedules(
    p_bsale_document_ids bigint[],
    p_scheduled_payment_date date
)
RETURNS TABLE (
    id uuid,
    company_id uuid,
    bsale_document_id bigint,
    scheduled_payment_date date,
    status text,
    created_at timestamptz,
    updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_doc_ids bigint[];
    v_bsale_id bigint;
    v_resolved record;
    v_active_count integer;
    v_active_pending_sum numeric(18,2);
    v_row cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;
    IF p_scheduled_payment_date IS NULL OR NOT isfinite(p_scheduled_payment_date) THEN
        RAISE EXCEPTION 'Debe indicar una fecha de pago programada válida.' USING ERRCODE = '22023';
    END IF;
    IF coalesce(cardinality(p_bsale_document_ids), 0) = 0
       OR EXISTS (SELECT 1 FROM unnest(p_bsale_document_ids) AS x WHERE x IS NULL OR x <= 0) THEN
        RAISE EXCEPTION 'Debe seleccionar al menos una factura válida para programar.' USING ERRCODE = '22023';
    END IF;

    SELECT array_agg(DISTINCT x ORDER BY x) INTO v_doc_ids FROM unnest(p_bsale_document_ids) AS x;

    FOREACH v_bsale_id IN ARRAY v_doc_ids LOOP
        SELECT * INTO v_resolved
        FROM cuentas_por_pagar.resolve_schedulable_obligation(v_caylo_company_id, NULL, v_bsale_id);

        SELECT count(*)::integer,
               coalesce(sum(GREATEST(s.scheduled_amount - coalesce((
                   SELECT sum(a.allocated_amount)
                   FROM cuentas_por_pagar.invoice_payment_schedule_allocations a
                   WHERE a.company_id = s.company_id AND a.schedule_id = s.id AND a.reversed_at IS NULL
               ), 0), 0)), 0)::numeric(18,2)
        INTO v_active_count, v_active_pending_sum
        FROM cuentas_por_pagar.invoice_payment_schedules s
        WHERE s.company_id = v_caylo_company_id
          AND s.status = 'ACTIVE'
          AND (
              (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
              OR s.bsale_document_id = v_bsale_id
          );

        IF v_active_count = 1 THEN
            IF v_active_pending_sum > v_resolved.pending_balance THEN
                RAISE EXCEPTION 'La programación activa ($%) excede el saldo pendiente ($%) para %.',
                    v_active_pending_sum, v_resolved.pending_balance, v_resolved.display_label
                    USING ERRCODE = 'P0001';
            END IF;

            UPDATE cuentas_por_pagar.invoice_payment_schedules s
            SET
                invoice_id = coalesce(s.invoice_id, v_resolved.resolved_invoice_id),
                bsale_document_id = coalesce(s.bsale_document_id, v_bsale_id),
                scheduled_payment_date = p_scheduled_payment_date,
                updated_by = v_actor,
                updated_at = now()
            WHERE s.company_id = v_caylo_company_id
              AND s.status = 'ACTIVE'
              AND (
                  (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
                  OR s.bsale_document_id = v_bsale_id
              )
            RETURNING * INTO v_row;
        ELSIF v_active_count = 0 THEN
            INSERT INTO cuentas_por_pagar.invoice_payment_schedules (
                company_id, invoice_id, bsale_document_id, scheduled_payment_date, scheduled_amount, status, created_by, updated_by
            ) VALUES (
                v_caylo_company_id, v_resolved.resolved_invoice_id, v_bsale_id, p_scheduled_payment_date, v_resolved.pending_balance, 'ACTIVE', v_actor, v_actor
            )
            RETURNING * INTO v_row;
        ELSE
            RAISE EXCEPTION 'La obligación ya tiene múltiples programaciones activas; edítelas desde el detalle de programación.' USING ERRCODE = 'P0001';
        END IF;

        id := v_row.id;
        company_id := v_row.company_id;
        bsale_document_id := v_row.bsale_document_id;
        scheduled_payment_date := v_row.scheduled_payment_date;
        status := v_row.status;
        created_at := v_row.created_at;
        updated_at := v_row.updated_at;
        RETURN NEXT;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_upsert_payment_schedules(bigint[], date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_upsert_payment_schedules(bigint[], date) TO authenticated;

-- 8. RPC atómica para registrar pago individual o agrupado con cuenta, medio, comprobante y cuotas
CREATE OR REPLACE FUNCTION public.cxp_register_grouped_payment(
    p_supplier_id uuid,
    p_payment_date date,
    p_origin_account_id uuid,
    p_payment_method text,
    p_distributions jsonb,
    p_operation_id uuid,
    p_bank_reference text DEFAULT NULL,
    p_notes text DEFAULT NULL,
    p_voucher_storage_path text DEFAULT NULL,
    p_voucher_file_name text DEFAULT NULL,
    p_voucher_mime_type text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, adquisiciones
AS $$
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
$$;

REVOKE ALL ON FUNCTION public.cxp_register_grouped_payment(uuid, date, uuid, text, jsonb, uuid, text, text, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_register_grouped_payment(uuid, date, uuid, text, jsonb, uuid, text, text, text, text, text) TO authenticated;
