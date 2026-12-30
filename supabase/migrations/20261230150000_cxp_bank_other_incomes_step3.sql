-- Paso 3 Banco / Conciliación CxP: Otros ingresos directos a cuentas bancarias.
-- Aplicar manualmente vía `npx supabase db query --linked` (BEGIN/COMMIT);
-- no registrar en supabase_migrations.schema_migrations.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Tabla de ingresos directos
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_direct_incomes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    origin_account_id uuid NOT NULL REFERENCES cuentas_por_pagar.payment_origin_accounts(id) ON DELETE RESTRICT,
    income_date date NOT NULL,
    category_code text NOT NULL CHECK (category_code IN (
        'APORTE_CAPITAL',
        'DEVOLUCION_PROVEEDOR',
        'REEMBOLSO_SEGURO',
        'INTERES_BANCARIO',
        'PRESTAMO_DESEMBOLSO',
        'OTRO_INGRESO'
    )),
    amount numeric NOT NULL CHECK (amount > 0),
    description text NOT NULL CHECK (length(btrim(description)) > 0),
    reference_number text,
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOIDED')),
    voided_at timestamptz,
    voided_by uuid REFERENCES portal.users(id),
    void_reason text,
    created_by uuid REFERENCES portal.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bank_direct_incomes_void_chk
        CHECK (
            status = 'ACTIVE'
            OR (status = 'VOIDED' AND voided_at IS NOT NULL AND length(btrim(COALESCE(void_reason, ''))) > 0)
        )
);

CREATE INDEX IF NOT EXISTS idx_bank_direct_incomes_company_date
    ON cuentas_por_pagar.bank_direct_incomes (company_id, income_date DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_bank_direct_incomes_company_account
    ON cuentas_por_pagar.bank_direct_incomes (company_id, origin_account_id);

ALTER TABLE cuentas_por_pagar.bank_direct_incomes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.bank_direct_incomes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_direct_incomes TO authenticated;

DROP POLICY IF EXISTS bank_direct_incomes_read ON cuentas_por_pagar.bank_direct_incomes;
CREATE POLICY bank_direct_incomes_read
    ON cuentas_por_pagar.bank_direct_incomes
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. RPC crear ingreso directo
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_create_direct_income(
    p_origin_account_id uuid,
    p_income_date date,
    p_category_code text,
    p_amount numeric,
    p_description text,
    p_reference_number text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_category text := upper(btrim(COALESCE(p_category_code, '')));
    v_description text := NULLIF(btrim(COALESCE(p_description, '')), '');
    v_reference text := NULLIF(btrim(COALESCE(p_reference_number, '')), '');
    v_amount numeric;
    v_origin_name text;
    v_category_label text;
    v_income_id uuid;
    v_created_at timestamptz;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a registro de ingresos directos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    IF p_origin_account_id IS NULL OR p_income_date IS NULL THEN
        RAISE EXCEPTION 'Cuenta destino y fecha son obligatorias.' USING ERRCODE = 'P0001';
    END IF;
    IF v_category NOT IN (
        'APORTE_CAPITAL',
        'DEVOLUCION_PROVEEDOR',
        'REEMBOLSO_SEGURO',
        'INTERES_BANCARIO',
        'PRESTAMO_DESEMBOLSO',
        'OTRO_INGRESO'
    ) THEN
        RAISE EXCEPTION 'Categoría de ingreso directo inválida.' USING ERRCODE = 'P0001';
    END IF;
    IF p_amount IS NULL OR round(p_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'El monto del ingreso debe ser mayor que cero.' USING ERRCODE = 'P0001';
    END IF;
    v_amount := round(p_amount, 2);
    IF v_description IS NULL THEN
        RAISE EXCEPTION 'La glosa o descripción es obligatoria.' USING ERRCODE = 'P0001';
    END IF;
    IF length(v_description) > 500 THEN
        RAISE EXCEPTION 'La glosa o descripción no puede superar 500 caracteres.' USING ERRCODE = 'P0001';
    END IF;
    IF v_reference IS NOT NULL AND length(v_reference) > 200 THEN
        RAISE EXCEPTION 'La referencia no puede superar 200 caracteres.' USING ERRCODE = 'P0001';
    END IF;

    SELECT poa.name
    INTO v_origin_name
    FROM cuentas_por_pagar.payment_origin_accounts poa
    WHERE poa.id = p_origin_account_id
      AND poa.company_id = v_company_id
      AND poa.is_active = true
      AND poa.account_kind <> 'CASH'
      AND poa.code <> 'CAJA';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Cuenta destino inválida, inactiva o de tipo Caja/CASH.' USING ERRCODE = 'P0001';
    END IF;

    SELECT COALESCE(NULLIF(btrim(c.label), ''), v_category)
    INTO v_category_label
    FROM cuentas_por_pagar.bank_direct_categories c
    WHERE c.code = v_category AND c.category_kind = 'INCOME' AND c.is_active = true;
    IF NOT FOUND THEN
        SELECT v_category INTO v_category_label;
    END IF;

    INSERT INTO cuentas_por_pagar.bank_direct_incomes (
        company_id, origin_account_id, income_date, category_code,
        amount, description, reference_number, status, created_by
    ) VALUES (
        v_company_id, p_origin_account_id, p_income_date, v_category,
        v_amount, v_description, v_reference, 'ACTIVE', v_actor
    )
    RETURNING id, created_at INTO v_income_id, v_created_at;

    RETURN jsonb_build_object(
        'id', v_income_id,
        'company_id', v_company_id,
        'origin_account_id', p_origin_account_id,
        'origin_account_name', v_origin_name,
        'income_date', p_income_date,
        'category_code', v_category,
        'category_label', v_category_label,
        'amount', v_amount,
        'description', v_description,
        'reference_number', v_reference,
        'status', 'ACTIVE',
        'voided_at', NULL,
        'void_reason', NULL,
        'created_at', v_created_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_create_direct_income(uuid, date, text, numeric, text, text)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_create_direct_income(uuid, date, text, numeric, text, text)
    TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. RPC listar ingresos directos
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_list_direct_incomes(
    p_limit integer DEFAULT 200
) RETURNS SETOF jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a historial de ingresos directos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT jsonb_build_object(
        'id', inc.id,
        'company_id', inc.company_id,
        'origin_account_id', inc.origin_account_id,
        'origin_account_name', poa.name,
        'income_date', inc.income_date,
        'category_code', inc.category_code,
        'category_label', COALESCE(NULLIF(btrim(cat.label), ''), inc.category_code),
        'amount', inc.amount,
        'description', inc.description,
        'reference_number', inc.reference_number,
        'status', inc.status,
        'voided_at', inc.voided_at,
        'voided_by', inc.voided_by,
        'void_reason', inc.void_reason,
        'created_by', inc.created_by,
        'created_at', inc.created_at
    )
    FROM cuentas_por_pagar.bank_direct_incomes inc
    JOIN cuentas_por_pagar.payment_origin_accounts poa
      ON poa.id = inc.origin_account_id
     AND poa.company_id = inc.company_id
    LEFT JOIN cuentas_por_pagar.bank_direct_categories cat
      ON cat.code = inc.category_code
     AND cat.category_kind = 'INCOME'
    WHERE inc.company_id = v_company_id
    ORDER BY inc.income_date DESC, inc.created_at DESC, inc.id DESC
    LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_list_direct_incomes(integer)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_list_direct_incomes(integer)
    TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. RPC anular ingreso directo
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_void_direct_income(
    p_income_id uuid,
    p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
    v_income cuentas_por_pagar.bank_direct_incomes%ROWTYPE;
    v_voided_at timestamptz;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a anulación de ingresos directos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;
    IF p_income_id IS NULL THEN
        RAISE EXCEPTION 'El ingreso directo es obligatorio.' USING ERRCODE = 'P0001';
    END IF;
    IF v_reason IS NULL THEN
        RAISE EXCEPTION 'El motivo de anulación es obligatorio.' USING ERRCODE = 'P0001';
    END IF;

    SELECT inc.*
    INTO v_income
    FROM cuentas_por_pagar.bank_direct_incomes inc
    WHERE inc.id = p_income_id
      AND inc.company_id = v_company_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ingreso directo no encontrado.' USING ERRCODE = 'P0001';
    END IF;
    IF v_income.status = 'VOIDED' THEN
        RAISE EXCEPTION 'El ingreso directo ya fue anulado.' USING ERRCODE = 'P0001';
    END IF;

    UPDATE cuentas_por_pagar.bank_direct_incomes
    SET status = 'VOIDED',
        voided_at = now(),
        voided_by = v_actor,
        void_reason = v_reason
    WHERE id = v_income.id
      AND company_id = v_company_id
    RETURNING voided_at INTO v_voided_at;

    RETURN jsonb_build_object(
        'income_id', v_income.id,
        'status', 'VOIDED',
        'voided_at', v_voided_at,
        'void_reason', v_reason
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_void_direct_income(uuid, text)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_void_direct_income(uuid, text)
    TO authenticated, service_role;
