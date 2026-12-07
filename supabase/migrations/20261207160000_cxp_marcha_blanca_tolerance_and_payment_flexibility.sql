-- CxP-10.3: Flexibilización de pagos durante marcha blanca
-- 1) Amplía la tolerancia monetaria central de $500 a $30.000 CLP inclusive (manteniendo CxP-05 desactivada).
-- 2) Permite que cxp_register_grouped_payment incorpore/habilite excepciones históricas pendientes de Excel
--    incluso cuando ya exista un borrador PENDING en cuentas_por_pagar.invoices por discrepancia de Bodega.

ALTER TABLE cuentas_por_pagar.auto_recognition_settings
    ALTER COLUMN monetary_tolerance_clp SET DEFAULT 30000;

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
    30000.00
)
ON CONFLICT (company_id) DO UPDATE
SET
    monetary_tolerance_clp = 30000.00,
    updated_at = now();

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

        -- CxP-10.3: Si la obligación está en PENDING pero corresponde a una excepción histórica pendiente de Excel,
        -- habilitarla automáticamente sin exigir regularización previa.
        IF v_invoice.validation_status <> 'VALIDATED' AND v_bsale_id IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1
                FROM public.cxp_historical_pending_excel_sii_matches() hp
                WHERE hp.sii_document_id = v_bsale_id
                  AND hp.sii_match_status = 'EXACT'
                  AND hp.sii_matches = 1
                  AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
                  AND hp.pending_balance_clp > 0
            ) INTO v_is_excel_pending;

            IF v_is_excel_pending THEN
                v_inc_res := public.cxp_enable_historical_pending_invoice(v_bsale_id);
                SELECT * INTO v_invoice
                FROM cuentas_por_pagar.invoices
                WHERE id = v_inv_id
                  AND company_id = v_company_id
                FOR UPDATE;
            END IF;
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

NOTIFY pgrst, 'reload schema';
