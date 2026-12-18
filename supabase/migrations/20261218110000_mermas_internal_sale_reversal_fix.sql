-- MERMAS: fix reversal RPC declaration (COALESCE is SQL syntax, not a pg_catalog function).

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
  v_reason text := pg_catalog.btrim(coalesce(p_reason, ''));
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
