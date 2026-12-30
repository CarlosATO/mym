-- Paso 4.1 Banco / Conciliación CxP: fecha de corte estricta (> opening_date)
-- y solo pagos reales de Bsale (excluye asientos sintéticos de emisión a CREDITO).
-- Aplicar manualmente vía `npx supabase db query --linked` (BEGIN/COMMIT);
-- no registrar en supabase_migrations.schema_migrations.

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
        -- Pagos reales por documento: bsale_document_payments ya excluye los
        -- asientos iniciales CREDITO; además se exige la condición canónica de
        -- pago real (is_credit_payment / isClientCredit) y se excluyen las
        -- categorías aprobadas y los documentos marcados Efectivo: Sí.
        SELECT
            dp.bsale_payment_id,
            dp.bsale_document_id,
            d.document_type_id,
            d.number AS document_number,
            dp.payment_record_date::date AS movement_date,
            round(dp.amount_applied, 2)::numeric(18, 2) AS amount,
            p.payment_type_name,
            p.operation_number,
            cuentas_por_pagar.bank_bsale_payment_bucket(p.payment_type_name) AS bucket
        FROM integraciones.bsale_document_payments dp
        JOIN integraciones.bsale_payments p
          ON p.company_id = dp.company_id
         AND p.bsale_payment_id = dp.bsale_payment_id
        JOIN integraciones.bsale_documents d
          ON d.company_id = dp.company_id
         AND d.bsale_id = dp.bsale_document_id
        LEFT JOIN integraciones.bsale_payment_types pt
          ON pt.company_id = p.company_id
         AND pt.bsale_payment_type_id = COALESCE(p.payment_type_bsale_id, p.payment_type_id)
        JOIN caylo_account ca ON ca.opening_configured = true
        WHERE dp.company_id = v_company_id
          AND dp.amount_applied > 0
          AND dp.payment_record_date IS NOT NULL
          AND p.state = 0
          AND d.state = 0
          AND d.emission_date >= DATE '2026-01-01'
          AND d.document_type_id IN (1, 5)
          AND (
              p.is_credit_payment IS TRUE
              OR (p.is_credit_payment IS FALSE AND pt.raw_json ->> 'isClientCredit' = '0')
          )
          AND upper(btrim(COALESCE(p.payment_type_name, ''))) NOT IN ('NOTA CREDITO DEVOLUCION', 'ABONO DE CLIENTE')
          AND dp.payment_record_date::date > ca.opening_date
          AND NOT EXISTS (
              SELECT 1
              FROM cuentas_por_pagar.bank_cash_document_flags f
              WHERE f.company_id = dp.company_id
                AND f.bsale_document_id = dp.bsale_document_id
                AND f.is_cash = true
          )
    ),
    sin_tipo AS (
        SELECT
            count(*) FILTER (WHERE bucket = 'UNKNOWN')::integer AS count,
            COALESCE(sum(amount) FILTER (WHERE bucket = 'UNKNOWN'), 0)::numeric(18, 2) AS amount
        FROM bsale_valid
    ),
    movements AS (
        SELECT
            'bsale:' || bp.bsale_payment_id::text || ':' || bp.bsale_document_id::text AS id,
            bp.movement_date,
            ca.account_id AS origin_account_id,
            va.account_name,
            'IN'::text AS direction,
            'BSALE'::text AS source_type,
            'Pago Bsale · ' || COALESCE(NULLIF(btrim(bp.payment_type_name), ''), 'Sin tipo')
                || ' · ' || CASE WHEN bp.document_type_id = 5 THEN 'Factura' WHEN bp.document_type_id = 1 THEN 'Boleta' ELSE 'Documento' END
                || ' ' || bp.document_number::text AS description,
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
          AND dep.deposit_date > va.opening_date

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
          AND inc.income_date > va.opening_date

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
          AND ip.payment_date > va.opening_date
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
