-- REV-01 / REV-01A / REV-02A: Reversión administrativa controlada de Nota de Venta desde AUDITED hacia PENDING_ROUTE_PREP.
-- Conserva auditorías completadas y versiones comerciales, desactiva verificaciones vigentes,
-- regulariza atópicamente intentos con rechazo definitivo verificable de Bsale a FAILED_TERMINAL sin borrar historial,
-- reinicia preparación y bloquea en presencia de facturas o intentos activos/inciertos.

BEGIN;

CREATE OR REPLACE FUNCTION logistica.revert_audited_sales_order_to_pending(
  p_company_id uuid,
  p_card_id uuid,
  p_reason text,
  p_operation_id uuid DEFAULT NULL,
  p_actor_id uuid DEFAULT NULL,
  p_bsale_verification jsonb DEFAULT '{}'::jsonb,
  p_regularize_attempt_ids uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, portal, logistica, integraciones
AS $$
DECLARE
  v_actor uuid;
  v_reason text;
  v_automation_key text;
  v_card logistica.sales_order_preparation_cards%ROWTYPE;
  v_open_audits integer := 0;
  v_completed_audits integer := 0;
  v_invoice_links integer := 0;
  v_attempt record;
  v_regularized_attempts integer := 0;
  v_terminal_attempts integer := 0;
  v_deactivated_verifications integer := 0;
  v_reset_lines integer := 0;
  v_existing_movement record;
  v_regularize_ids uuid[] := COALESCE(p_regularize_attempt_ids, ARRAY[]::uuid[]);
BEGIN
  IF p_company_id IS NULL OR p_card_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS: company_id y card_id son obligatorios.'
      USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(btrim(p_reason), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'REASON_REQUIRED: Debe indicar un motivo obligatorio para revertir la Nota de Venta auditada.'
      USING ERRCODE = '22023';
  END IF;

  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN_DIRECT_RPC: Esta operación sólo puede invocarse desde la capa servidor autorizada.'
      USING ERRCODE = '42501';
  END IF;

  v_actor := p_actor_id;

  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Identidad del actor requerida.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM portal.users u
     WHERE u.id = v_actor
       AND u.is_active = true
       AND u.deleted_at IS NULL
  ) OR NOT portal.is_super_usuario(v_actor) THEN
    RAISE EXCEPTION 'FORBIDDEN_SUPER_USER_REQUIRED: Sólo un SUPER_USUARIO activo puede revertir una NV auditada.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT core.has_company_access(v_actor, p_company_id) THEN
    RAISE EXCEPTION 'COMPANY_ACCESS_DENIED: El usuario no tiene acceso a la empresa.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM core.companies c
     WHERE c.id = p_company_id
       AND c.is_active = true
  ) THEN
    RAISE EXCEPTION 'COMPANY_NOT_ACTIVE: La empresa no está activa.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Bloqueo exclusivo de la tarjeta y locks de asesoría compatibles con facturación
  SELECT *
    INTO v_card
    FROM logistica.sales_order_preparation_cards c
   WHERE c.id = p_card_id
     AND c.company_id = p_company_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CARD_NOT_FOUND: No se encontró la tarjeta para la empresa indicada.'
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_company_id::text || ':card:' || p_card_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_company_id::text || ':token:' || COALESCE(v_card.canonical_bsale_token, ''), 0));

  v_automation_key := CASE
    WHEN p_operation_id IS NOT NULL THEN 'ADMIN_REVERT_AUDITED:' || p_operation_id::text
    ELSE NULL
  END;

  IF v_automation_key IS NOT NULL THEN
    SELECT m.id, m.from_status, m.to_status, m.created_at
      INTO v_existing_movement
      FROM logistica.sales_order_preparation_movements m
     WHERE m.company_id = p_company_id
       AND m.card_id = p_card_id
       AND m.automation_key = v_automation_key
     LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'ok', true,
        'idempotent_replay', true,
        'card_id', p_card_id,
        'company_id', p_company_id,
        'status', v_card.status,
        'movement_id', v_existing_movement.id
      );
    END IF;
  END IF;

  IF v_card.status IS DISTINCT FROM 'AUDITED' THEN
    RAISE EXCEPTION 'CARD_NOT_AUDITED: Sólo se pueden revertir tarjetas en estado AUDITED (estado actual: %).', v_card.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_card.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'CARD_CLOSED: La tarjeta ya registra cierre y no puede revertirse.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) FILTER (WHERE a.status = 'OPEN'),
         count(*) FILTER (WHERE a.status = 'COMPLETED')
    INTO v_open_audits, v_completed_audits
    FROM logistica.sales_order_audits a
   WHERE a.company_id = p_company_id
     AND a.card_id = p_card_id;

  IF v_open_audits > 0 THEN
    RAISE EXCEPTION 'OPEN_AUDIT_EXISTS: La tarjeta tiene auditorías abiertas.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Validación de facturas emitidas en espejo local
  SELECT count(*)
    INTO v_invoice_links
    FROM integraciones.bsale_invoice_sales_order_links l
    JOIN integraciones.bsale_documents inv
      ON inv.company_id = l.company_id
     AND inv.bsale_id = l.invoice_bsale_id
     AND inv.document_type_id = 5
   WHERE l.company_id = p_company_id
     AND l.sales_order_bsale_id IN (v_card.bsale_nv_id, v_card.current_bsale_nv_id)
     AND inv.state = 0;

  IF v_invoice_links > 0 THEN
    RAISE EXCEPTION 'INVOICE_ALREADY_LINKED: La Nota de Venta ya posee una factura emitida vinculada.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Validación estructural de evidencia Bsale en vivo (impide omitir verificación servidor)
  IF p_bsale_verification IS NULL
     OR jsonb_typeof(p_bsale_verification) <> 'object'
     OR COALESCE((p_bsale_verification->>'issuedInvoiceDetected')::boolean, true) IS DISTINCT FROM false
     OR NULLIF(btrim(COALESCE(p_bsale_verification->>'checkedAt', '')), '') IS NULL
     OR jsonb_typeof(p_bsale_verification->'checkedNvIds') <> 'array'
     OR NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements_text(p_bsale_verification->'checkedNvIds') AS x(val)
        WHERE x.val = v_card.bsale_nv_id::text
     )
     OR (
       v_card.current_bsale_nv_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM jsonb_array_elements_text(p_bsale_verification->'checkedNvIds') AS x(val)
          WHERE x.val = v_card.current_bsale_nv_id::text
       )
     ) THEN
    RAISE EXCEPTION 'BSALE_VERIFICATION_REQUIRED: Evidencia de verificación en vivo de Bsale incompleta o inválida.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Validación y regularización atómica de intentos de facturación.
  -- Se usa FOR UPDATE NOWAIT únicamente sobre los candidatos para evitar deadlock AB-BA con confirm/reconcile.
  FOR v_attempt IN
    SELECT a.id, a.status, a.bsale_invoice_id, a.bsale_invoice_number, a.confirmed_at, a.last_error
      FROM logistica.sales_order_invoice_attempts a
     WHERE a.company_id = p_company_id
       AND (
         a.card_id = p_card_id
         OR (v_card.canonical_bsale_token IS NOT NULL AND a.canonical_bsale_token = v_card.canonical_bsale_token)
       )
     ORDER BY a.created_at DESC
     FOR UPDATE NOWAIT
  LOOP
    IF v_attempt.status = 'CONFIRMED'
       OR v_attempt.bsale_invoice_id IS NOT NULL
       OR v_attempt.bsale_invoice_number IS NOT NULL
       OR v_attempt.confirmed_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVOICE_ALREADY_CONFIRMED: Existe un intento de facturación confirmado o con folio/ID de factura asignado.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_attempt.status IN ('FAILED_TERMINAL', 'CANCELLED') THEN
      v_terminal_attempts := v_terminal_attempts + 1;
      CONTINUE;
    END IF;

    IF v_attempt.status IN ('UNKNOWN', 'RECONCILIATION_REQUIRED')
       AND v_attempt.id = ANY(v_regularize_ids)
       AND COALESCE(v_attempt.last_error, '') ~* 'http_status=400'
       AND COALESCE(v_attempt.last_error, '') ~* 'doc_001'
       AND COALESCE(v_attempt.last_error, '') ~* 'document amount is less than the minimum allowed' THEN
      UPDATE logistica.sales_order_invoice_attempts
         SET status = 'FAILED_TERMINAL',
             last_reconciliation_at = now(),
             updated_at = now(),
             payload_history = COALESCE(payload_history, '[]'::jsonb) || jsonb_build_array(
               jsonb_build_object(
                 'phase', 'ADMIN_REVERT_REGULARIZATION',
                 'previous_status', v_attempt.status,
                 'new_status', 'FAILED_TERMINAL',
                 'reason', v_reason,
                 'actor_id', v_actor,
                 'bsale_live_verification', COALESCE(p_bsale_verification, '{}'::jsonb),
                 'regularized_at', now()
               )
             )
       WHERE company_id = p_company_id
         AND id = v_attempt.id;

      v_regularized_attempts := v_regularized_attempts + 1;
      v_terminal_attempts := v_terminal_attempts + 1;
      CONTINUE;
    END IF;

    RAISE EXCEPTION 'INVOICE_ATTEMPT_ACTIVE_OR_UNCERTAIN: Existe un intento de facturación en estado % que debe conciliarse o regularizarse antes de revertir.', v_attempt.status
      USING ERRCODE = 'P0001';
  END LOOP;

  -- Desactivar verificaciones comerciales vigentes sin eliminar historial
  UPDATE logistica.sales_order_audit_commercial_verifications
     SET is_current = false
   WHERE company_id = p_company_id
     AND card_id = p_card_id
     AND is_current = true;
  GET DIAGNOSTICS v_deactivated_verifications = ROW_COUNT;

  -- Reiniciar líneas activas de preparación
  UPDATE logistica.sales_order_preparation_lines
     SET prepared_quantity = NULL,
         line_status = 'PENDING',
         excluded_from_dispatch = false,
         confirmed_by = NULL,
         confirmed_at = NULL,
         updated_at = now()
   WHERE company_id = p_company_id
     AND card_id = p_card_id
     AND retired_at IS NULL;
  GET DIAGNOSTICS v_reset_lines = ROW_COUNT;

  -- Devolver tarjeta a PENDING_ROUTE_PREP limpiando asignación y lock exclusivo
  UPDATE logistica.sales_order_preparation_cards
     SET status = 'PENDING_ROUTE_PREP',
         assigned_user_id = NULL,
         locked_by_user_id = NULL,
         locked_at = NULL,
         last_moved_by = v_actor,
         last_moved_at = now(),
         updated_at = now()
   WHERE company_id = p_company_id
     AND id = p_card_id
     AND status = 'AUDITED';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CARD_UPDATE_FAILED: No se pudo actualizar la tarjeta a PENDING_ROUTE_PREP.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Validar compatibilidad con la materialización de snapshot comercial vigente
  PERFORM logistica.materialize_sales_order_preparation_snapshot(p_company_id, p_card_id);

  -- Registrar movimiento administrativo y trazabilidad completa
  INSERT INTO logistica.sales_order_preparation_movements (
    company_id,
    card_id,
    from_status,
    to_status,
    moved_by,
    movement_source,
    pin_validated,
    observation,
    metadata,
    automation_key
  ) VALUES (
    p_company_id,
    p_card_id,
    'AUDITED',
    'PENDING_ROUTE_PREP',
    v_actor,
    'ADMIN',
    false,
    v_reason,
    jsonb_build_object(
      'action', 'ADMIN_REVERT_AUDITED_TO_PENDING',
      'reason', v_reason,
      'previous_status', 'AUDITED',
      'target_status', 'PENDING_ROUTE_PREP',
      'bsale_nv_id', v_card.bsale_nv_id,
      'current_bsale_nv_id', v_card.current_bsale_nv_id,
      'canonical_bsale_token', v_card.canonical_bsale_token,
      'completed_audits_preserved', v_completed_audits,
      'deactivated_verifications', v_deactivated_verifications,
      'reset_lines_count', v_reset_lines,
      'terminal_attempts_count', v_terminal_attempts,
      'regularized_attempts_count', v_regularized_attempts,
      'regularized_attempt_ids', to_jsonb(v_regularize_ids),
      'bsale_live_verification', COALESCE(p_bsale_verification, '{}'::jsonb),
      'authorized_by', v_actor,
      'reverted_at', now()
    ),
    v_automation_key
  );

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'card_id', p_card_id,
    'company_id', p_company_id,
    'previous_status', 'AUDITED',
    'status', 'PENDING_ROUTE_PREP',
    'completed_audits_preserved', v_completed_audits,
    'deactivated_verifications', v_deactivated_verifications,
    'reset_lines_count', v_reset_lines,
    'terminal_attempts_count', v_terminal_attempts,
    'regularized_attempts_count', v_regularized_attempts
  );
END;
$$;

REVOKE ALL ON FUNCTION logistica.revert_audited_sales_order_to_pending(uuid, uuid, text, uuid, uuid, jsonb, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.revert_audited_sales_order_to_pending(uuid, uuid, text, uuid, uuid, jsonb, uuid[]) TO service_role;

COMMIT;
