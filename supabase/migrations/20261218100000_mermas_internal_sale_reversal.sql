-- MERMAS: formal full reversal of internal worker sales.
-- Reverses the worker-account charge, returns stock to the same Mermas lots,
-- keeps the original sale/lines/movements untouched, and records the reversal
-- actor, reason and timestamp.

ALTER TABLE mermas.internal_sales
  ADD COLUMN IF NOT EXISTS reversed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reversed_by uuid REFERENCES portal.users(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS reversal_reason text,
  ADD COLUMN IF NOT EXISTS reversal_group_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS mermas_movements_internal_sale_reversal_uq
  ON mermas.movements(company_id, source_movement_id)
  WHERE source = 'INTERNAL_SALE_REVERSAL' AND source_movement_id IS NOT NULL;

CREATE OR REPLACE FUNCTION mermas.reverse_internal_sale(
  p_company_id uuid,
  p_user_id uuid,
  p_sale_id uuid,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_reason text := pg_catalog.btrim(pg_catalog.coalesce(p_reason, ''));
  v_sale mermas.internal_sales%ROWTYPE;
  v_charge rrhh.worker_account_charges%ROWTYPE;
  v_employee_id uuid;
  v_sale_created_at timestamptz;
  v_sale_month date;
  v_sale_id uuid := p_sale_id;
  v_group_id uuid := gen_random_uuid();
  v_orig record;
  v_movement_id uuid;
  v_returned_quantity numeric := 0;
  v_allocated_quantity numeric := 0;
  v_original_count integer := 0;
  v_movements jsonb := '[]'::jsonb;
BEGIN
  IF p_company_id IS NULL OR p_user_id IS NULL OR p_sale_id IS NULL THEN
    RAISE EXCEPTION 'Reversa de venta interna inválida';
  END IF;
  IF auth.uid() IS NOT NULL AND auth.uid() <> p_user_id THEN
    RAISE EXCEPTION 'Usuario inválido';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM portal.users u
    WHERE u.id = p_user_id AND u.is_active AND u.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'El usuario responsable no está activo';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM core.companies c
    WHERE c.id = p_company_id AND c.is_active
  ) THEN
    RAISE EXCEPTION 'La empresa no está activa';
  END IF;
  IF NOT core.has_company_access(p_user_id, p_company_id)
     OR NOT portal.is_super_usuario(p_user_id) THEN
    RAISE EXCEPTION 'Sólo SUPER_USUARIO puede revertir ventas internas de Mermas';
  END IF;
  IF v_reason = '' THEN
    RAISE EXCEPTION 'El motivo de la reversa es obligatorio';
  END IF;

  SELECT s.employee_id, s.created_at
  INTO v_employee_id, v_sale_created_at
  FROM mermas.internal_sales s
  WHERE s.id = v_sale_id AND s.company_id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venta interna no encontrada';
  END IF;

  -- Keep payment allocation/voiding and monthly-limit calculations serialized
  -- with this reversal for the same worker and month.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'mermas-worker-payment:' || p_company_id::text || ':' || v_employee_id::text, 0));
  v_sale_month := pg_catalog.date_trunc(
    'month',
    v_sale_created_at AT TIME ZONE 'America/Santiago'
  )::date;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'mermas-worker-month:' || p_company_id::text || ':' || v_employee_id::text || ':' || v_sale_month::text, 0));

  SELECT * INTO v_sale
  FROM mermas.internal_sales s
  WHERE s.id = v_sale_id AND s.company_id = p_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venta interna no encontrada';
  END IF;
  IF v_sale.status = 'REVERSED' THEN
    RAISE EXCEPTION 'La venta interna ya fue reversada';
  END IF;

  SELECT * INTO v_charge
  FROM rrhh.worker_account_charges c
  WHERE c.company_id = p_company_id
    AND c.source_type = 'MERMA'
    AND c.source_id = v_sale_id::text
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontró el cargo de cuenta corriente de la venta';
  END IF;
  IF v_charge.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'El cargo de la venta no está activo';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM mermas.worker_payment_allocations a
    JOIN mermas.worker_payments p
      ON p.id = a.payment_id
     AND p.company_id = a.company_id
    WHERE a.company_id = p_company_id
      AND p.status IN ('ACTIVE', 'APPROVED')
      AND (
        a.charge_id = v_charge.id
        OR (a.charge_id IS NULL AND a.internal_sale_id = v_sale_id)
      )
  ) THEN
    RAISE EXCEPTION 'La venta tiene pagos activos aplicados. Anula primero el pago del trabajador antes de revertir la venta';
  END IF;

  SELECT count(*)::integer
  INTO v_original_count
  FROM mermas.movements m
  WHERE m.company_id = p_company_id
    AND m.internal_sale_id = v_sale_id
    AND m.movement_type = 'VENTA_INTERNA'
    AND m.quantity < 0
    AND m.authorization_status = 'AUTORIZADA';
  IF v_original_count = 0 THEN
    RAISE EXCEPTION 'La venta no tiene movimientos de stock válidos para revertir';
  END IF;

  SELECT coalesce(sum(l.quantity), 0)
  INTO v_allocated_quantity
  FROM mermas.internal_sale_lot_allocations l
  WHERE l.company_id = p_company_id
    AND l.sale_id = v_sale_id;

  FOR v_orig IN
    SELECT m.id, m.variant_id, m.quantity, m.expiration_date, m.lot,
      m.request_id, m.internal_sale_line_id
    FROM mermas.movements m
    WHERE m.company_id = p_company_id
      AND m.internal_sale_id = v_sale_id
      AND m.movement_type = 'VENTA_INTERNA'
      AND m.quantity < 0
      AND m.authorization_status = 'AUTORIZADA'
    ORDER BY m.created_at, m.id
    FOR UPDATE
  LOOP
    INSERT INTO mermas.movements (
      company_id, movement_type, variant_id, quantity, expiration_date, lot,
      request_id, source, authorization_status, created_by, reason,
      observation, movement_group_id, internal_sale_id,
      internal_sale_line_id, source_movement_id
    ) VALUES (
      p_company_id, 'REVERSA', v_orig.variant_id, -v_orig.quantity,
      v_orig.expiration_date, v_orig.lot, v_orig.request_id,
      'INTERNAL_SALE_REVERSAL', 'AUTORIZADA', p_user_id, v_reason,
      'Reversa venta interna ' || v_sale.sale_number, v_group_id,
      v_sale_id, v_orig.internal_sale_line_id, v_orig.id
    ) RETURNING id INTO v_movement_id;

    v_returned_quantity := v_returned_quantity + (-v_orig.quantity);
    v_movements := v_movements || jsonb_build_array(jsonb_build_object(
      'original_movement_id', v_orig.id,
      'reversal_movement_id', v_movement_id,
      'variant_id', v_orig.variant_id,
      'quantity', -v_orig.quantity,
      'expiration_date', v_orig.expiration_date,
      'lot', v_orig.lot,
      'request_id', v_orig.request_id
    ));
  END LOOP;

  IF v_returned_quantity <= 0 OR v_returned_quantity <> v_allocated_quantity THEN
    RAISE EXCEPTION 'Los movimientos de la venta no coinciden con sus lotes asignados';
  END IF;

  UPDATE mermas.internal_sales
  SET status = 'REVERSED',
      reversed_at = v_now,
      reversed_by = p_user_id,
      reversal_reason = v_reason,
      reversal_group_id = v_group_id,
      updated_at = v_now
  WHERE id = v_sale_id AND company_id = p_company_id;

  UPDATE rrhh.worker_account_charges
  SET status = 'REVERSED',
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'reversal_reason', v_reason,
        'reversed_at', v_now,
        'reversed_by', p_user_id,
        'reversal_group_id', v_group_id
      )
  WHERE id = v_charge.id AND company_id = p_company_id;

  INSERT INTO portal.audit_logs(
    table_name, record_id, action, old_data, new_data, performed_by
  ) VALUES (
    'mermas.internal_sales', v_sale_id, 'MERMA_SALE_REVERSA',
    jsonb_build_object(
      'status', v_sale.status,
      'sale_number', v_sale.sale_number,
      'total_amount', v_sale.total_amount,
      'employee_id', v_sale.employee_id
    ),
    jsonb_build_object(
      'status', 'REVERSED',
      'sale_number', v_sale.sale_number,
      'total_amount', v_sale.total_amount,
      'employee_id', v_sale.employee_id,
      'reversed_at', v_now,
      'reversed_by', p_user_id,
      'reversal_reason', v_reason,
      'reversal_group_id', v_group_id,
      'charge_id', v_charge.id,
      'returned_quantity', v_returned_quantity,
      'reversal_movements', v_movements
    ),
    p_user_id
  );

  RETURN jsonb_build_object(
    'sale_id', v_sale_id,
    'sale_number', v_sale.sale_number,
    'employee_id', v_sale.employee_id,
    'employee_name', v_sale.employee_name_snapshot,
    'total_amount', v_sale.total_amount,
    'status', 'REVERSED',
    'reversed_at', v_now,
    'reversal_reason', v_reason,
    'reversal_group_id', v_group_id,
    'charge_id', v_charge.id,
    'returned_quantity', v_returned_quantity,
    'movements', v_movements
  );
END;
$$;

REVOKE ALL ON FUNCTION mermas.reverse_internal_sale(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION mermas.reverse_internal_sale(uuid, uuid, uuid, text)
  TO service_role;

-- Expose reversal metadata on worker-account charges so the account detail can
-- show why/when a Mermas sale was reversed without extra queries.
CREATE OR REPLACE FUNCTION mermas.get_worker_account_detail_v2(
  p_company_id uuid, p_user_id uuid, p_employee_id uuid
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, portal, rrhh, integraciones, mermas
AS $$
DECLARE
  v_employee rrhh.employees%ROWTYPE;
  v_summary jsonb;
  v_charges jsonb;
  v_payments jsonb;
  v_movements jsonb;
BEGIN
  IF p_company_id IS NULL OR p_user_id IS NULL OR p_employee_id IS NULL
     OR NOT core.has_company_access(p_user_id, p_company_id)
     OR NOT core.has_permission_for_company(p_user_id, p_company_id, 'logistica.mermas.account.view') THEN
    RAISE EXCEPTION 'No autorizado para consultar cuenta corriente';
  END IF;
  SELECT e.* INTO v_employee FROM rrhh.employees e
  WHERE e.id = p_employee_id AND (EXISTS (SELECT 1 FROM rrhh.worker_account_charges c WHERE c.company_id = p_company_id AND c.employee_id = e.id)
    OR EXISTS (SELECT 1 FROM mermas.worker_payments p WHERE p.company_id = p_company_id AND p.employee_id = e.id));
  IF NOT FOUND THEN RAISE EXCEPTION 'Trabajador no encontrado'; END IF;

  WITH charge_balances AS (
    SELECT c.id, c.source_type, c.source_id, c.document_type, c.document_number, c.document_date,
      c.created_at, c.amount AS original_amount, c.status, c.metadata,
      CASE WHEN c.source_type = 'BSALE_BOLETA' THEN coalesce((SELECT sum(abs(nc.amount)) FROM rrhh.worker_account_charges nc
        WHERE nc.company_id = p_company_id AND nc.source_type = 'BSALE_NOTA_CREDITO'
          AND nc.reversal_of_charge_id = c.id AND nc.status = 'ACTIVE'), 0) ELSE 0 END::numeric AS credit_note_amount,
      coalesce(sum(a.amount) FILTER (WHERE p.status = 'ACTIVE'), 0)::numeric AS active_paid_amount
    FROM rrhh.worker_account_charges c
    LEFT JOIN mermas.worker_payment_allocations a ON a.company_id = p_company_id AND a.charge_id = c.id
    LEFT JOIN mermas.worker_payments p ON p.id = a.payment_id AND p.company_id = p_company_id
    WHERE c.company_id = p_company_id AND c.employee_id = p_employee_id
      AND c.source_type IN ('MERMA', 'BSALE_BOLETA')
    GROUP BY c.id, c.source_type, c.source_id, c.document_type, c.document_number, c.document_date, c.created_at, c.amount, c.status, c.metadata
  )
  SELECT jsonb_build_object(
    'total_original_charges', coalesce(sum(original_amount) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0), 0),
    'approved_payments', (SELECT coalesce(sum(amount), 0) FROM mermas.worker_payments WHERE company_id = p_company_id AND employee_id = p_employee_id AND status = 'ACTIVE'),
    'pending_review_payments', 0,
    'official_balance', coalesce(sum(greatest(original_amount - credit_note_amount - active_paid_amount, 0)) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0), 0),
    'projected_balance', coalesce(sum(greatest(original_amount - credit_note_amount - active_paid_amount, 0)) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0), 0),
    'merma_original', coalesce(sum(original_amount) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0 AND source_type = 'MERMA'), 0),
    'merma_balance', coalesce(sum(greatest(original_amount - active_paid_amount, 0)) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0 AND source_type = 'MERMA'), 0),
    'bsale_boleta_original', coalesce(sum(original_amount) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0 AND source_type = 'BSALE_BOLETA'), 0),
    'bsale_boleta_balance', coalesce(sum(greatest(original_amount - credit_note_amount - active_paid_amount, 0)) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0 AND source_type = 'BSALE_BOLETA'), 0),
    'charge_count', count(*) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0),
    'open_charge_count', count(*) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0 AND greatest(original_amount - credit_note_amount - active_paid_amount, 0) > 0),
    'paid_charge_count', count(*) FILTER (WHERE status = 'ACTIVE' AND original_amount > 0 AND greatest(original_amount - credit_note_amount - active_paid_amount, 0) = 0)
  ) INTO v_summary FROM charge_balances;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'charge_id', c.id, 'source_type', c.source_type,
    'source_label', CASE c.source_type WHEN 'MERMA' THEN 'Venta Mermas' WHEN 'BSALE_BOLETA' THEN 'Boleta Bsale' ELSE c.source_type END,
    'source_id', c.source_id, 'document_type', c.document_type, 'document_number', c.document_number,
    'document_date', c.document_date, 'original_amount', c.original_amount,
    'credit_note_amount', c.credit_note_amount, 'approved_paid_amount', c.active_paid_amount,
    'outstanding_amount', CASE WHEN c.status = 'ACTIVE' AND c.original_amount > 0 THEN greatest(c.original_amount - c.credit_note_amount - c.active_paid_amount, 0) ELSE 0 END,
    'status', c.status,
    'reversed_at', c.metadata->>'reversed_at',
    'reversal_reason', c.metadata->>'reversal_reason',
    'items', CASE WHEN c.source_type = 'MERMA' THEN coalesce((SELECT jsonb_agg(jsonb_build_object('bsale_variant_id', l.bsale_variant_id, 'sku', l.sku_snapshot, 'product_name', l.product_name_snapshot, 'quantity', l.quantity, 'unit_price', l.worker_unit_price_snapshot, 'line_total', l.line_total) ORDER BY l.created_at, l.id) FROM mermas.internal_sale_lines l WHERE l.company_id = p_company_id AND l.sale_id::text = c.source_id), '[]'::jsonb)
      WHEN c.source_type = 'BSALE_BOLETA' THEN coalesce((SELECT jsonb_agg(jsonb_build_object('bsale_variant_id', d.variant_id, 'variant_id', d.variant_id, 'sku', coalesce(v.code, d.variant_code), 'variant_code', coalesce(v.code, d.variant_code), 'product_name', coalesce(bp.name, d.variant_description, v.description, 'Producto Bsale'), 'variant_description', d.variant_description, 'quantity', d.quantity, 'unit_price', d.total_unit_value, 'line_total', d.total_amount) ORDER BY d.line_number, d.id) FROM integraciones.bsale_document_details d LEFT JOIN integraciones.bsale_variants v ON v.company_id = d.company_id AND v.bsale_id = d.variant_id LEFT JOIN integraciones.bsale_products bp ON bp.company_id = d.company_id AND bp.bsale_id = v.bsale_product_id WHERE d.company_id = p_company_id AND d.bsale_document_id::text = c.source_id), '[]'::jsonb)
      ELSE '[]'::jsonb END,
    'allocations', coalesce((SELECT jsonb_agg(jsonb_build_object('payment_id', p.id, 'payment_number', p.payment_number, 'payment_date', p.submitted_at, 'amount', a.amount) ORDER BY p.submitted_at, p.id)
      FROM mermas.worker_payment_allocations a JOIN mermas.worker_payments p ON p.id = a.payment_id
      WHERE a.company_id = p_company_id AND p.company_id = p_company_id AND a.charge_id = c.id AND p.status = 'ACTIVE'), '[]'::jsonb)
  ) ORDER BY coalesce(c.document_date, c.created_at), c.id), '[]'::jsonb) INTO v_charges
  FROM (
    SELECT c.id, c.source_type, c.source_id, c.document_type, c.document_number, c.document_date,
      c.created_at, c.amount AS original_amount, c.status, c.metadata,
      CASE WHEN c.source_type = 'BSALE_BOLETA' THEN coalesce((SELECT sum(abs(nc.amount)) FROM rrhh.worker_account_charges nc
        WHERE nc.company_id = p_company_id AND nc.source_type = 'BSALE_NOTA_CREDITO'
          AND nc.reversal_of_charge_id = c.id AND nc.status = 'ACTIVE'), 0) ELSE 0 END::numeric AS credit_note_amount,
      coalesce(sum(a.amount) FILTER (WHERE p.status = 'ACTIVE'), 0)::numeric AS active_paid_amount
    FROM rrhh.worker_account_charges c
    LEFT JOIN mermas.worker_payment_allocations a ON a.company_id = p_company_id AND a.charge_id = c.id
    LEFT JOIN mermas.worker_payments p ON p.id = a.payment_id AND p.company_id = p_company_id
    WHERE c.company_id = p_company_id AND c.employee_id = p_employee_id
      AND c.source_type IN ('MERMA', 'BSALE_BOLETA')
    GROUP BY c.id, c.source_type, c.source_id, c.document_type, c.document_number, c.document_date, c.created_at, c.amount, c.status, c.metadata
  ) c;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'payment_id', p.id, 'payment_number', p.payment_number, 'amount', p.amount, 'status', p.status,
    'submitted_at', p.submitted_at, 'reviewed_at', p.reviewed_at,
    'voided_by', p.voided_by, 'voided_at', p.voided_at, 'void_reason', p.void_reason,
    'allocations', coalesce((SELECT jsonb_agg(jsonb_build_object('charge_id', c.id, 'source_type', c.source_type, 'document_number', c.document_number, 'amount', a.amount) ORDER BY c.document_date, c.id)
      FROM mermas.worker_payment_allocations a JOIN rrhh.worker_account_charges c ON c.id = a.charge_id
      WHERE a.company_id = p_company_id AND c.company_id = p_company_id AND a.payment_id = p.id AND p.status = 'ACTIVE'), '[]'::jsonb)
  ) ORDER BY p.submitted_at, p.id), '[]'::jsonb) INTO v_payments
  FROM mermas.worker_payments p WHERE p.company_id = p_company_id AND p.employee_id = p_employee_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'movement_type', movement_type, 'charge_id', charge_id, 'reversal_of_charge_id', reversal_of_charge_id, 'payment_id', payment_id,
    'source_type', source_type, 'reference_number', reference_number, 'amount', amount,
    'status', status, 'occurred_at', occurred_at, 'voided_at', voided_at, 'void_reason', void_reason
  ) ORDER BY occurred_at, reference_number, coalesce(charge_id, payment_id)), '[]'::jsonb) INTO v_movements
  FROM (
    SELECT CASE WHEN c.source_type = 'BSALE_NOTA_CREDITO' THEN 'ADJUSTMENT' ELSE 'CHARGE' END::text AS movement_type,
      c.id AS charge_id, c.reversal_of_charge_id, NULL::uuid AS payment_id, c.source_type,
      coalesce(c.document_number, c.source_id) AS reference_number, c.amount, c.status,
      coalesce(c.document_date, c.created_at) AS occurred_at, NULL::timestamptz AS voided_at, NULL::text AS void_reason
    FROM rrhh.worker_account_charges c
    WHERE c.company_id = p_company_id AND c.employee_id = p_employee_id
      AND (c.source_type IN ('MERMA', 'BSALE_BOLETA') OR c.source_type = 'BSALE_NOTA_CREDITO')
    UNION ALL
    SELECT 'PAYMENT', NULL, NULL, p.id, NULL, coalesce(p.payment_number, 'Pago sin correlativo'), p.amount,
      p.status, p.submitted_at, p.voided_at, p.void_reason
    FROM mermas.worker_payments p WHERE p.company_id = p_company_id AND p.employee_id = p_employee_id
  ) movements;

  RETURN jsonb_build_object(
    'employee', jsonb_build_object('id', v_employee.id, 'name', pg_catalog.btrim(pg_catalog.concat_ws(' ', v_employee.nombres, v_employee.apellido_paterno, v_employee.apellido_materno)), 'rut', v_employee.rut, 'status', v_employee.estado),
    'summary', v_summary, 'charges', v_charges, 'payments', v_payments, 'movements', v_movements
  );
END;
$$;

REVOKE ALL ON FUNCTION mermas.get_worker_accounts_v2(uuid, uuid, text),
  mermas.get_worker_account_detail_v2(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION mermas.get_worker_accounts_v2(uuid, uuid, text),
  mermas.get_worker_account_detail_v2(uuid, uuid, uuid)
  TO service_role;
