-- Paso 1 Banco / Conciliación CxP: Control de Efectivo sobre facturas y boletas Bsale.
-- La migración se aplica manualmente vía `npx supabase db query --linked` (BEGIN/COMMIT);
-- no se registra en supabase_migrations.schema_migrations.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Tabla de marcas Efectivo Sí / No por documento Bsale
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_cash_document_flags (
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    bsale_document_id bigint NOT NULL,
    is_cash boolean NOT NULL DEFAULT false,
    deposit_status text NOT NULL DEFAULT 'PENDING'
        CHECK (deposit_status IN ('PENDING', 'DEPOSITED')),
    marked_by uuid REFERENCES portal.users(id),
    marked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (company_id, bsale_document_id)
);

CREATE INDEX IF NOT EXISTS idx_bank_cash_document_flags_pending
    ON cuentas_por_pagar.bank_cash_document_flags (company_id, is_cash, deposit_status);

ALTER TABLE cuentas_por_pagar.bank_cash_document_flags ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.bank_cash_document_flags FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_cash_document_flags TO authenticated;

DROP POLICY IF EXISTS bank_cash_document_flags_read ON cuentas_por_pagar.bank_cash_document_flags;
CREATE POLICY bank_cash_document_flags_read
    ON cuentas_por_pagar.bank_cash_document_flags
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. RPC lectura: facturas y boletas Bsale emitidas desde 2026-01-01
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_list_bsale_documents(
    p_search text DEFAULT NULL,
    p_only_cash boolean DEFAULT false,
    p_limit integer DEFAULT 50,
    p_offset integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_search text := NULLIF(btrim(COALESCE(p_search, '')), '');
    v_only_cash boolean := COALESCE(p_only_cash, false);
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
    v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
    v_result jsonb;
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a Control de Efectivo de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    WITH base_docs AS (
        SELECT
            d.bsale_id::bigint AS bsale_document_id,
            d.document_type_id,
            CASE
                WHEN d.document_type_id = 5 THEN 'Factura'
                WHEN d.document_type_id = 1 THEN 'Boleta'
                ELSE 'Documento'
            END AS document_type,
            d.number::text AS folio,
            d.number AS folio_number,
            d.emission_date,
            COALESCE(
                NULLIF(btrim(bc.business_name), ''),
                NULLIF(btrim(concat_ws(' ', bc.first_name, bc.last_name)), ''),
                'Cliente no informado'
            ) AS client_name,
            COALESCE(d.total_amount, 0)::numeric(18, 2) AS total_amount,
            COALESCE(f.is_cash, false) AS is_cash,
            CASE WHEN COALESCE(f.is_cash, false) THEN f.deposit_status ELSE NULL END AS deposit_status,
            f.marked_at
        FROM integraciones.bsale_documents d
        LEFT JOIN integraciones.bsale_clients bc
          ON bc.company_id = d.company_id
         AND bc.bsale_client_id = d.client_id
        LEFT JOIN cuentas_por_pagar.bank_cash_document_flags f
          ON f.company_id = d.company_id
         AND f.bsale_document_id = d.bsale_id::bigint
        WHERE d.company_id = v_company_id
          AND d.state = 0
          AND d.emission_date >= DATE '2026-01-01'
          AND d.document_type_id IN (1, 5)
    ),
    summary AS (
        SELECT
            count(*) FILTER (WHERE is_cash = true AND deposit_status = 'PENDING')::integer AS pending_cash_count,
            COALESCE(sum(total_amount) FILTER (WHERE is_cash = true AND deposit_status = 'PENDING'), 0)::numeric(18, 2) AS pending_cash_total
        FROM base_docs
    ),
    filtered AS (
        SELECT *
        FROM base_docs
        WHERE (
            NOT v_only_cash
            OR (is_cash = true AND deposit_status = 'PENDING')
        )
          AND (
            v_search IS NULL
            OR folio ILIKE '%' || v_search || '%'
            OR client_name ILIKE '%' || v_search || '%'
          )
    )
    SELECT jsonb_build_object(
        'total', (SELECT count(*) FROM filtered),
        'limit', v_limit,
        'offset', v_offset,
        'summary', jsonb_build_object(
            'pending_cash_count', (SELECT pending_cash_count FROM summary),
            'pending_cash_total', (SELECT pending_cash_total FROM summary)
        ),
        'documents', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'bsale_document_id', doc.bsale_document_id,
                'document_type_id', doc.document_type_id,
                'document_type', doc.document_type,
                'folio', doc.folio,
                'emission_date', doc.emission_date,
                'client_name', doc.client_name,
                'total_amount', doc.total_amount,
                'is_cash', doc.is_cash,
                'deposit_status', doc.deposit_status,
                'marked_at', doc.marked_at
            ) ORDER BY doc.emission_date DESC, doc.folio_number DESC, doc.bsale_document_id DESC)
            FROM (
                SELECT *
                FROM filtered
                ORDER BY emission_date DESC, folio_number DESC, bsale_document_id DESC
                LIMIT v_limit OFFSET v_offset
            ) doc
        ), '[]'::jsonb)
    )
    INTO v_result;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_list_bsale_documents(text, boolean, integer, integer)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_list_bsale_documents(text, boolean, integer, integer)
    TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. RPC mutación: marcar / desmarcar Efectivo Sí / No por documento
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_toggle_document_cash(
    p_bsale_document_id bigint,
    p_is_cash boolean
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_is_cash boolean := COALESCE(p_is_cash, false);
    v_document integraciones.bsale_documents%ROWTYPE;
    v_flag cuentas_por_pagar.bank_cash_document_flags%ROWTYPE;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a Control de Efectivo de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    IF p_bsale_document_id IS NULL THEN
        RAISE EXCEPTION 'El documento Bsale es obligatorio.' USING ERRCODE = 'P0001';
    END IF;

    SELECT d.*
    INTO v_document
    FROM integraciones.bsale_documents d
    WHERE d.company_id = v_company_id
      AND d.bsale_id = p_bsale_document_id
      AND d.state = 0
      AND d.emission_date >= DATE '2026-01-01'
      AND d.document_type_id IN (1, 5);

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Documento Bsale no encontrado o no corresponde a una factura/boleta emitida desde 2026-01-01.'
            USING ERRCODE = 'P0001';
    END IF;

    SELECT f.*
    INTO v_flag
    FROM cuentas_por_pagar.bank_cash_document_flags f
    WHERE f.company_id = v_company_id
      AND f.bsale_document_id = p_bsale_document_id
    FOR UPDATE;

    IF FOUND AND v_flag.deposit_status = 'DEPOSITED' AND v_is_cash = false THEN
        RAISE EXCEPTION 'El documento ya está en estado DEPOSITED y no puede desmarcarse como efectivo.'
            USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO cuentas_por_pagar.bank_cash_document_flags (
        company_id, bsale_document_id, is_cash, deposit_status,
        marked_by, marked_at, updated_at
    ) VALUES (
        v_company_id, p_bsale_document_id, v_is_cash, 'PENDING',
        v_actor, now(), now()
    )
    ON CONFLICT (company_id, bsale_document_id) DO UPDATE SET
        is_cash = EXCLUDED.is_cash,
        deposit_status = CASE
            WHEN cuentas_por_pagar.bank_cash_document_flags.deposit_status = 'DEPOSITED'
                THEN cuentas_por_pagar.bank_cash_document_flags.deposit_status
            ELSE 'PENDING'
        END,
        marked_by = v_actor,
        marked_at = now(),
        updated_at = now()
    RETURNING * INTO v_flag;

    RETURN jsonb_build_object(
        'bsale_document_id', v_flag.bsale_document_id,
        'is_cash', v_flag.is_cash,
        'deposit_status', v_flag.deposit_status,
        'marked_by', v_flag.marked_by,
        'marked_at', v_flag.marked_at,
        'updated_at', v_flag.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_toggle_document_cash(bigint, boolean)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_toggle_document_cash(bigint, boolean)
    TO authenticated, service_role;
