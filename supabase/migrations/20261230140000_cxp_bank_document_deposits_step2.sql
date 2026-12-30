-- Paso 2 Banco / Conciliación CxP: depósitos de documentos Bsale marcados Efectivo: Sí.
-- Aplicar manualmente vía `npx supabase db query --linked` (BEGIN/COMMIT);
-- no registrar en supabase_migrations.schema_migrations.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Tablas de depósitos de documentos Bsale en efectivo
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_document_cash_deposits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    origin_account_id uuid NOT NULL REFERENCES cuentas_por_pagar.payment_origin_accounts(id) ON DELETE RESTRICT,
    deposit_date date NOT NULL,
    reference_number text,
    expected_amount numeric NOT NULL CHECK (expected_amount > 0),
    authorized_expense_amount numeric NOT NULL DEFAULT 0 CHECK (authorized_expense_amount >= 0),
    authorized_expense_note text,
    deposited_amount numeric NOT NULL CHECK (deposited_amount > 0),
    difference_amount numeric NOT NULL,
    difference_type text NOT NULL CHECK (difference_type IN ('NONE', 'FALTANTE', 'SOBRANTE')),
    difference_note text,
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOIDED')),
    voided_at timestamptz,
    voided_by uuid REFERENCES portal.users(id),
    void_reason text,
    created_by uuid REFERENCES portal.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bank_document_cash_deposits_amounts_chk
        CHECK (
            authorized_expense_amount <= expected_amount
            AND difference_amount = deposited_amount - (expected_amount - authorized_expense_amount)
        ),
    CONSTRAINT bank_document_cash_deposits_difference_type_chk
        CHECK (
            (difference_amount = 0 AND difference_type = 'NONE')
            OR (difference_amount < 0 AND difference_type = 'FALTANTE')
            OR (difference_amount > 0 AND difference_type = 'SOBRANTE')
        ),
    CONSTRAINT bank_document_cash_deposits_difference_note_chk
        CHECK (difference_amount = 0 OR length(btrim(COALESCE(difference_note, ''))) > 0),
    CONSTRAINT bank_document_cash_deposits_void_chk
        CHECK (
            status = 'ACTIVE'
            OR (status = 'VOIDED' AND voided_at IS NOT NULL AND length(btrim(COALESCE(void_reason, ''))) > 0)
        )
);

CREATE INDEX IF NOT EXISTS idx_bank_document_cash_deposits_company_date
    ON cuentas_por_pagar.bank_document_cash_deposits (company_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_bank_document_cash_deposits_account
    ON cuentas_por_pagar.bank_document_cash_deposits (company_id, origin_account_id);

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.bank_document_cash_deposit_items (
    deposit_id uuid NOT NULL REFERENCES cuentas_por_pagar.bank_document_cash_deposits(id) ON DELETE CASCADE,
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    bsale_document_id bigint NOT NULL,
    document_amount numeric NOT NULL CHECK (document_amount > 0),
    PRIMARY KEY (deposit_id, bsale_document_id)
);

CREATE INDEX IF NOT EXISTS idx_bank_document_cash_deposit_items_doc
    ON cuentas_por_pagar.bank_document_cash_deposit_items (company_id, bsale_document_id);

ALTER TABLE cuentas_por_pagar.bank_document_cash_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE cuentas_por_pagar.bank_document_cash_deposit_items ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.bank_document_cash_deposits FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE cuentas_por_pagar.bank_document_cash_deposit_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_document_cash_deposits TO authenticated;
GRANT SELECT ON TABLE cuentas_por_pagar.bank_document_cash_deposit_items TO authenticated;

DROP POLICY IF EXISTS bank_document_cash_deposits_read ON cuentas_por_pagar.bank_document_cash_deposits;
CREATE POLICY bank_document_cash_deposits_read
    ON cuentas_por_pagar.bank_document_cash_deposits
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

DROP POLICY IF EXISTS bank_document_cash_deposit_items_read ON cuentas_por_pagar.bank_document_cash_deposit_items;
CREATE POLICY bank_document_cash_deposit_items_read
    ON cuentas_por_pagar.bank_document_cash_deposit_items
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access_bank(company_id));

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. RPC registrar depósito de documentos Bsale en efectivo
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_register_document_deposit(
    p_origin_account_id uuid,
    p_deposit_date date,
    p_bsale_document_ids bigint[],
    p_deposited_amount numeric,
    p_reference_number text DEFAULT NULL,
    p_authorized_expense_amount numeric DEFAULT 0,
    p_authorized_expense_note text DEFAULT NULL,
    p_difference_note text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_origin_name text;
    v_doc_id bigint;
    v_flag_cash boolean;
    v_flag_status text;
    v_doc_count integer := 0;
    v_updated integer := 0;
    v_expected numeric := 0;
    v_expense numeric := 0;
    v_deposited numeric;
    v_difference numeric;
    v_difference_type text;
    v_reference text := NULLIF(btrim(COALESCE(p_reference_number, '')), '');
    v_expense_note text := NULLIF(btrim(COALESCE(p_authorized_expense_note, '')), '');
    v_diff_note text := NULLIF(btrim(COALESCE(p_difference_note, '')), '');
    v_deposit_id uuid;
    v_created_at timestamptz;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a registro de depósitos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    IF p_origin_account_id IS NULL OR p_deposit_date IS NULL THEN
        RAISE EXCEPTION 'Cuenta destino y fecha de depósito son obligatorias.' USING ERRCODE = 'P0001';
    END IF;
    IF p_bsale_document_ids IS NULL OR cardinality(p_bsale_document_ids) = 0 THEN
        RAISE EXCEPTION 'Debe seleccionar al menos un documento marcado como Efectivo: Sí pendiente de depósito.' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(p_bsale_document_ids) x(id) WHERE x.id IS NULL) THEN
        RAISE EXCEPTION 'La selección de documentos contiene valores nulos.' USING ERRCODE = 'P0001';
    END IF;
    IF cardinality(p_bsale_document_ids) <> (
        SELECT count(DISTINCT x.id) FROM unnest(p_bsale_document_ids) x(id)
    ) THEN
        RAISE EXCEPTION 'La selección de documentos contiene duplicados.' USING ERRCODE = 'P0001';
    END IF;
    IF p_deposited_amount IS NULL OR round(p_deposited_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'El monto depositado debe ser mayor que cero.' USING ERRCODE = 'P0001';
    END IF;

    v_deposited := round(p_deposited_amount, 2);
    v_expense := round(COALESCE(p_authorized_expense_amount, 0), 2);
    IF v_expense < 0 THEN
        RAISE EXCEPTION 'El gasto autorizado no puede ser negativo.' USING ERRCODE = 'P0001';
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

    FOREACH v_doc_id IN ARRAY p_bsale_document_ids LOOP
        SELECT f.is_cash, f.deposit_status
        INTO v_flag_cash, v_flag_status
        FROM cuentas_por_pagar.bank_cash_document_flags f
        WHERE f.company_id = v_company_id
          AND f.bsale_document_id = v_doc_id
        FOR UPDATE;

        IF NOT FOUND OR v_flag_cash IS NOT TRUE OR v_flag_status IS DISTINCT FROM 'PENDING' THEN
            RAISE EXCEPTION 'El documento % debe estar marcado como Efectivo: Sí y pendiente de depósito.', v_doc_id
                USING ERRCODE = 'P0001';
        END IF;
    END LOOP;

    SELECT count(*), COALESCE(sum(COALESCE(d.total_amount, 0)), 0)
    INTO v_doc_count, v_expected
    FROM integraciones.bsale_documents d
    WHERE d.company_id = v_company_id
      AND d.bsale_id = ANY(p_bsale_document_ids)
      AND d.state = 0
      AND d.emission_date >= DATE '2026-01-01'
      AND d.document_type_id IN (1, 5);

    IF v_doc_count <> cardinality(p_bsale_document_ids) THEN
        RAISE EXCEPTION 'Uno o más documentos Bsale no existen o no corresponden a facturas/boletas emitidas desde 2026-01-01.'
            USING ERRCODE = 'P0001';
    END IF;

    v_expected := round(v_expected, 2);
    IF v_expected <= 0 THEN
        RAISE EXCEPTION 'El monto esperado de los documentos debe ser mayor que cero.' USING ERRCODE = 'P0001';
    END IF;
    IF v_expense > v_expected THEN
        RAISE EXCEPTION 'El gasto autorizado no puede superar el monto esperado.' USING ERRCODE = 'P0001';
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

    INSERT INTO cuentas_por_pagar.bank_document_cash_deposits (
        company_id, origin_account_id, deposit_date, reference_number,
        expected_amount, authorized_expense_amount, authorized_expense_note,
        deposited_amount, difference_amount, difference_type, difference_note,
        status, created_by
    ) VALUES (
        v_company_id, p_origin_account_id, p_deposit_date, v_reference,
        v_expected, v_expense, v_expense_note,
        v_deposited, v_difference, v_difference_type, v_diff_note,
        'ACTIVE', v_actor
    )
    RETURNING id, created_at INTO v_deposit_id, v_created_at;

    INSERT INTO cuentas_por_pagar.bank_document_cash_deposit_items (
        deposit_id, company_id, bsale_document_id, document_amount
    )
    SELECT
        v_deposit_id,
        v_company_id,
        d.bsale_id::bigint,
        round(COALESCE(d.total_amount, 0), 2)
    FROM integraciones.bsale_documents d
    WHERE d.company_id = v_company_id
      AND d.bsale_id = ANY(p_bsale_document_ids)
      AND d.state = 0
      AND d.emission_date >= DATE '2026-01-01'
      AND d.document_type_id IN (1, 5);

    UPDATE cuentas_por_pagar.bank_cash_document_flags f
    SET deposit_status = 'DEPOSITED',
        updated_at = now()
    WHERE f.company_id = v_company_id
      AND f.bsale_document_id = ANY(p_bsale_document_ids)
      AND f.is_cash = true
      AND f.deposit_status = 'PENDING';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> cardinality(p_bsale_document_ids) THEN
        RAISE EXCEPTION 'No se pudieron marcar todos los documentos como depositados.' USING ERRCODE = 'P0001';
    END IF;

    RETURN jsonb_build_object(
        'id', v_deposit_id,
        'company_id', v_company_id,
        'origin_account_id', p_origin_account_id,
        'origin_account_name', v_origin_name,
        'deposit_date', p_deposit_date,
        'reference_number', v_reference,
        'expected_amount', v_expected,
        'authorized_expense_amount', v_expense,
        'authorized_expense_note', v_expense_note,
        'deposited_amount', v_deposited,
        'difference_amount', v_difference,
        'difference_type', v_difference_type,
        'difference_note', v_diff_note,
        'status', 'ACTIVE',
        'voided_at', NULL,
        'void_reason', NULL,
        'created_at', v_created_at,
        'documents', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'bsale_document_id', d.bsale_id::bigint,
                'document_type', CASE WHEN d.document_type_id = 5 THEN 'Factura' WHEN d.document_type_id = 1 THEN 'Boleta' ELSE 'Documento' END,
                'folio', d.number::text,
                'emission_date', d.emission_date,
                'client_name', COALESCE(
                    NULLIF(btrim(bc.business_name), ''),
                    NULLIF(btrim(concat_ws(' ', bc.first_name, bc.last_name)), ''),
                    'Cliente no informado'
                ),
                'document_amount', round(COALESCE(d.total_amount, 0), 2)
            ) ORDER BY d.emission_date DESC, d.number DESC, d.bsale_id DESC)
            FROM integraciones.bsale_documents d
            LEFT JOIN integraciones.bsale_clients bc
              ON bc.company_id = d.company_id
             AND bc.bsale_client_id = d.client_id
            WHERE d.company_id = v_company_id
              AND d.bsale_id = ANY(p_bsale_document_ids)
              AND d.state = 0
              AND d.emission_date >= DATE '2026-01-01'
              AND d.document_type_id IN (1, 5)
        ), '[]'::jsonb)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_register_document_deposit(uuid, date, bigint[], numeric, text, numeric, text, text)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_register_document_deposit(uuid, date, bigint[], numeric, text, numeric, text, text)
    TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. RPC listar historial de depósitos de documentos
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_list_document_deposits(
    p_limit integer DEFAULT 100
) RETURNS SETOF jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a historial de depósitos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT jsonb_build_object(
        'id', d.id,
        'company_id', d.company_id,
        'origin_account_id', d.origin_account_id,
        'origin_account_name', d.origin_account_name,
        'deposit_date', d.deposit_date,
        'reference_number', d.reference_number,
        'expected_amount', d.expected_amount,
        'authorized_expense_amount', d.authorized_expense_amount,
        'authorized_expense_note', d.authorized_expense_note,
        'deposited_amount', d.deposited_amount,
        'difference_amount', d.difference_amount,
        'difference_type', d.difference_type,
        'difference_note', d.difference_note,
        'status', d.status,
        'voided_at', d.voided_at,
        'void_reason', d.void_reason,
        'created_at', d.created_at,
        'documents', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'bsale_document_id', it.bsale_document_id,
                'document_type', CASE WHEN bd.document_type_id = 5 THEN 'Factura' WHEN bd.document_type_id = 1 THEN 'Boleta' ELSE 'Documento' END,
                'folio', bd.number::text,
                'emission_date', bd.emission_date,
                'client_name', COALESCE(
                    NULLIF(btrim(bc.business_name), ''),
                    NULLIF(btrim(concat_ws(' ', bc.first_name, bc.last_name)), ''),
                    'Cliente no informado'
                ),
                'document_amount', it.document_amount
            ) ORDER BY bd.emission_date DESC NULLS LAST, bd.number DESC NULLS LAST, it.bsale_document_id DESC)
            FROM cuentas_por_pagar.bank_document_cash_deposit_items it
            LEFT JOIN integraciones.bsale_documents bd
              ON bd.company_id = it.company_id
             AND bd.bsale_id = it.bsale_document_id
            LEFT JOIN integraciones.bsale_clients bc
              ON bc.company_id = bd.company_id
             AND bc.bsale_client_id = bd.client_id
            WHERE it.deposit_id = d.id
              AND it.company_id = v_company_id
        ), '[]'::jsonb)
    )
    FROM (
        SELECT dep.*, poa.name AS origin_account_name
        FROM cuentas_por_pagar.bank_document_cash_deposits dep
        JOIN cuentas_por_pagar.payment_origin_accounts poa
          ON poa.id = dep.origin_account_id
         AND poa.company_id = dep.company_id
        WHERE dep.company_id = v_company_id
        ORDER BY dep.created_at DESC, dep.id DESC
        LIMIT v_limit
    ) d;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_list_document_deposits(integer)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_list_document_deposits(integer)
    TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. RPC anular depósito y devolver documentos a PENDING
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_bank_void_document_deposit(
    p_deposit_id uuid,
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
    v_deposit cuentas_por_pagar.bank_document_cash_deposits%ROWTYPE;
    v_voided_at timestamptz;
    v_released_ids bigint[] := ARRAY[]::bigint[];
    v_released_count integer := 0;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a anulación de depósitos de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;
    IF p_deposit_id IS NULL THEN
        RAISE EXCEPTION 'El depósito es obligatorio.' USING ERRCODE = 'P0001';
    END IF;
    IF v_reason IS NULL THEN
        RAISE EXCEPTION 'El motivo de anulación es obligatorio.' USING ERRCODE = 'P0001';
    END IF;

    SELECT dep.*
    INTO v_deposit
    FROM cuentas_por_pagar.bank_document_cash_deposits dep
    WHERE dep.id = p_deposit_id
      AND dep.company_id = v_company_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Depósito no encontrado.' USING ERRCODE = 'P0001';
    END IF;
    IF v_deposit.status = 'VOIDED' THEN
        RAISE EXCEPTION 'El depósito ya fue anulado.' USING ERRCODE = 'P0001';
    END IF;

    UPDATE cuentas_por_pagar.bank_document_cash_deposits
    SET status = 'VOIDED',
        voided_at = now(),
        voided_by = v_actor,
        void_reason = v_reason
    WHERE id = v_deposit.id
      AND company_id = v_company_id
    RETURNING voided_at INTO v_voided_at;

    WITH released AS (
        UPDATE cuentas_por_pagar.bank_cash_document_flags f
        SET deposit_status = 'PENDING',
            updated_at = now()
        WHERE f.company_id = v_company_id
          AND f.bsale_document_id IN (
              SELECT it.bsale_document_id
              FROM cuentas_por_pagar.bank_document_cash_deposit_items it
              WHERE it.deposit_id = v_deposit.id
                AND it.company_id = v_company_id
          )
          AND f.is_cash = true
          AND f.deposit_status = 'DEPOSITED'
        RETURNING f.bsale_document_id
    )
    SELECT
        COALESCE(array_agg(bsale_document_id ORDER BY bsale_document_id), ARRAY[]::bigint[]),
        count(*)::integer
    INTO v_released_ids, v_released_count
    FROM released;

    RETURN jsonb_build_object(
        'deposit_id', v_deposit.id,
        'status', 'VOIDED',
        'voided_at', v_voided_at,
        'void_reason', v_reason,
        'released_documents_count', v_released_count,
        'released_document_ids', to_jsonb(v_released_ids)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_void_document_deposit(uuid, text)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_void_document_deposit(uuid, text)
    TO authenticated, service_role;
