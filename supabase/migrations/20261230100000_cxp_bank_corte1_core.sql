-- Corte 1 Banco / Conciliación dentro de Cuentas por Pagar (Caylo)
-- Core: permisos, categorías, contrato de lectura bancaria y depósitos de efectivo.
-- Aplicada manualmente vía `npx supabase db query --linked`; no registrar en schema_migrations.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Permiso / helper de acceso a Banco
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION cuentas_por_pagar.can_access_bank(p_company_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_caylo constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF v_actor IS NULL THEN
        RETURN false;
    END IF;
    IF p_company_id IS DISTINCT FROM v_caylo THEN
        RETURN false;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM core.companies c
        WHERE c.id = p_company_id AND c.is_active = true
    ) THEN
        RETURN false;
    END IF;
    IF NOT COALESCE(core.has_company_access(v_actor, p_company_id), false) THEN
        RETURN false;
    END IF;
    IF COALESCE(portal.has_permission('module.cuentas_por_pagar.view'::varchar), false) THEN
        RETURN true;
    END IF;
    IF COALESCE(portal.has_permission('system.admin'::varchar), false) THEN
        RETURN true;
    END IF;
    RETURN EXISTS (
        SELECT 1
        FROM portal.users u
        JOIN portal.roles r ON r.id = u.role_id
        WHERE u.id = v_actor
          AND u.is_active = true
          AND u.deleted_at IS NULL
          AND r.is_active = true
          AND r.name = 'SUPER_USUARIO'
    );
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.can_access_bank(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION cuentas_por_pagar.can_access_bank(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.cxp_bank_access_check()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_caylo constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN false;
    END IF;
    RETURN COALESCE(cuentas_por_pagar.can_access_bank(v_caylo), false);
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_access_check() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bank_access_check() TO authenticated;

-- Clasificación de tipos de pago Bsale para el resumen de ingresos de Banco.
CREATE OR REPLACE FUNCTION cuentas_por_pagar.bank_bsale_payment_bucket(p_payment_type_name text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_name text := upper(btrim(COALESCE(p_payment_type_name, '')));
BEGIN
    IF v_name = '' THEN
        RETURN 'UNKNOWN';
    END IF;
    IF v_name IN ('NOTA CREDITO DEVOLUCION', 'ABONO DE CLIENTE') THEN
        RETURN 'EXCLUDED';
    END IF;
    IF v_name IN ('EFECTIVO', 'CONTADO', 'CASH', 'PAGO CONTRA ENTREGA', 'PREPAGO', '48 HORAS') THEN
        RETURN 'CASH';
    END IF;
    IF v_name LIKE '%TRANSFERENCIA%' OR v_name LIKE '%TRANSF%' OR v_name LIKE '%DEPOSITO%' THEN
        RETURN 'TRANSFER';
    END IF;
    IF v_name LIKE '%CHEQUE%' THEN
        RETURN 'CHECK';
    END IF;
    IF v_name LIKE '%CREDITO%' THEN
        RETURN 'CREDIT';
    END IF;
    RETURN 'UNKNOWN';
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.bank_bsale_payment_bucket(text) FROM PUBLIC, anon, authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Categorías de Gastos Directos / Ingresos directos
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_expense_category_chk;

ALTER TABLE cuentas_por_pagar.invoices
    ADD CONSTRAINT invoices_expense_category_chk
    CHECK (
        expense_category IS NULL OR expense_category = ANY (ARRAY[
            'ARRIENDO',
            'SERVICIOS_BASICOS',
            'TRANSPORTE_FLETE',
            'MANTENCION',
            'HONORARIOS',
            'INSUMOS_OFICINA',
            'IMPUESTOS_TASAS',
            'OTROS',
            'REMUNERACIONES',
            'IMPOSICIONES',
            'F29_IMPUESTOS',
            'COMISIONES_BANCARIAS',
            'INTERESES_FINANCIEROS',
            'RETIROS_SOCIOS',
            'CAJA_CHICA',
            'DEVOLUCIONES'
        ])
    );

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_direct_categories (
    code text PRIMARY KEY,
    category_kind text NOT NULL CHECK (category_kind IN ('EXPENSE', 'INCOME')),
    label text NOT NULL,
    sort_order integer NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE cuentas_por_pagar.bank_direct_categories ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.bank_direct_categories FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_direct_categories TO authenticated;

DROP POLICY IF EXISTS bank_direct_categories_read ON cuentas_por_pagar.bank_direct_categories;
CREATE POLICY bank_direct_categories_read
    ON cuentas_por_pagar.bank_direct_categories
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank('d1000000-0000-0000-0000-000000000001'::uuid));

INSERT INTO cuentas_por_pagar.bank_direct_categories (code, category_kind, label, sort_order, is_active)
VALUES
    ('ARRIENDO', 'EXPENSE', 'Arriendo e inmuebles', 10, true),
    ('SERVICIOS_BASICOS', 'EXPENSE', 'Servicios básicos', 20, true),
    ('TRANSPORTE_FLETE', 'EXPENSE', 'Transporte y fletes', 30, true),
    ('MANTENCION', 'EXPENSE', 'Mantención y reparaciones', 40, true),
    ('HONORARIOS', 'EXPENSE', 'Honorarios y asesorías', 50, true),
    ('INSUMOS_OFICINA', 'EXPENSE', 'Insumos y gastos generales', 60, true),
    ('IMPUESTOS_TASAS', 'EXPENSE', 'Impuestos, patentes y tasas', 70, true),
    ('OTROS', 'EXPENSE', 'Otros gastos', 80, true),
    ('REMUNERACIONES', 'EXPENSE', 'Remuneraciones', 90, true),
    ('IMPOSICIONES', 'EXPENSE', 'Imposiciones', 100, true),
    ('F29_IMPUESTOS', 'EXPENSE', 'F29 e impuestos', 110, true),
    ('COMISIONES_BANCARIAS', 'EXPENSE', 'Comisiones bancarias', 120, true),
    ('INTERESES_FINANCIEROS', 'EXPENSE', 'Intereses financieros', 130, true),
    ('RETIROS_SOCIOS', 'EXPENSE', 'Retiros de socios', 140, true),
    ('CAJA_CHICA', 'EXPENSE', 'Caja chica', 150, true),
    ('DEVOLUCIONES', 'EXPENSE', 'Devoluciones', 160, true),
    ('APORTE_CAPITAL', 'INCOME', 'Aporte de capital', 210, true),
    ('DEVOLUCION_PROVEEDOR', 'INCOME', 'Devolución de proveedor', 220, true),
    ('REEMBOLSO_SEGURO', 'INCOME', 'Reembolso de seguro', 230, true),
    ('INTERES_BANCARIO', 'INCOME', 'Interés bancario', 240, true),
    ('PRESTAMO_DESEMBOLSO', 'INCOME', 'Desembolso de préstamo', 250, true),
    ('OTRO_INGRESO', 'INCOME', 'Otro ingreso', 260, true)
ON CONFLICT (code) DO UPDATE SET
    category_kind = EXCLUDED.category_kind,
    label = EXCLUDED.label,
    sort_order = EXCLUDED.sort_order,
    is_active = true;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Contrato de saldos y movimientos bancarios (RPCs de lectura)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_overview(p_company_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_result jsonb;
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(p_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a Banco / Conciliación de Cuentas por Pagar.' USING ERRCODE = '42501';
    END IF;

    WITH visible_accounts AS (
        SELECT fba.id, fba.company_id, fba.bank_name, fba.account_type, fba.account_number, fba.currency
        FROM comercial.financial_bank_accounts fba
        WHERE fba.company_id = p_company_id
          AND fba.is_active = true
          AND upper(btrim(fba.bank_name)) NOT IN ('CAJA', 'CASH')
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.payment_origin_accounts poa
              WHERE poa.company_id = p_company_id
                AND poa.account_kind = 'CASH'
                AND (
                    poa.financial_bank_account_id = fba.id
                    OR upper(btrim(poa.name)) = upper(btrim(fba.bank_name))
                )
          )
    ),
    latest_periods AS (
        SELECT DISTINCT ON (sp.bank_account_id) sp.*
        FROM comercial.financial_statement_periods sp
        JOIN visible_accounts va ON va.id = sp.bank_account_id AND va.company_id = sp.company_id
        ORDER BY sp.bank_account_id, sp.year DESC, sp.month DESC
    ),
    account_rows AS (
        SELECT
            va.id,
            va.bank_name,
            va.account_type,
            va.account_number,
            va.currency,
            CASE
                WHEN lp.status = 'CLOSED' THEN COALESCE(lp.closing_balance, lp.current_balance)
                ELSE COALESCE(lp.current_balance, lp.closing_balance)
            END::numeric(20, 2) AS balance,
            lp.year AS period_year,
            lp.month AS period_month,
            lp.status AS period_status,
            lp.opening_balance,
            lp.total_credits,
            lp.total_debits,
            lp.closing_balance,
            lp.current_balance,
            COALESCE(lp.coverage_through, lp.last_transaction_date) AS balance_date,
            COALESCE(lp.movement_count, 0) AS movement_count,
            COALESCE((
                SELECT sum(d.deposited_amount)
                FROM cuentas_por_pagar.bank_cash_deposits d
                WHERE d.company_id = p_company_id
                  AND d.bank_account_id = va.id
                  AND d.status = 'ACTIVE'
            ), 0)::numeric(14, 2) AS cash_deposits_total
        FROM visible_accounts va
        LEFT JOIN latest_periods lp ON lp.bank_account_id = va.id
    ),
    income_classified AS (
        SELECT
            bp.amount,
            cuentas_por_pagar.bank_bsale_payment_bucket(bp.payment_type_name) AS bucket
        FROM integraciones.bsale_payments bp
        WHERE bp.company_id = p_company_id
          AND bp.state = 0
          AND upper(btrim(COALESCE(bp.payment_type_name, ''))) NOT IN ('NOTA CREDITO DEVOLUCION', 'ABONO DE CLIENTE')
    ),
    income_summary AS (
        SELECT
            count(*)::integer AS valid_count,
            COALESCE(sum(amount), 0)::numeric(20, 2) AS valid_amount,
            count(*) FILTER (WHERE bucket = 'CASH')::integer AS cash_count,
            COALESCE(sum(amount) FILTER (WHERE bucket = 'CASH'), 0)::numeric(20, 2) AS cash_amount,
            count(*) FILTER (WHERE bucket IN ('TRANSFER', 'CHECK', 'CREDIT'))::integer AS bank_count,
            COALESCE(sum(amount) FILTER (WHERE bucket IN ('TRANSFER', 'CHECK', 'CREDIT')), 0)::numeric(20, 2) AS bank_amount,
            count(*) FILTER (WHERE bucket = 'UNKNOWN')::integer AS unknown_count,
            COALESCE(sum(amount) FILTER (WHERE bucket = 'UNKNOWN'), 0)::numeric(20, 2) AS unknown_amount
        FROM income_classified
    )
    SELECT jsonb_build_object(
        'company_id', p_company_id,
        'generated_at', now(),
        'accounts', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'id', ar.id,
                'bank_name', ar.bank_name,
                'account_type', ar.account_type,
                'account_number', ar.account_number,
                'masked_account_number', CASE
                    WHEN length(ar.account_number) >= 4 THEN '•••• ' || right(ar.account_number, 4)
                    ELSE ar.account_number
                END,
                'currency', ar.currency,
                'balance', ar.balance,
                'balance_date', ar.balance_date,
                'period_year', ar.period_year,
                'period_month', ar.period_month,
                'period_status', ar.period_status,
                'opening_balance', ar.opening_balance,
                'total_credits', ar.total_credits,
                'total_debits', ar.total_debits,
                'closing_balance', ar.closing_balance,
                'current_balance', ar.current_balance,
                'movement_count', ar.movement_count,
                'cash_deposits_total', ar.cash_deposits_total
            ) ORDER BY ar.bank_name)
            FROM account_rows ar
        ), '[]'::jsonb),
        'consolidated', jsonb_build_object(
            'accounts_count', COALESCE((SELECT count(*) FROM account_rows), 0),
            'balance', COALESCE((SELECT sum(balance) FROM account_rows), 0)::numeric(20, 2),
            'total_credits', COALESCE((SELECT sum(total_credits) FROM account_rows), 0)::numeric(20, 2),
            'total_debits', COALESCE((SELECT sum(total_debits) FROM account_rows), 0)::numeric(20, 2),
            'movement_count', COALESCE((SELECT sum(movement_count) FROM account_rows), 0)::integer
        ),
        'bsale_income', jsonb_build_object(
            'valid_count', COALESCE((SELECT valid_count FROM income_summary), 0),
            'valid_amount', COALESCE((SELECT valid_amount FROM income_summary), 0),
            'bank_count', COALESCE((SELECT bank_count FROM income_summary), 0),
            'bank_amount', COALESCE((SELECT bank_amount FROM income_summary), 0),
            'cash_count', COALESCE((SELECT cash_count FROM income_summary), 0),
            'cash_amount', COALESCE((SELECT cash_amount FROM income_summary), 0),
            'unknown_count', COALESCE((SELECT unknown_count FROM income_summary), 0),
            'unknown_amount', COALESCE((SELECT unknown_amount FROM income_summary), 0),
            'sin_tipo', jsonb_build_object(
                'count', COALESCE((SELECT unknown_count FROM income_summary), 0),
                'amount', COALESCE((SELECT unknown_amount FROM income_summary), 0)
            )
        ),
        'sin_tipo', jsonb_build_object(
            'count', COALESCE((SELECT unknown_count FROM income_summary), 0),
            'amount', COALESCE((SELECT unknown_amount FROM income_summary), 0)
        )
    )
    INTO v_result;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_overview(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bank_overview(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_bank_movements(
    p_company_id uuid,
    p_bank_account_id uuid DEFAULT NULL,
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
    v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
    v_result jsonb;
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(p_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a movimientos bancarios de Cuentas por Pagar.' USING ERRCODE = '42501';
    END IF;

    WITH visible_accounts AS (
        SELECT fba.id, fba.bank_name, fba.account_number
        FROM comercial.financial_bank_accounts fba
        WHERE fba.company_id = p_company_id
          AND fba.is_active = true
          AND upper(btrim(fba.bank_name)) NOT IN ('CAJA', 'CASH')
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.payment_origin_accounts poa
              WHERE poa.company_id = p_company_id
                AND poa.account_kind = 'CASH'
                AND (
                    poa.financial_bank_account_id = fba.id
                    OR upper(btrim(poa.name)) = upper(btrim(fba.bank_name))
                )
          )
          AND (p_bank_account_id IS NULL OR fba.id = p_bank_account_id)
    ),
    filtered AS (
        SELECT
            m.id,
            m.bank_account_id,
            va.bank_name,
            va.account_number,
            m.transaction_date,
            m.operation_description,
            m.document_number,
            m.transaction_number,
            m.credit_amount,
            m.debit_amount,
            m.direction,
            m.balance_after,
            m.review_status,
            m.raw_payload,
            fi.source_type AS import_source_type,
            m.source_row_number
        FROM comercial.financial_bank_movements m
        JOIN visible_accounts va ON va.id = m.bank_account_id
        LEFT JOIN comercial.financial_imports fi ON fi.id = m.import_id AND fi.company_id = m.company_id
        WHERE m.company_id = p_company_id
    )
    SELECT jsonb_build_object(
        'total', (SELECT count(*) FROM filtered),
        'limit', v_limit,
        'offset', v_offset,
        'rows', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'id', f.id,
                'bank_account_id', f.bank_account_id,
                'bank_name', f.bank_name,
                'masked_account_number', CASE
                    WHEN length(f.account_number) >= 4 THEN '•••• ' || right(f.account_number, 4)
                    ELSE f.account_number
                END,
                'transaction_date', f.transaction_date,
                'operation_description', f.operation_description,
                'document_number', f.document_number,
                'transaction_number', f.transaction_number,
                'credit_amount', f.credit_amount,
                'debit_amount', f.debit_amount,
                'direction', f.direction,
                'balance_after', f.balance_after,
                'review_status', f.review_status,
                'import_source_type', f.import_source_type,
                'is_cash_deposit', COALESCE(f.import_source_type = 'BANK_CASH_DEPOSIT', false) OR (f.raw_payload ? 'bank_cash_deposit_id'),
                'deposit_id', CASE
                    WHEN (f.raw_payload->>'bank_cash_deposit_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    THEN (f.raw_payload->>'bank_cash_deposit_id')::uuid
                    ELSE NULL
                END
            ) ORDER BY f.transaction_date DESC, f.source_row_number DESC, f.id DESC)
            FROM (
                SELECT * FROM filtered
                ORDER BY transaction_date DESC, source_row_number DESC, id DESC
                LIMIT v_limit OFFSET v_offset
            ) f
        ), '[]'::jsonb)
    )
    INTO v_result;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_movements(uuid, uuid, integer, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bank_movements(uuid, uuid, integer, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_bank_direct_categories(p_company_id uuid)
RETURNS TABLE (
    category_kind text,
    code text,
    label text,
    sort_order integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(p_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a categorías de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT c.category_kind, c.code, c.label, c.sort_order
    FROM cuentas_por_pagar.bank_direct_categories c
    WHERE c.is_active = true
    ORDER BY c.category_kind, c.sort_order, c.code;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_direct_categories(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bank_direct_categories(uuid) TO authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. Efectivo por depositar → Depósito al banco
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_cash_deposits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    bank_account_id uuid NOT NULL,
    deposit_date date NOT NULL,
    reference_number text,
    expected_amount numeric(14, 2) NOT NULL CHECK (expected_amount > 0),
    authorized_expense_amount numeric(14, 2) NOT NULL DEFAULT 0 CHECK (authorized_expense_amount >= 0),
    authorized_expense_note text,
    deposited_amount numeric(14, 2) NOT NULL CHECK (deposited_amount > 0),
    difference_amount numeric(14, 2) NOT NULL,
    difference_type varchar(10) NOT NULL CHECK (difference_type IN ('NONE', 'FALTANTE', 'SOBRANTE')),
    difference_note text,
    voucher_storage_path text,
    status varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOIDED')),
    bank_movement_id uuid REFERENCES comercial.financial_bank_movements(id) ON DELETE SET NULL,
    created_by uuid NOT NULL REFERENCES portal.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bank_cash_deposits_bank_account_fk
        FOREIGN KEY (company_id, bank_account_id)
        REFERENCES comercial.financial_bank_accounts(company_id, id)
        ON DELETE RESTRICT,
    CONSTRAINT bank_cash_deposits_amount_consistency_chk
        CHECK (
            authorized_expense_amount <= expected_amount
            AND difference_amount = deposited_amount - (expected_amount - authorized_expense_amount)
        ),
    CONSTRAINT bank_cash_deposits_difference_type_chk
        CHECK (
            (difference_amount = 0 AND difference_type = 'NONE')
            OR (difference_amount < 0 AND difference_type = 'FALTANTE')
            OR (difference_amount > 0 AND difference_type = 'SOBRANTE')
        ),
    CONSTRAINT bank_cash_deposits_difference_note_chk
        CHECK (difference_amount = 0 OR length(btrim(COALESCE(difference_note, ''))) > 0)
);

CREATE INDEX IF NOT EXISTS idx_bank_cash_deposits_company_account_date
    ON cuentas_por_pagar.bank_cash_deposits (company_id, bank_account_id, deposit_date DESC);
CREATE INDEX IF NOT EXISTS idx_bank_cash_deposits_company_status
    ON cuentas_por_pagar.bank_cash_deposits (company_id, status);

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_cash_deposit_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    deposit_id uuid NOT NULL REFERENCES cuentas_por_pagar.bank_cash_deposits(id) ON DELETE CASCADE,
    source_type varchar(30) NOT NULL CHECK (source_type IN ('ROUTE_SETTLEMENT_PAYMENT', 'POST_SETTLEMENT_PAYMENT')),
    route_settlement_payment_id uuid REFERENCES adquisiciones.route_settlement_payments(id) ON DELETE RESTRICT,
    post_settlement_payment_id uuid REFERENCES adquisiciones.post_settlement_payments(id) ON DELETE RESTRICT,
    amount numeric(14, 2) NOT NULL CHECK (amount > 0),
    created_by uuid NOT NULL REFERENCES portal.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bank_cash_deposit_items_source_chk
        CHECK (
            (source_type = 'ROUTE_SETTLEMENT_PAYMENT'
                AND route_settlement_payment_id IS NOT NULL
                AND post_settlement_payment_id IS NULL)
            OR
            (source_type = 'POST_SETTLEMENT_PAYMENT'
                AND post_settlement_payment_id IS NOT NULL
                AND route_settlement_payment_id IS NULL)
        )
);

CREATE INDEX IF NOT EXISTS idx_bank_cash_deposit_items_deposit
    ON cuentas_por_pagar.bank_cash_deposit_items (company_id, deposit_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_cash_deposit_items_route_payment
    ON cuentas_por_pagar.bank_cash_deposit_items (deposit_id, route_settlement_payment_id)
    WHERE route_settlement_payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_cash_deposit_items_post_payment
    ON cuentas_por_pagar.bank_cash_deposit_items (deposit_id, post_settlement_payment_id)
    WHERE post_settlement_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bank_cash_deposit_items_route_payment
    ON cuentas_por_pagar.bank_cash_deposit_items (route_settlement_payment_id)
    WHERE route_settlement_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bank_cash_deposit_items_post_payment
    ON cuentas_por_pagar.bank_cash_deposit_items (post_settlement_payment_id)
    WHERE post_settlement_payment_id IS NOT NULL;

ALTER TABLE cuentas_por_pagar.bank_cash_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE cuentas_por_pagar.bank_cash_deposit_items ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.bank_cash_deposits FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE cuentas_por_pagar.bank_cash_deposit_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_cash_deposits TO authenticated;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_cash_deposit_items TO authenticated;

DROP POLICY IF EXISTS bank_cash_deposits_read ON cuentas_por_pagar.bank_cash_deposits;
CREATE POLICY bank_cash_deposits_read
    ON cuentas_por_pagar.bank_cash_deposits
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

DROP POLICY IF EXISTS bank_cash_deposit_items_read ON cuentas_por_pagar.bank_cash_deposit_items;
CREATE POLICY bank_cash_deposit_items_read
    ON cuentas_por_pagar.bank_cash_deposit_items
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

-- El registro de depósitos de efectivo usa un import de tipo propio en Banco.
ALTER TABLE comercial.financial_imports
    DROP CONSTRAINT IF EXISTS financial_imports_source_type_check;
ALTER TABLE comercial.financial_imports
    ADD CONSTRAINT financial_imports_source_type_check
    CHECK (source_type = ANY (ARRAY[
        'BANK_STATEMENT_CLOSED',
        'BANK_STATEMENT_OPEN_UPDATE',
        'BANK_STATEMENT_FINAL_CLOSE',
        'BANK_CASH_DEPOSIT'
    ]));

CREATE OR REPLACE FUNCTION public.cxp_bank_pending_cash(p_company_id uuid)
RETURNS SETOF jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(p_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a efectivo pendiente de depósito.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    WITH deposited_active AS (
        SELECT bi.route_settlement_payment_id AS payment_id
        FROM cuentas_por_pagar.bank_cash_deposit_items bi
        JOIN cuentas_por_pagar.bank_cash_deposits bd
          ON bd.id = bi.deposit_id AND bd.company_id = bi.company_id
        WHERE bi.company_id = p_company_id
          AND bd.status = 'ACTIVE'
          AND bi.route_settlement_payment_id IS NOT NULL
        UNION
        SELECT bi.post_settlement_payment_id
        FROM cuentas_por_pagar.bank_cash_deposit_items bi
        JOIN cuentas_por_pagar.bank_cash_deposits bd
          ON bd.id = bi.deposit_id AND bd.company_id = bi.company_id
        WHERE bi.company_id = p_company_id
          AND bd.status = 'ACTIVE'
          AND bi.post_settlement_payment_id IS NOT NULL
    ),
    historical_cfc_cash AS (
        SELECT DISTINCT i.payment_id AS payment_id
        FROM adquisiciones.route_fund_closure_items i
        JOIN adquisiciones.route_fund_closures f
          ON f.id = i.fund_closure_id AND f.company_id = i.company_id
        WHERE i.company_id = p_company_id
          AND i.payment_id IS NOT NULL
          AND i.released_at IS NULL
          AND f.status NOT IN ('CANCELLED')
          AND EXISTS (
              SELECT 1
              FROM adquisiciones.route_fund_closure_deposits d
              WHERE d.fund_closure_id = f.id
                AND d.company_id = p_company_id
                AND d.status = 'ACTIVE'
                AND d.amount > COALESCE((
                    SELECT sum(cp.amount_received)
                    FROM adquisiciones.route_fund_closure_deposit_checks dc
                    JOIN adquisiciones.route_settlement_payments cp
                      ON cp.id = dc.payment_id AND cp.company_id = dc.company_id
                    WHERE dc.deposit_id = d.id
                ), 0)
          )
        UNION
        SELECT DISTINCT i.post_settlement_payment_id
        FROM adquisiciones.route_fund_closure_items i
        JOIN adquisiciones.route_fund_closures f
          ON f.id = i.fund_closure_id AND f.company_id = i.company_id
        WHERE i.company_id = p_company_id
          AND i.post_settlement_payment_id IS NOT NULL
          AND i.released_at IS NULL
          AND f.status NOT IN ('CANCELLED')
          AND EXISTS (
              SELECT 1
              FROM adquisiciones.route_fund_closure_deposits d
              WHERE d.fund_closure_id = f.id
                AND d.company_id = p_company_id
                AND d.status = 'ACTIVE'
                AND d.amount > COALESCE((
                    SELECT sum(cp.amount_received)
                    FROM adquisiciones.route_fund_closure_deposit_checks dc
                    JOIN adquisiciones.route_settlement_payments cp
                      ON cp.id = dc.payment_id AND cp.company_id = dc.company_id
                    WHERE dc.deposit_id = d.id
                ), 0)
          )
    ),
    route_rows AS (
        SELECT
            'ROUTE_SETTLEMENT_PAYMENT'::text AS source_type,
            p.id AS payment_id,
            p.received_at,
            p.amount_received AS amount,
            p.reference_number,
            p.custody_user_id,
            p.customer_bsale_id,
            COALESCE((
                SELECT string_agg(DISTINCT si.invoice_number, ', ')
                FROM adquisiciones.route_settlement_payment_allocations a
                JOIN adquisiciones.route_settlement_items si
                  ON si.id = a.settlement_item_id AND si.company_id = a.company_id
                WHERE a.company_id = p_company_id
                  AND a.payment_id = p.id
                  AND a.voided_at IS NULL
            ), '—') AS invoice_number,
            COALESCE(
                (
                    SELECT string_agg(DISTINCT COALESCE(NULLIF(btrim(si.customer_name), ''), bc.business_name, 'Cliente no disponible'), ', ')
                    FROM adquisiciones.route_settlement_payment_allocations a
                    JOIN adquisiciones.route_settlement_items si
                      ON si.id = a.settlement_item_id AND si.company_id = a.company_id
                    WHERE a.company_id = p_company_id
                      AND a.payment_id = p.id
                      AND a.voided_at IS NULL
                ),
                NULLIF(btrim(bc.business_name), ''),
                'Cliente no disponible'
            ) AS customer_name,
            g.guide_number,
            s.settlement_number,
            s.settlement_date
        FROM adquisiciones.route_settlement_payments p
        JOIN adquisiciones.route_settlements s
          ON s.id = p.settlement_id AND s.company_id = p.company_id
        JOIN logistica.route_guides g
          ON g.id = s.route_guide_id AND g.company_id = p.company_id
        LEFT JOIN integraciones.bsale_clients bc
          ON bc.company_id = p.company_id AND bc.bsale_client_id = p.customer_bsale_id
        WHERE p.company_id = p_company_id
          AND p.payment_method_received = 'CASH'
          AND p.verification_status = 'CONFIRMED'
          AND p.voided_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM deposited_active da WHERE da.payment_id = p.id)
          AND NOT EXISTS (SELECT 1 FROM historical_cfc_cash hc WHERE hc.payment_id = p.id)
    ),
    post_rows AS (
        SELECT
            'POST_SETTLEMENT_PAYMENT'::text AS source_type,
            p.id AS payment_id,
            p.received_at,
            p.amount_received AS amount,
            p.reference_number,
            p.custody_user_id,
            p.customer_bsale_id,
            COALESCE((
                SELECT string_agg(DISTINCT si.invoice_number, ', ')
                FROM adquisiciones.post_settlement_payment_allocations a
                JOIN adquisiciones.route_settlement_items si
                  ON si.id = a.settlement_item_id AND si.company_id = a.company_id
                WHERE a.company_id = p_company_id
                  AND a.payment_id = p.id
                  AND a.voided_at IS NULL
            ), '—') AS invoice_number,
            COALESCE(
                (
                    SELECT string_agg(DISTINCT COALESCE(NULLIF(btrim(si.customer_name), ''), bc.business_name, 'Cliente no disponible'), ', ')
                    FROM adquisiciones.post_settlement_payment_allocations a
                    JOIN adquisiciones.route_settlement_items si
                      ON si.id = a.settlement_item_id AND si.company_id = a.company_id
                    WHERE a.company_id = p_company_id
                      AND a.payment_id = p.id
                      AND a.voided_at IS NULL
                ),
                NULLIF(btrim(bc.business_name), ''),
                'Cliente no disponible'
            ) AS customer_name,
            g.guide_number,
            s.settlement_number,
            s.settlement_date
        FROM adquisiciones.post_settlement_payments p
        JOIN adquisiciones.route_settlements s
          ON s.id = p.route_settlement_id AND s.company_id = p.company_id
        JOIN logistica.route_guides g
          ON g.id = s.route_guide_id AND g.company_id = p.company_id
        LEFT JOIN integraciones.bsale_clients bc
          ON bc.company_id = p_company_id AND bc.bsale_client_id = p.customer_bsale_id
        WHERE p.company_id = p_company_id
          AND p.payment_method_received = 'CASH'
          AND p.verification_status = 'CONFIRMED'
          AND p.voided_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM deposited_active da WHERE da.payment_id = p.id)
          AND NOT EXISTS (SELECT 1 FROM historical_cfc_cash hc WHERE hc.payment_id = p.id)
    )
    SELECT jsonb_build_object(
        'source_type', r.source_type,
        'payment_id', r.payment_id,
        'invoice_number', r.invoice_number,
        'customer_name', r.customer_name,
        'customer_bsale_id', r.customer_bsale_id,
        'received_at', r.received_at,
        'amount', r.amount,
        'reference_number', r.reference_number,
        'custody_user_id', r.custody_user_id,
        'guide_number', r.guide_number,
        'settlement_number', r.settlement_number,
        'settlement_date', r.settlement_date,
        'status', 'PENDING_DEPOSIT'
    )
    FROM (
        SELECT * FROM route_rows
        UNION ALL
        SELECT * FROM post_rows
    ) r
    ORDER BY r.received_at ASC, r.payment_id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_pending_cash(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bank_pending_cash(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_register_bank_cash_deposit(
    p_company_id uuid,
    p_payment_ids uuid[],
    p_bank_account_id uuid,
    p_deposit_date date,
    p_reference_number text,
    p_authorized_expense_amount numeric,
    p_authorized_expense_note text,
    p_deposited_amount numeric,
    p_difference_note text,
    p_voucher_storage_path text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_bank_name text;
    v_bank_ok boolean := false;
    v_payment_id uuid;
    v_route_payment adquisiciones.route_settlement_payments%ROWTYPE;
    v_post_payment adquisiciones.post_settlement_payments%ROWTYPE;
    v_route_ids uuid[] := ARRAY[]::uuid[];
    v_post_ids uuid[] := ARRAY[]::uuid[];
    v_expected numeric(14, 2) := 0;
    v_expense numeric(14, 2) := 0;
    v_deposited numeric(14, 2);
    v_difference numeric(14, 2);
    v_difference_type varchar(10);
    v_deposit_id uuid;
    v_movement_id uuid;
    v_import_id uuid;
    v_period_id uuid;
    v_period_status text;
    v_period_year integer;
    v_period_month integer;
    v_opening numeric(20, 2) := 0;
    v_new_balance numeric(20, 2);
    v_source_row integer;
    v_ref text := NULLIF(btrim(COALESCE(p_reference_number, '')), '');
    v_expense_note text := NULLIF(btrim(COALESCE(p_authorized_expense_note, '')), '');
    v_diff_note text := NULLIF(btrim(COALESCE(p_difference_note, '')), '');
    v_voucher text := NULLIF(btrim(COALESCE(p_voucher_storage_path, '')), '');
    v_description text;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(p_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a registro de depósitos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    IF p_payment_ids IS NULL OR cardinality(p_payment_ids) = 0 THEN
        RAISE EXCEPTION 'Debe seleccionar al menos un pago en efectivo.' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(p_payment_ids) x(id) WHERE x.id IS NULL) THEN
        RAISE EXCEPTION 'La selección de pagos contiene identificadores nulos.' USING ERRCODE = 'P0001';
    END IF;
    IF cardinality(p_payment_ids) <> (SELECT count(DISTINCT x.id) FROM unnest(p_payment_ids) x(id)) THEN
        RAISE EXCEPTION 'La selección de pagos contiene identificadores duplicados.' USING ERRCODE = 'P0001';
    END IF;
    IF p_bank_account_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar la cuenta bancaria de destino.' USING ERRCODE = 'P0001';
    END IF;
    IF p_deposit_date IS NULL THEN
        RAISE EXCEPTION 'Debe indicar la fecha del depósito.' USING ERRCODE = 'P0001';
    END IF;
    IF p_deposited_amount IS NULL OR round(p_deposited_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'El monto depositado debe ser mayor que cero.' USING ERRCODE = 'P0001';
    END IF;
    v_deposited := round(p_deposited_amount, 2);

    IF p_authorized_expense_amount IS NULL THEN
        v_expense := 0;
    ELSE
        v_expense := round(p_authorized_expense_amount, 2);
    END IF;
    IF v_expense < 0 THEN
        RAISE EXCEPTION 'El gasto autorizado no puede ser negativo.' USING ERRCODE = 'P0001';
    END IF;

    SELECT fba.bank_name
    INTO v_bank_name
    FROM comercial.financial_bank_accounts fba
    WHERE fba.company_id = p_company_id
      AND fba.id = p_bank_account_id
      AND fba.is_active = true
      AND upper(btrim(fba.bank_name)) NOT IN ('CAJA', 'CASH')
      AND NOT EXISTS (
          SELECT 1
          FROM cuentas_por_pagar.payment_origin_accounts poa
          WHERE poa.company_id = p_company_id
            AND poa.account_kind = 'CASH'
            AND (
                poa.financial_bank_account_id = fba.id
                OR upper(btrim(poa.name)) = upper(btrim(fba.bank_name))
            )
      );
    v_bank_ok := FOUND;
    IF NOT v_bank_ok THEN
        RAISE EXCEPTION 'Cuenta bancaria inválida, inactiva o no habilitada para depósitos.' USING ERRCODE = 'P0001';
    END IF;

    FOREACH v_payment_id IN ARRAY p_payment_ids LOOP
        v_route_payment := NULL;
        v_post_payment := NULL;

        SELECT p.* INTO v_route_payment
        FROM adquisiciones.route_settlement_payments p
        WHERE p.company_id = p_company_id
          AND p.id = v_payment_id
        FOR UPDATE;

        IF FOUND THEN
            IF v_route_payment.payment_method_received <> 'CASH'
               OR v_route_payment.verification_status <> 'CONFIRMED'
               OR v_route_payment.voided_at IS NOT NULL THEN
                RAISE EXCEPTION 'El pago % no es un efectivo confirmado y vigente.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM cuentas_por_pagar.bank_cash_deposit_items bi
                JOIN cuentas_por_pagar.bank_cash_deposits bd
                  ON bd.id = bi.deposit_id AND bd.company_id = bi.company_id
                WHERE bi.company_id = p_company_id
                  AND bd.status = 'ACTIVE'
                  AND bi.route_settlement_payment_id = v_payment_id
            ) THEN
                RAISE EXCEPTION 'El pago % ya fue incluido en un depósito activo.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM adquisiciones.route_fund_closure_items i
                JOIN adquisiciones.route_fund_closures f
                  ON f.id = i.fund_closure_id AND f.company_id = i.company_id
                WHERE i.company_id = p_company_id
                  AND i.payment_id = v_payment_id
                  AND i.released_at IS NULL
                  AND f.status NOT IN ('CANCELLED')
                  AND EXISTS (
                      SELECT 1
                      FROM adquisiciones.route_fund_closure_deposits d
                      WHERE d.fund_closure_id = f.id
                        AND d.company_id = p_company_id
                        AND d.status = 'ACTIVE'
                        AND d.amount > COALESCE((
                            SELECT sum(cp.amount_received)
                            FROM adquisiciones.route_fund_closure_deposit_checks dc
                            JOIN adquisiciones.route_settlement_payments cp
                              ON cp.id = dc.payment_id AND cp.company_id = dc.company_id
                            WHERE dc.deposit_id = d.id
                        ), 0)
                  )
            ) THEN
                RAISE EXCEPTION 'El pago % ya pertenece a un Cierre de Fondos histórico con depósito.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            v_route_ids := array_append(v_route_ids, v_payment_id);
            v_expected := v_expected + v_route_payment.amount_received;
        ELSE
            SELECT p.* INTO v_post_payment
            FROM adquisiciones.post_settlement_payments p
            WHERE p.company_id = p_company_id
              AND p.id = v_payment_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Pago % no encontrado en la empresa.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            IF v_post_payment.payment_method_received <> 'CASH'
               OR v_post_payment.verification_status <> 'CONFIRMED'
               OR v_post_payment.voided_at IS NOT NULL THEN
                RAISE EXCEPTION 'El cobro posterior % no es un efectivo confirmado y vigente.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM cuentas_por_pagar.bank_cash_deposit_items bi
                JOIN cuentas_por_pagar.bank_cash_deposits bd
                  ON bd.id = bi.deposit_id AND bd.company_id = bi.company_id
                WHERE bi.company_id = p_company_id
                  AND bd.status = 'ACTIVE'
                  AND bi.post_settlement_payment_id = v_payment_id
            ) THEN
                RAISE EXCEPTION 'El cobro posterior % ya fue incluido en un depósito activo.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM adquisiciones.route_fund_closure_items i
                JOIN adquisiciones.route_fund_closures f
                  ON f.id = i.fund_closure_id AND f.company_id = i.company_id
                WHERE i.company_id = p_company_id
                  AND i.post_settlement_payment_id = v_payment_id
                  AND i.released_at IS NULL
                  AND f.status NOT IN ('CANCELLED')
                  AND EXISTS (
                      SELECT 1
                      FROM adquisiciones.route_fund_closure_deposits d
                      WHERE d.fund_closure_id = f.id
                        AND d.company_id = p_company_id
                        AND d.status = 'ACTIVE'
                        AND d.amount > COALESCE((
                            SELECT sum(cp.amount_received)
                            FROM adquisiciones.route_fund_closure_deposit_checks dc
                            JOIN adquisiciones.route_settlement_payments cp
                              ON cp.id = dc.payment_id AND cp.company_id = dc.company_id
                            WHERE dc.deposit_id = d.id
                        ), 0)
                  )
            ) THEN
                RAISE EXCEPTION 'El cobro posterior % ya pertenece a un Cierre de Fondos histórico con depósito.', v_payment_id USING ERRCODE = 'P0001';
            END IF;

            v_post_ids := array_append(v_post_ids, v_payment_id);
            v_expected := v_expected + v_post_payment.amount_received;
        END IF;
    END LOOP;

    v_expected := round(v_expected, 2);
    IF v_expected <= 0 THEN
        RAISE EXCEPTION 'La selección no contiene montos de efectivo válidos.' USING ERRCODE = 'P0001';
    END IF;
    IF v_expense > v_expected THEN
        RAISE EXCEPTION 'El gasto autorizado no puede superar el efectivo seleccionado.' USING ERRCODE = 'P0001';
    END IF;

    v_difference := round(v_deposited - (v_expected - v_expense), 2);
    v_difference_type := CASE
        WHEN v_difference = 0 THEN 'NONE'
        WHEN v_difference < 0 THEN 'FALTANTE'
        ELSE 'SOBRANTE'
    END;
    IF v_difference <> 0 AND v_diff_note IS NULL THEN
        RAISE EXCEPTION 'Debe indicar el motivo de la diferencia (faltante o sobrante).' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO cuentas_por_pagar.bank_cash_deposits (
        company_id, bank_account_id, deposit_date, reference_number,
        expected_amount, authorized_expense_amount, authorized_expense_note,
        deposited_amount, difference_amount, difference_type, difference_note,
        voucher_storage_path, status, created_by
    ) VALUES (
        p_company_id, p_bank_account_id, p_deposit_date, v_ref,
        v_expected, v_expense, v_expense_note,
        v_deposited, v_difference, v_difference_type, v_diff_note,
        v_voucher, 'ACTIVE', v_actor
    ) RETURNING id INTO v_deposit_id;

    IF cardinality(v_route_ids) > 0 THEN
        INSERT INTO cuentas_por_pagar.bank_cash_deposit_items (
            company_id, deposit_id, source_type, route_settlement_payment_id,
            amount, created_by
        )
        SELECT p_company_id, v_deposit_id, 'ROUTE_SETTLEMENT_PAYMENT', p.id,
               p.amount_received, v_actor
        FROM adquisiciones.route_settlement_payments p
        WHERE p.company_id = p_company_id
          AND p.id = ANY(v_route_ids);
    END IF;

    IF cardinality(v_post_ids) > 0 THEN
        INSERT INTO cuentas_por_pagar.bank_cash_deposit_items (
            company_id, deposit_id, source_type, post_settlement_payment_id,
            amount, created_by
        )
        SELECT p_company_id, v_deposit_id, 'POST_SETTLEMENT_PAYMENT', p.id,
               p.amount_received, v_actor
        FROM adquisiciones.post_settlement_payments p
        WHERE p.company_id = p_company_id
          AND p.id = ANY(v_post_ids);
    END IF;

    v_period_year := extract(year FROM p_deposit_date)::integer;
    v_period_month := extract(month FROM p_deposit_date)::integer;

    SELECT sp.id, sp.status, sp.current_balance
    INTO v_period_id, v_period_status, v_opening
    FROM comercial.financial_statement_periods sp
    WHERE sp.company_id = p_company_id
      AND sp.bank_account_id = p_bank_account_id
      AND sp.year = v_period_year
      AND sp.month = v_period_month
    FOR UPDATE;

    IF v_period_id IS NOT NULL THEN
        IF v_period_status <> 'OPEN' THEN
            RAISE EXCEPTION 'El período bancario de la fecha del depósito está cerrado.' USING ERRCODE = 'P0001';
        END IF;
        v_new_balance := round(COALESCE(v_opening, 0) + v_deposited, 2);
    ELSE
        IF EXISTS (
            SELECT 1
            FROM comercial.financial_statement_periods sp
            WHERE sp.company_id = p_company_id
              AND sp.bank_account_id = p_bank_account_id
              AND (sp.year > v_period_year OR (sp.year = v_period_year AND sp.month > v_period_month))
        ) THEN
            RAISE EXCEPTION 'No se puede registrar un depósito en un período anterior al último período bancario.' USING ERRCODE = 'P0001';
        END IF;

        SELECT CASE
            WHEN sp.status = 'CLOSED' THEN COALESCE(sp.closing_balance, sp.current_balance)
            ELSE sp.current_balance
        END
        INTO v_opening
        FROM comercial.financial_statement_periods sp
        WHERE sp.company_id = p_company_id
          AND sp.bank_account_id = p_bank_account_id
          AND (sp.year < v_period_year OR (sp.year = v_period_year AND sp.month < v_period_month))
        ORDER BY sp.year DESC, sp.month DESC
        LIMIT 1;

        v_opening := round(COALESCE(v_opening, 0), 2);
        v_new_balance := round(v_opening + v_deposited, 2);
    END IF;

    v_description := 'Depósito efectivo ' || COALESCE(v_ref, 'sin referencia') || ' · ' || v_bank_name;

    INSERT INTO comercial.financial_imports (
        company_id, source_type, original_filename, file_hash,
        period_year, period_month, status, row_count, imported_by, metadata
    ) VALUES (
        p_company_id, 'BANK_CASH_DEPOSIT',
        'Depósito efectivo ' || v_deposit_id::text,
        'bank_cash_deposit:' || v_deposit_id::text,
        v_period_year, v_period_month, 'CONFIRMED', 1, v_actor,
        jsonb_build_object(
            'source', 'CXP_BANK_CASH_DEPOSIT',
            'deposit_id', v_deposit_id,
            'bank_account_id', p_bank_account_id,
            'reference_number', v_ref,
            'expected_amount', v_expected,
            'authorized_expense_amount', v_expense,
            'deposited_amount', v_deposited,
            'difference_amount', v_difference
        )
    ) RETURNING id INTO v_import_id;

    IF v_period_id IS NOT NULL THEN
        UPDATE comercial.financial_statement_periods
        SET total_credits = COALESCE(total_credits, 0) + v_deposited,
            current_balance = v_new_balance,
            coverage_through = GREATEST(coverage_through, p_deposit_date),
            first_transaction_date = LEAST(first_transaction_date, p_deposit_date),
            last_transaction_date = GREATEST(last_transaction_date, p_deposit_date),
            movement_count = COALESCE(movement_count, 0) + 1
        WHERE id = v_period_id
          AND company_id = p_company_id
          AND bank_account_id = p_bank_account_id;
    ELSE
        INSERT INTO comercial.financial_statement_periods (
            company_id, bank_account_id, year, month, status,
            opening_balance, total_credits, total_debits, closing_balance,
            current_balance, coverage_through, first_transaction_date,
            last_transaction_date, movement_count, import_id
        ) VALUES (
            p_company_id, p_bank_account_id, v_period_year, v_period_month, 'OPEN',
            v_opening, v_deposited, 0, NULL,
            v_new_balance, p_deposit_date, p_deposit_date,
            p_deposit_date, 1, v_import_id
        ) RETURNING id INTO v_period_id;
    END IF;

    SELECT COALESCE(max(m.source_row_number), 0) + 1
    INTO v_source_row
    FROM comercial.financial_bank_movements m
    WHERE m.company_id = p_company_id
      AND m.statement_period_id = v_period_id;

    INSERT INTO comercial.financial_bank_movements (
        company_id, bank_account_id, import_id, statement_period_id,
        transaction_date, operation_description, credit_amount, debit_amount,
        balance_after, document_number, transaction_number, source_row_number,
        fingerprint, movement_identity, movement_content_hash, raw_payload
    ) VALUES (
        p_company_id, p_bank_account_id, v_import_id, v_period_id,
        p_deposit_date, v_description, v_deposited, 0,
        v_new_balance, v_ref, v_ref, v_source_row,
        'bank_cash_deposit:' || v_deposit_id::text,
        'bank_cash_deposit:' || v_deposit_id::text,
        md5(p_company_id::text || '|' || v_deposit_id::text || '|' || v_deposited::text),
        jsonb_build_object(
            'source', 'CXP_BANK_CASH_DEPOSIT',
            'bank_cash_deposit_id', v_deposit_id,
            'expected_amount', v_expected,
            'authorized_expense_amount', v_expense,
            'difference_amount', v_difference,
            'reference_number', v_ref
        )
    ) RETURNING id INTO v_movement_id;

    UPDATE cuentas_por_pagar.bank_cash_deposits
    SET bank_movement_id = v_movement_id
    WHERE id = v_deposit_id;

    INSERT INTO portal.audit_logs (
        schema_name, module_code, table_name, record_id, action, new_data,
        performed_by, event_type, severity
    ) VALUES (
        'cuentas_por_pagar', 'CUENTAS_POR_PAGAR', 'bank_cash_deposits', v_deposit_id,
        'INSERT',
        jsonb_build_object(
            'bank_account_id', p_bank_account_id,
            'deposit_date', p_deposit_date,
            'expected_amount', v_expected,
            'authorized_expense_amount', v_expense,
            'deposited_amount', v_deposited,
            'difference_amount', v_difference,
            'difference_type', v_difference_type,
            'payment_count', cardinality(p_payment_ids),
            'bank_movement_id', v_movement_id
        ),
        v_actor, 'BANK_CASH_DEPOSIT_REGISTERED', 'INFO'
    );

    RETURN jsonb_build_object(
        'deposit_id', v_deposit_id,
        'company_id', p_company_id,
        'bank_account_id', p_bank_account_id,
        'deposit_date', p_deposit_date,
        'reference_number', v_ref,
        'expected_amount', v_expected,
        'authorized_expense_amount', v_expense,
        'authorized_expense_note', v_expense_note,
        'deposited_amount', v_deposited,
        'difference_amount', v_difference,
        'difference_type', v_difference_type,
        'difference_note', v_diff_note,
        'status', 'ACTIVE',
        'payment_count', cardinality(p_payment_ids),
        'bank_movement_id', v_movement_id,
        'statement_period_id', v_period_id,
        'new_bank_balance', v_new_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_register_bank_cash_deposit(
    uuid, uuid[], uuid, date, text, numeric, text, numeric, text, text
) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_register_bank_cash_deposit(
    uuid, uuid[], uuid, date, text, numeric, text, numeric, text, text
) TO authenticated;
