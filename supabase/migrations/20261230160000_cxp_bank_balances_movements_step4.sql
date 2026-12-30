-- Paso 4 Banco / Conciliación CxP: saldos iniciales y saldos/movimientos vivos.
-- Aplicar manualmente vía `npx supabase db query --linked` (BEGIN/COMMIT);
-- no registrar en supabase_migrations.schema_migrations.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Saldos iniciales editables por cuenta bancaria CxP
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_account_opening_balances (
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    origin_account_id uuid NOT NULL REFERENCES cuentas_por_pagar.payment_origin_accounts(id) ON DELETE RESTRICT,
    opening_date date NOT NULL,
    opening_balance numeric NOT NULL DEFAULT 0,
    notes text,
    updated_by uuid REFERENCES portal.users(id),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (company_id, origin_account_id)
);

ALTER TABLE cuentas_por_pagar.bank_account_opening_balances ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.bank_account_opening_balances FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_account_opening_balances TO authenticated;

DROP POLICY IF EXISTS bank_account_opening_balances_read ON cuentas_por_pagar.bank_account_opening_balances;
CREATE POLICY bank_account_opening_balances_read
    ON cuentas_por_pagar.bank_account_opening_balances
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. RPC editar/guardar saldo inicial por cuenta BANK
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_upsert_opening_balance(
    p_origin_account_id uuid,
    p_opening_date date,
    p_opening_balance numeric,
    p_notes text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_account_name text;
    v_balance numeric;
    v_notes text := NULLIF(btrim(COALESCE(p_notes, '')), '');
    v_updated_at timestamptz;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a edición de saldo inicial de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;
    IF p_origin_account_id IS NULL OR p_opening_date IS NULL OR p_opening_balance IS NULL THEN
        RAISE EXCEPTION 'Cuenta, fecha de corte y saldo inicial son obligatorios.' USING ERRCODE = 'P0001';
    END IF;
    IF v_notes IS NOT NULL AND length(v_notes) > 500 THEN
        RAISE EXCEPTION 'La nota no puede superar 500 caracteres.' USING ERRCODE = 'P0001';
    END IF;

    SELECT poa.name
    INTO v_account_name
    FROM cuentas_por_pagar.payment_origin_accounts poa
    WHERE poa.id = p_origin_account_id
      AND poa.company_id = v_company_id
      AND poa.is_active = true
      AND poa.account_kind = 'BANK'
      AND poa.code <> 'CAJA';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Cuenta bancaria inválida, inactiva o no habilitada para saldo inicial.' USING ERRCODE = 'P0001';
    END IF;

    v_balance := round(p_opening_balance, 2);

    INSERT INTO cuentas_por_pagar.bank_account_opening_balances (
        company_id, origin_account_id, opening_date, opening_balance,
        notes, updated_by, updated_at
    ) VALUES (
        v_company_id, p_origin_account_id, p_opening_date, v_balance,
        v_notes, v_actor, now()
    )
    ON CONFLICT (company_id, origin_account_id) DO UPDATE SET
        opening_date = EXCLUDED.opening_date,
        opening_balance = EXCLUDED.opening_balance,
        notes = EXCLUDED.notes,
        updated_by = v_actor,
        updated_at = now()
    RETURNING updated_at INTO v_updated_at;

    RETURN jsonb_build_object(
        'origin_account_id', p_origin_account_id,
        'origin_account_name', v_account_name,
        'opening_date', p_opening_date,
        'opening_balance', v_balance,
        'notes', v_notes,
        'updated_at', v_updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_upsert_opening_balance(uuid, date, numeric, text)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_upsert_opening_balance(uuid, date, numeric, text)
    TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. RPC saldos y movimientos vivos por cuenta + consolidado
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_get_balances_and_movements()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_result jsonb;
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a saldos y movimientos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    WITH visible_accounts AS (
        SELECT
            poa.id AS origin_account_id,
            poa.name AS account_name,
            poa.sort_order,
            ob.opening_date,
            COALESCE(ob.opening_balance, 0)::numeric(18, 2) AS opening_balance,
            (ob.origin_account_id IS NOT NULL) AS opening_configured
        FROM cuentas_por_pagar.payment_origin_accounts poa
        LEFT JOIN cuentas_por_pagar.bank_account_opening_balances ob
          ON ob.company_id = poa.company_id
         AND ob.origin_account_id = poa.id
        WHERE poa.company_id = v_company_id
          AND poa.is_active = true
          AND poa.account_kind = 'BANK'
          AND poa.code <> 'CAJA'
    ),
    caylo_account AS (
        SELECT va.origin_account_id AS account_id, va.opening_date, va.opening_configured
        FROM visible_accounts va
        WHERE upper(btrim(va.account_name)) = 'CAYLO BANCO DE CHILE'
        ORDER BY va.sort_order
        LIMIT 1
    ),
    bsale_valid AS (
        SELECT
            bp.bsale_payment_id,
            bp.bsale_document_id,
            COALESCE(bp.payment_date::date, bp.record_date) AS movement_date,
            COALESCE(bp.amount, 0)::numeric(18, 2) AS amount,
            bp.payment_type_name,
            bp.operation_number,
            cuentas_por_pagar.bank_bsale_payment_bucket(bp.payment_type_name) AS bucket
        FROM integraciones.bsale_payments bp
        JOIN caylo_account ca ON ca.opening_configured = true
        WHERE bp.company_id = v_company_id
          AND bp.state = 0
          AND COALESCE(bp.amount, 0) > 0
          AND upper(btrim(COALESCE(bp.payment_type_name, ''))) NOT IN ('NOTA CREDITO DEVOLUCION', 'ABONO DE CLIENTE')
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.bank_cash_document_flags f
              WHERE f.company_id = bp.company_id
                AND f.bsale_document_id = bp.bsale_document_id
                AND f.is_cash = true
          )
          AND COALESCE(bp.payment_date::date, bp.record_date) >= ca.opening_date
    ),
    sin_tipo AS (
        SELECT
            count(*) FILTER (WHERE bucket = 'UNKNOWN')::integer AS count,
            COALESCE(sum(amount) FILTER (WHERE bucket = 'UNKNOWN'), 0)::numeric(18, 2) AS amount
        FROM bsale_valid
    ),
    movements AS (
        SELECT
            'bsale:' || bp.bsale_payment_id::text AS id,
            bp.movement_date,
            ca.account_id AS origin_account_id,
            va.account_name,
            'IN'::text AS direction,
            'BSALE'::text AS source_type,
            'Pago Bsale · ' || COALESCE(NULLIF(btrim(bp.payment_type_name), ''), 'Sin tipo') AS description,
            NULLIF(btrim(COALESCE(bp.operation_number, '')), '') AS reference,
            bp.amount
        FROM bsale_valid bp
        JOIN caylo_account ca ON ca.opening_configured = true
        JOIN visible_accounts va ON va.origin_account_id = ca.account_id

        UNION ALL

        SELECT
            'deposit:' || dep.id::text AS id,
            dep.deposit_date AS movement_date,
            dep.origin_account_id,
            va.account_name,
            'IN'::text AS direction,
            'CASH_DEPOSIT'::text AS source_type,
            'Depósito efectivo' || CASE
                WHEN NULLIF(btrim(COALESCE(dep.reference_number, '')), '') IS NOT NULL
                    THEN ' · ' || btrim(dep.reference_number)
                ELSE ''
            END AS description,
            NULLIF(btrim(COALESCE(dep.reference_number, '')), '') AS reference,
            round(dep.deposited_amount, 2) AS amount
        FROM cuentas_por_pagar.bank_document_cash_deposits dep
        JOIN visible_accounts va
          ON va.origin_account_id = dep.origin_account_id
         AND va.opening_configured = true
        WHERE dep.company_id = v_company_id
          AND dep.status = 'ACTIVE'
          AND dep.deposit_date >= va.opening_date

        UNION ALL

        SELECT
            'income:' || inc.id::text AS id,
            inc.income_date AS movement_date,
            inc.origin_account_id,
            va.account_name,
            'IN'::text AS direction,
            'DIRECT_INCOME'::text AS source_type,
            COALESCE(NULLIF(btrim(cat.label), ''), inc.category_code) || ' · ' || inc.description AS description,
            NULLIF(btrim(COALESCE(inc.reference_number, '')), '') AS reference,
            round(inc.amount, 2) AS amount
        FROM cuentas_por_pagar.bank_direct_incomes inc
        JOIN visible_accounts va
          ON va.origin_account_id = inc.origin_account_id
         AND va.opening_configured = true
        LEFT JOIN cuentas_por_pagar.bank_direct_categories cat
          ON cat.code = inc.category_code
         AND cat.category_kind = 'INCOME'
        WHERE inc.company_id = v_company_id
          AND inc.status = 'ACTIVE'
          AND inc.income_date >= va.opening_date

        UNION ALL

        SELECT
            'cxp:' || ip.id::text AS id,
            ip.payment_date AS movement_date,
            ip.origin_account_id,
            va.account_name,
            'OUT'::text AS direction,
            'CXP_PAYMENT'::text AS source_type,
            CASE
                WHEN i.is_direct_expense THEN
                    'Gasto directo · ' || COALESCE(
                        NULLIF(btrim(i.service_description), ''),
                        NULLIF(btrim(i.beneficiary_name), ''),
                        'Sin glosa'
                    )
                ELSE
                    'Pago factura ' || COALESCE(NULLIF(btrim(i.document_folio), ''), 's/folio')
                    || CASE
                        WHEN NULLIF(btrim(i.beneficiary_name), '') IS NOT NULL
                            THEN ' · ' || btrim(i.beneficiary_name)
                        ELSE ''
                    END
            END AS description,
            COALESCE(
                NULLIF(btrim(COALESCE(ip.bank_reference, '')), ''),
                NULLIF(btrim(COALESCE(ip.reference, '')), '')
            ) AS reference,
            round(ip.amount, 2) AS amount
        FROM cuentas_por_pagar.invoice_payments ip
        JOIN cuentas_por_pagar.invoices i
          ON i.id = ip.invoice_id
         AND i.company_id = ip.company_id
        JOIN visible_accounts va
          ON va.origin_account_id = ip.origin_account_id
         AND va.opening_configured = true
        WHERE ip.company_id = v_company_id
          AND ip.payment_date >= va.opening_date
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.invoice_payment_reversals r
              WHERE r.company_id = ip.company_id
                AND r.payment_id = ip.id
          )
    ),
    account_totals AS (
        SELECT
            va.origin_account_id,
            COALESCE(sum(m.amount) FILTER (WHERE m.direction = 'IN'), 0)::numeric(18, 2) AS total_inflows,
            COALESCE(sum(m.amount) FILTER (WHERE m.direction = 'OUT'), 0)::numeric(18, 2) AS total_outflows
        FROM visible_accounts va
        LEFT JOIN movements m ON m.origin_account_id = va.origin_account_id
        GROUP BY va.origin_account_id
    ),
    account_balances AS (
        SELECT
            va.origin_account_id,
            va.account_name,
            va.sort_order,
            va.opening_configured,
            va.opening_date,
            va.opening_balance,
            at.total_inflows,
            at.total_outflows,
            CASE
                WHEN va.opening_configured THEN round(va.opening_balance + at.total_inflows - at.total_outflows, 2)
                ELSE 0
            END::numeric(18, 2) AS current_balance
        FROM visible_accounts va
        JOIN account_totals at ON at.origin_account_id = va.origin_account_id
    )
    SELECT jsonb_build_object(
        'generated_at', now(),
        'accounts', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'origin_account_id', ab.origin_account_id,
                'account_name', ab.account_name,
                'opening_configured', ab.opening_configured,
                'opening_date', ab.opening_date,
                'opening_balance', ab.opening_balance,
                'total_inflows', ab.total_inflows,
                'total_outflows', ab.total_outflows,
                'current_balance', ab.current_balance
            ) ORDER BY ab.sort_order, ab.account_name)
            FROM account_balances ab
        ), '[]'::jsonb),
        'consolidated', jsonb_build_object(
            'total_inflows', COALESCE((SELECT sum(total_inflows) FROM account_balances), 0)::numeric(18, 2),
            'total_outflows', COALESCE((SELECT sum(total_outflows) FROM account_balances), 0)::numeric(18, 2),
            'current_balance', COALESCE((SELECT sum(current_balance) FROM account_balances), 0)::numeric(18, 2)
        ),
        'sin_tipo', jsonb_build_object(
            'count', COALESCE((SELECT count FROM sin_tipo), 0),
            'amount', COALESCE((SELECT amount FROM sin_tipo), 0)
        ),
        'movements', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'id', m.id,
                'movement_date', m.movement_date,
                'origin_account_id', m.origin_account_id,
                'account_name', m.account_name,
                'direction', m.direction,
                'source_type', m.source_type,
                'description', m.description,
                'reference', m.reference,
                'amount', m.amount
            ) ORDER BY m.movement_date DESC, m.id DESC)
            FROM movements m
        ), '[]'::jsonb)
    )
    INTO v_result;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_get_balances_and_movements()
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_get_balances_and_movements()
    TO authenticated, service_role;
