-- CxP · Categorías dinámicas de gastos directos (Ingreso de gastos)
-- Aplicada manualmente vía `npx supabase db query --linked`; no registrar en schema_migrations.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Tabla de categorías dinámicas por empresa
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cuentas_por_pagar.direct_expense_categories (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL,
    code text NOT NULL,
    label text NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT direct_expense_categories_company_code_key UNIQUE (company_id, code)
);

CREATE UNIQUE INDEX IF NOT EXISTS direct_expense_categories_company_label_lower_uidx
    ON cuentas_por_pagar.direct_expense_categories (company_id, lower(label));

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. RLS (sin FORCE) y permisos de solo lectura directa
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE cuentas_por_pagar.direct_expense_categories ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE cuentas_por_pagar.direct_expense_categories FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.direct_expense_categories TO authenticated;

DROP POLICY IF EXISTS direct_expense_categories_read ON cuentas_por_pagar.direct_expense_categories;
CREATE POLICY direct_expense_categories_read
    ON cuentas_por_pagar.direct_expense_categories
    FOR SELECT
    TO authenticated
    USING (cuentas_por_pagar.can_access(company_id));

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Semilla con las categorías actuales de Ingreso de gastos
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO cuentas_por_pagar.direct_expense_categories (company_id, code, label, is_active)
VALUES
    ('d1000000-0000-0000-0000-000000000001', 'ARRIENDO', 'Arriendo e inmuebles', true),
    ('d1000000-0000-0000-0000-000000000001', 'SERVICIOS_BASICOS', 'Servicios básicos', true),
    ('d1000000-0000-0000-0000-000000000001', 'TRANSPORTE_FLETE', 'Transporte y fletes', true),
    ('d1000000-0000-0000-0000-000000000001', 'MANTENCION', 'Mantención y reparaciones', true),
    ('d1000000-0000-0000-0000-000000000001', 'HONORARIOS', 'Honorarios y asesorías', true),
    ('d1000000-0000-0000-0000-000000000001', 'INSUMOS_OFICINA', 'Insumos y gastos generales', true),
    ('d1000000-0000-0000-0000-000000000001', 'IMPUESTOS_TASAS', 'Impuestos, patentes y tasas', true),
    ('d1000000-0000-0000-0000-000000000001', 'OTROS', 'Otros gastos', true),
    ('d1000000-0000-0000-0000-000000000001', 'REMUNERACIONES', 'Remuneraciones', true),
    ('d1000000-0000-0000-0000-000000000001', 'IMPOSICIONES', 'Imposiciones', true),
    ('d1000000-0000-0000-0000-000000000001', 'F29_IMPUESTOS', 'F29 e impuestos', true),
    ('d1000000-0000-0000-0000-000000000001', 'COMISIONES_BANCARIAS', 'Comisiones bancarias', true),
    ('d1000000-0000-0000-0000-000000000001', 'INTERESES_FINANCIEROS', 'Intereses financieros', true),
    ('d1000000-0000-0000-0000-000000000001', 'RETIROS_SOCIOS', 'Retiros de socios', true),
    ('d1000000-0000-0000-0000-000000000001', 'CAJA_CHICA', 'Caja chica', true),
    ('d1000000-0000-0000-0000-000000000001', 'DEVOLUCIONES', 'Devoluciones', true)
ON CONFLICT (company_id, code) DO UPDATE SET
    label = EXCLUDED.label,
    is_active = true;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. RPCs de listado y creación rápida de categorías
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_list_direct_expense_categories()
RETURNS TABLE (
    id uuid,
    code text,
    label text,
    is_active boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_caylo constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access(v_caylo), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT c.id, c.code, c.label, c.is_active
    FROM cuentas_por_pagar.direct_expense_categories c
    WHERE c.company_id = v_caylo
      AND c.is_active = true
    ORDER BY lower(c.label), c.code;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_list_direct_expense_categories() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_list_direct_expense_categories() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense_category(p_label text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_caylo constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_label text;
    v_label_key text;
    v_code_base text;
    v_code text;
    v_suffix integer := 2;
    v_existing cuentas_por_pagar.direct_expense_categories%ROWTYPE;
    v_inserted cuentas_por_pagar.direct_expense_categories%ROWTYPE;
BEGIN
    IF v_actor IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access(v_caylo), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    v_label := btrim(regexp_replace(coalesce(p_label, ''), '[[:space:]]+', ' ', 'g'));
    IF length(v_label) < 2 THEN
        RAISE EXCEPTION 'Ingrese un nombre de categoría de al menos 2 caracteres' USING ERRCODE = 'P0001';
    END IF;
    IF length(v_label) > 120 THEN
        RAISE EXCEPTION 'El nombre de la categoría no puede superar los 120 caracteres' USING ERRCODE = 'P0001';
    END IF;

    v_label_key := translate(lower(v_label), 'áéíóúüñ', 'aeiouun');

    PERFORM pg_advisory_xact_lock(
        hashtextextended('cxp:direct_expense_category:' || v_caylo::text || ':' || v_label_key, 0)
    );

    SELECT * INTO v_existing
    FROM cuentas_por_pagar.direct_expense_categories c
    WHERE c.company_id = v_caylo
      AND translate(lower(c.label), 'áéíóúüñ', 'aeiouun') = v_label_key
    ORDER BY c.created_at, c.id
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'id', v_existing.id,
            'code', v_existing.code,
            'label', v_existing.label,
            'is_active', v_existing.is_active,
            'created', false
        );
    END IF;

    v_code_base := upper(regexp_replace(v_label_key, '[^a-z0-9]+', '_', 'g'));
    v_code_base := btrim(v_code_base, '_');
    v_code_base := left(v_code_base, 64);
    v_code_base := btrim(v_code_base, '_');
    IF v_code_base = '' THEN
        RAISE EXCEPTION 'El nombre de la categoría debe contener letras o números' USING ERRCODE = 'P0001';
    END IF;

    PERFORM pg_advisory_xact_lock(
        hashtextextended('cxp:direct_expense_category_code:' || v_caylo::text || ':' || v_code_base, 0)
    );

    v_code := v_code_base;
    WHILE EXISTS (
        SELECT 1
        FROM cuentas_por_pagar.direct_expense_categories c
        WHERE c.company_id = v_caylo
          AND c.code = v_code
    ) LOOP
        v_code := left(v_code_base, greatest(1, 64 - length(v_suffix::text) - 1)) || '_' || v_suffix::text;
        v_suffix := v_suffix + 1;
    END LOOP;

    INSERT INTO cuentas_por_pagar.direct_expense_categories (
        company_id,
        code,
        label,
        is_active,
        created_by
    )
    VALUES (
        v_caylo,
        v_code,
        v_label,
        true,
        v_actor
    )
    RETURNING * INTO v_inserted;

    RETURN jsonb_build_object(
        'id', v_inserted.id,
        'code', v_inserted.code,
        'label', v_inserted.label,
        'is_active', v_inserted.is_active,
        'created', true
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_create_direct_expense_category(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_create_direct_expense_category(text) TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. Reemplazar constraint fijo por validación contra categorías activas
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE cuentas_por_pagar.invoices
    DROP CONSTRAINT IF EXISTS invoices_expense_category_chk;

ALTER TABLE cuentas_por_pagar.invoices
    ADD CONSTRAINT invoices_expense_category_chk
    CHECK (
        expense_category IS NULL
        OR expense_category ~ '^[A-Z0-9][A-Z0-9_]{0,79}$'
    );

CREATE OR REPLACE FUNCTION cuentas_por_pagar.validate_direct_expense_category()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.expense_category IS NULL THEN
        RETURN NEW;
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM cuentas_por_pagar.direct_expense_categories c
        WHERE c.company_id = NEW.company_id
          AND c.code = NEW.expense_category
          AND c.is_active = true
    ) THEN
        RAISE EXCEPTION 'Categoría de gasto inválida o inactiva' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.validate_direct_expense_category() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS validate_direct_expense_category ON cuentas_por_pagar.invoices;
CREATE TRIGGER validate_direct_expense_category
BEFORE INSERT OR UPDATE OF company_id, expense_category, is_direct_expense
ON cuentas_por_pagar.invoices
FOR EACH ROW
EXECUTE FUNCTION cuentas_por_pagar.validate_direct_expense_category();

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. cxp_create_direct_expense acepta cualquier categoría activa de la tabla
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense(
    p_supplier_id uuid DEFAULT NULL,
    p_concept text DEFAULT NULL,
    p_expense_category text DEFAULT NULL,
    p_document_type text DEFAULT 'SIN_DOCUMENTO',
    p_document_folio text DEFAULT NULL,
    p_issue_date date DEFAULT NULL,
    p_due_date date DEFAULT NULL,
    p_total_amount numeric DEFAULT NULL,
    p_notes text DEFAULT NULL,
    p_attachment_storage_path text DEFAULT NULL,
    p_attachment_file_name text DEFAULT NULL,
    p_attachment_mime_type text DEFAULT NULL,
    p_operation_id uuid DEFAULT NULL,
    p_confirm_unpaid boolean DEFAULT false,
    p_beneficiary_name text DEFAULT NULL,
    p_status text DEFAULT 'PENDING',
    p_payment_date date DEFAULT NULL,
    p_origin_account_id uuid DEFAULT NULL,
    p_payment_method text DEFAULT NULL,
    p_payment_operation_id uuid DEFAULT NULL,
    p_payment_reference text DEFAULT NULL,
    p_payment_bank_reference text DEFAULT NULL,
    p_payment_voucher_storage_path text DEFAULT NULL,
    p_payment_voucher_file_name text DEFAULT NULL,
    p_payment_voucher_mime_type text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar, integraciones, adquisiciones AS $$
DECLARE
    v_caylo_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_status text;
    v_concept text;
    v_category text;
    v_doc_type text;
    v_folio text;
    v_notes text;
    v_beneficiary text;
    v_rut text;
    v_total numeric(18,2);
    v_att_path text;
    v_att_name text;
    v_att_mime text;
    v_att_bucket text;
    v_payment_operation_id uuid;
    v_payment_reference text;
    v_payment_method text;
    v_existing cuentas_por_pagar.invoices%ROWTYPE;
    v_existing_payment cuentas_por_pagar.invoice_payments%ROWTYPE;
    v_inserted cuentas_por_pagar.invoices%ROWTYPE;
    v_payment_result jsonb;
    v_payment_json jsonb;
    v_module_paid numeric(18,2) := 0;
    v_balance jsonb;
BEGIN
    IF v_actor IS NULL OR cuentas_por_pagar.can_access(v_caylo_id) IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;

    IF p_operation_id IS NULL THEN
        RAISE EXCEPTION 'Se requiere un identificador de operación idempotente' USING ERRCODE = 'P0001';
    END IF;

    v_status := upper(btrim(coalesce(p_status, 'PENDING')));
    IF v_status = 'PENDIENTE' THEN
        v_status := 'PENDING';
    ELSIF v_status = 'PAGADO' THEN
        v_status := 'PAID';
    END IF;
    IF v_status NOT IN ('PENDING', 'PAID') THEN
        RAISE EXCEPTION 'Estado inicial del gasto directo inválido' USING ERRCODE = 'P0001';
    END IF;

    v_payment_operation_id := coalesce(p_payment_operation_id, p_operation_id);

    PERFORM pg_advisory_xact_lock(hashtextextended('cxp:op:' || p_operation_id::text, 0));

    -- Normalización determinística de parámetros para idempotencia y persistencia.
    v_concept := nullif(btrim(coalesce(p_concept, '')), '');
    v_category := upper(btrim(coalesce(p_expense_category, '')));
    v_doc_type := upper(btrim(coalesce(p_document_type, 'SIN_DOCUMENTO')));
    v_folio := nullif(btrim(coalesce(p_document_folio, '')), '');
    IF v_folio IS NOT NULL THEN
        v_folio := regexp_replace(v_folio, '^0+([0-9])', '\1');
    END IF;
    v_notes := nullif(btrim(coalesce(p_notes, '')), '');
    v_beneficiary := nullif(btrim(coalesce(p_beneficiary_name, '')), '');
    v_total := CASE WHEN p_total_amount IS NULL THEN NULL ELSE round(p_total_amount, 2) END;
    v_att_path := nullif(btrim(coalesce(p_attachment_storage_path, '')), '');
    v_att_name := nullif(btrim(coalesce(p_attachment_file_name, '')), '');
    v_att_mime := nullif(btrim(coalesce(p_attachment_mime_type, '')), '');
    IF v_att_path IS NOT NULL THEN
        v_att_bucket := 'cuentas-por-pagar';
    ELSE
        v_att_bucket := NULL;
        v_att_name := NULL;
        v_att_mime := NULL;
    END IF;
    v_payment_method := nullif(upper(btrim(coalesce(p_payment_method, ''))), '');
    v_payment_reference := nullif(btrim(coalesce(p_payment_reference, '')), '');

    SELECT * INTO v_existing
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_caylo_id
      AND i.direct_expense_operation_id = p_operation_id
    LIMIT 1;

    IF FOUND THEN
        IF v_existing.supplier_id IS DISTINCT FROM p_supplier_id
           OR v_existing.service_description IS DISTINCT FROM v_concept
           OR v_existing.expense_category IS DISTINCT FROM v_category
           OR v_existing.document_type IS DISTINCT FROM v_doc_type
           OR v_existing.document_folio IS DISTINCT FROM v_folio
           OR v_existing.issue_date IS DISTINCT FROM p_issue_date
           OR v_existing.due_date IS DISTINCT FROM p_due_date
           OR v_existing.total_amount IS DISTINCT FROM v_total
           OR v_existing.expense_notes IS DISTINCT FROM v_notes
           OR v_existing.attachment_storage_path IS DISTINCT FROM v_att_path
           OR v_existing.attachment_file_name IS DISTINCT FROM v_att_name
           OR v_existing.attachment_mime_type IS DISTINCT FROM v_att_mime
           OR v_existing.beneficiary_name IS DISTINCT FROM v_beneficiary
           OR coalesce(v_existing.direct_expense_initial_status, 'PENDING') <> v_status THEN
            RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
        END IF;

        IF v_status = 'PAID' THEN
            SELECT * INTO v_existing_payment
            FROM cuentas_por_pagar.invoice_payments p
            WHERE p.company_id = v_caylo_id
              AND p.operation_id = v_payment_operation_id
              AND p.invoice_id = v_existing.id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
            END IF;

            IF v_existing_payment.payment_date IS DISTINCT FROM p_payment_date
               OR v_existing_payment.amount IS DISTINCT FROM v_total
               OR v_existing_payment.reference IS DISTINCT FROM v_payment_reference
               OR v_existing_payment.origin_account_id IS DISTINCT FROM p_origin_account_id
               OR v_existing_payment.payment_method IS DISTINCT FROM v_payment_method
               OR v_existing_payment.bank_reference IS DISTINCT FROM nullif(btrim(coalesce(p_payment_bank_reference, '')), '')
               OR v_existing_payment.voucher_storage_path IS DISTINCT FROM nullif(btrim(coalesce(p_payment_voucher_storage_path, '')), '')
               OR v_existing_payment.voucher_file_name IS DISTINCT FROM nullif(btrim(coalesce(p_payment_voucher_file_name, '')), '')
               OR v_existing_payment.voucher_mime_type IS DISTINCT FROM nullif(btrim(coalesce(p_payment_voucher_mime_type, '')), '') THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros' USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM cuentas_por_pagar.invoice_payment_reversals r
                WHERE r.company_id = v_caylo_id
                  AND r.payment_id = v_existing_payment.id
            ) THEN
                RAISE EXCEPTION 'La operación corresponde a un pago que ya fue reversado; registre una nueva operación si desea pagar nuevamente'
                    USING ERRCODE = 'P0001';
            END IF;

            v_payment_json := jsonb_build_object(
                'id', v_existing_payment.id,
                'company_id', v_existing_payment.company_id,
                'invoice_id', v_existing_payment.invoice_id,
                'payment_date', v_existing_payment.payment_date,
                'amount', v_existing_payment.amount,
                'reference', v_existing_payment.reference,
                'operation_id', v_existing_payment.operation_id,
                'origin_account_id', v_existing_payment.origin_account_id,
                'payment_method', v_existing_payment.payment_method,
                'bank_reference', v_existing_payment.bank_reference,
                'voucher_storage_path', v_existing_payment.voucher_storage_path,
                'voucher_file_name', v_existing_payment.voucher_file_name,
                'created_at', v_existing_payment.created_at,
                'created_by', v_existing_payment.created_by,
                'is_reversed', false,
                'status', 'ACTIVE'
            );
        END IF;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = v_caylo_id
          AND p.invoice_id = v_existing.id;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_existing, v_module_paid);

        RETURN jsonb_build_object(
            'invoice_id', v_existing.id,
            'supplier_id', v_existing.supplier_id,
            'issuer_rut', v_existing.issuer_rut,
            'beneficiary_name', v_existing.beneficiary_name,
            'document_type', v_existing.document_type,
            'document_folio', v_existing.document_folio,
            'issue_date', v_existing.issue_date,
            'due_date', v_existing.due_date,
            'total_amount', v_existing.total_amount,
            'expense_category', v_existing.expense_category,
            'is_direct_expense', v_existing.is_direct_expense,
            'validation_status', v_existing.validation_status,
            'status', v_status,
            'idempotent_replay', true,
            'payment', v_payment_json,
            'balance', v_balance
        );
    END IF;

    IF v_status = 'PENDING' AND p_confirm_unpaid IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'Debe confirmar que el monto ingresado corresponde a una deuda pendiente de pago' USING ERRCODE = 'P0001';
    END IF;

    IF length(coalesce(v_concept, '')) < 3 OR length(v_concept) > 500 THEN
        RAISE EXCEPTION 'El concepto o descripción del gasto debe tener entre 3 y 500 caracteres' USING ERRCODE = 'P0001';
    END IF;

    IF v_category = '' OR NOT EXISTS (
        SELECT 1
        FROM cuentas_por_pagar.direct_expense_categories c
        WHERE c.company_id = v_caylo_id
          AND c.code = v_category
          AND c.is_active = true
    ) THEN
        RAISE EXCEPTION 'Categoría de gasto inválida o inactiva' USING ERRCODE = 'P0001';
    END IF;

    IF v_doc_type NOT IN ('SIN_DOCUMENTO', '33', '34', 'BOLETA', 'BOLETA_HONORARIOS', 'COMPROBANTE') THEN
        RAISE EXCEPTION 'Tipo de documento de respaldo inválido' USING ERRCODE = 'P0001';
    END IF;

    IF p_issue_date IS NULL OR NOT isfinite(p_issue_date) THEN
        RAISE EXCEPTION 'Debe ingresar una fecha de emisión válida' USING ERRCODE = 'P0001';
    END IF;

    IF p_due_date IS NOT NULL AND (NOT isfinite(p_due_date) OR p_due_date < p_issue_date) THEN
        RAISE EXCEPTION 'La fecha de vencimiento no puede ser anterior a la fecha de emisión' USING ERRCODE = 'P0001';
    END IF;

    IF p_total_amount IS NULL OR round(p_total_amount, 2) <= 0 THEN
        RAISE EXCEPTION 'El monto total en CLP debe ser mayor a 0' USING ERRCODE = 'P0001';
    END IF;

    IF v_doc_type = 'SIN_DOCUMENTO' THEN
        IF v_folio IS NOT NULL THEN
            RAISE EXCEPTION 'Un gasto sin documento de respaldo no debe registrar folio' USING ERRCODE = 'P0001';
        END IF;
        v_folio := NULL;
    ELSE
        IF v_folio IS NULL OR v_folio !~ '^[0-9]+$' THEN
            RAISE EXCEPTION 'Debe ingresar un número de documento numérico válido' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_notes IS NOT NULL AND length(v_notes) > 1000 THEN
        RAISE EXCEPTION 'Las observaciones no pueden exceder 1000 caracteres' USING ERRCODE = 'P0001';
    END IF;

    IF v_beneficiary IS NOT NULL AND length(v_beneficiary) > 200 THEN
        RAISE EXCEPTION 'El nombre del beneficiario no puede superar los 200 caracteres' USING ERRCODE = 'P0001';
    END IF;
    IF v_beneficiary IS NOT NULL AND v_doc_type <> 'SIN_DOCUMENTO' THEN
        RAISE EXCEPTION 'El beneficiario libre solo se permite en gastos directos sin factura' USING ERRCODE = 'P0001';
    END IF;

    IF p_supplier_id IS NULL THEN
        IF v_doc_type <> 'SIN_DOCUMENTO' THEN
            RAISE EXCEPTION 'Un gasto sin proveedor ni RUT solo puede registrarse como gasto directo sin factura' USING ERRCODE = 'P0001';
        END IF;
        v_rut := NULL;
    ELSE
        SELECT upper(regexp_replace(coalesce(nullif(btrim(s.rut), ''), nullif(btrim(s.rut_normalized), ''), ''), '[.[:space:]-]', '', 'g'))
        INTO v_rut
        FROM adquisiciones.suppliers s
        WHERE s.id = p_supplier_id
          AND (s.company_id IS NULL OR s.company_id = v_caylo_id)
          AND s.supplier_kind = 'REAL'
          AND coalesce(s.is_active, true) = true
          AND coalesce(s.status, 'ACTIVE') = 'ACTIVE';

        IF NOT FOUND OR v_rut !~ '^[0-9]{7,8}[0-9K]$' THEN
            RAISE EXCEPTION 'Proveedor o beneficiario inexistente, inactivo o sin RUT válido' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_status = 'PAID' THEN
        IF p_payment_date IS NULL OR NOT isfinite(p_payment_date) THEN
            RAISE EXCEPTION 'La fecha de pago es obligatoria para un gasto pagado' USING ERRCODE = 'P0001';
        END IF;
        IF p_payment_date > (now() AT TIME ZONE 'America/Santiago')::date THEN
            RAISE EXCEPTION 'La fecha efectiva del pago no puede ser futura respecto de Chile (America/Santiago)'
                USING ERRCODE = 'P0001';
        END IF;
        IF p_origin_account_id IS NULL THEN
            RAISE EXCEPTION 'Debe seleccionar una cuenta de origen para un gasto pagado' USING ERRCODE = 'P0001';
        END IF;
        IF v_payment_method IS NULL OR v_payment_method NOT IN ('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER') THEN
            RAISE EXCEPTION 'Debe seleccionar un medio de pago válido para un gasto pagado' USING ERRCODE = 'P0001';
        END IF;
        IF v_payment_reference IS NOT NULL AND length(v_payment_reference) > 500 THEN
            RAISE EXCEPTION 'La referencia u observación no puede superar los 500 caracteres' USING ERRCODE = 'P0001';
        END IF;
    ELSE
        v_payment_method := NULL;
        v_payment_reference := NULL;
    END IF;

    IF v_folio IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_rut || ':' || v_folio, 0));

        IF v_doc_type IN ('33', '34') THEN
            IF EXISTS (
                SELECT 1
                FROM integraciones.bsale_third_party_documents d
                WHERE d.company_id = v_caylo_id
                  AND d.issuer_rut_normalized = v_rut
                  AND d.code_sii = v_doc_type
                  AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_folio
                  AND coalesce(d.canceled, 0) = 0
            ) THEN
                RAISE EXCEPTION 'Este documento ya existe en Bsale; reconócelo desde la bandeja como servicio o recepción' USING ERRCODE = 'P0001';
            END IF;

            IF EXISTS (
                SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hp
                WHERE hp.company_id = v_caylo_id AND hp.issuer_rut_normalized = v_rut AND hp.document_folio = v_folio
            ) OR EXISTS (
                SELECT 1 FROM cuentas_por_pagar.historical_pending_excel_records hpe
                WHERE hpe.company_id = v_caylo_id AND hpe.issuer_rut_normalized = v_rut AND hpe.document_folio = v_folio
            ) THEN
                RAISE EXCEPTION 'Esta factura pertenece al respaldo histórico Excel y no puede ingresarse como gasto nuevo' USING ERRCODE = 'P0001';
            END IF;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM cuentas_por_pagar.invoices i
            WHERE i.company_id = v_caylo_id
              AND i.issuer_rut = v_rut
              AND i.document_folio = v_folio
              AND (
                  i.document_type = v_doc_type
                  OR (v_doc_type IN ('33', '34') AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34'))
              )
        ) THEN
            RAISE EXCEPTION 'Ya existe una obligación registrada en Cuentas por Pagar para este RUT y número de documento' USING ERRCODE = 'P0001';
        END IF;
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
        origin,
        validation_status,
        prior_payment_status,
        discrepancy_status,
        purchase_type,
        service_description,
        service_delivery_status,
        attachment_storage_bucket,
        attachment_storage_path,
        attachment_file_name,
        attachment_mime_type,
        is_direct_expense,
        expense_category,
        expense_notes,
        beneficiary_name,
        direct_expense_operation_id,
        direct_expense_initial_status
    )
    VALUES (
        v_caylo_id,
        p_supplier_id,
        v_rut,
        v_doc_type,
        v_folio,
        p_issue_date,
        p_due_date,
        v_total,
        'MANUAL',
        'VALIDATED',
        'NO_PRIOR_PAYMENTS',
        'NONE',
        'SERVICES',
        v_concept,
        'DELIVERED',
        v_att_bucket,
        v_att_path,
        v_att_name,
        v_att_mime,
        true,
        v_category,
        v_notes,
        v_beneficiary,
        p_operation_id,
        v_status
    )
    RETURNING * INTO v_inserted;

    IF v_status = 'PAID' THEN
        v_payment_result := public.cxp_register_invoice_payment(
            p_invoice_id => v_inserted.id,
            p_payment_date => p_payment_date,
            p_amount => v_total,
            p_operation_id => v_payment_operation_id,
            p_reference => v_payment_reference,
            p_bsale_document_id => NULL,
            p_origin_account_id => p_origin_account_id,
            p_payment_method => v_payment_method,
            p_bank_reference => p_payment_bank_reference,
            p_voucher_storage_path => p_payment_voucher_storage_path,
            p_voucher_file_name => p_payment_voucher_file_name,
            p_voucher_mime_type => p_payment_voucher_mime_type
        );
        v_payment_json := v_payment_result -> 'payment';
        v_balance := coalesce(v_payment_result -> 'balance', cuentas_por_pagar.compute_invoice_balance(v_inserted, v_total));
    ELSE
        v_payment_json := NULL;
        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inserted, 0);
    END IF;

    RETURN jsonb_build_object(
        'invoice_id', v_inserted.id,
        'supplier_id', v_inserted.supplier_id,
        'issuer_rut', v_inserted.issuer_rut,
        'beneficiary_name', v_inserted.beneficiary_name,
        'document_type', v_inserted.document_type,
        'document_folio', v_inserted.document_folio,
        'issue_date', v_inserted.issue_date,
        'due_date', v_inserted.due_date,
        'total_amount', v_inserted.total_amount,
        'expense_category', v_inserted.expense_category,
        'is_direct_expense', v_inserted.is_direct_expense,
        'validation_status', v_inserted.validation_status,
        'status', v_status,
        'idempotent_replay', false,
        'payment', v_payment_json,
        'balance', v_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean, text, text, date, uuid, text, uuid, text, text, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_create_direct_expense(uuid, text, text, text, text, date, date, numeric, text, text, text, text, uuid, boolean, text, text, date, uuid, text, uuid, text, text, text, text, text) TO authenticated;
