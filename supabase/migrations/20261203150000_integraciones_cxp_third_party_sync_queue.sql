-- CxP-02: Habilitar CXP_THIRD_PARTY_DOCUMENTS_SYNC en la cola persistente del coordinador Bsale
-- conservando íntegramente el contrato, columnas, retornos, permisos y comportamiento vigente.

ALTER TABLE integraciones.bsale_sync_queue
  DROP CONSTRAINT IF EXISTS chk_bsale_sync_queue_operation_kind;

ALTER TABLE integraciones.bsale_sync_queue
  ADD CONSTRAINT chk_bsale_sync_queue_operation_kind
    CHECK (operation_kind IN (
      'REPLENISHMENT_SYNC',
      'OPERATIONAL_PREP_SYNC',
      'WAREHOUSE_INCREMENTAL',
      'WAREHOUSE_OPERATIONAL',
      'WAREHOUSE_MANUAL',
      'WAREHOUSE_FULL_REFRESH',
      'CARD_SYNC',
      'INCIDENT_SYNC',
      'AUDIT_SYNC',
      'COBRANZA_SNAPSHOT',
      'CXP_THIRD_PARTY_DOCUMENTS_SYNC'
    ));

-- 1. Encolado con deduplicación atómica (Orden Nivel 1 -> Nivel 2 -> Nivel 4).
CREATE OR REPLACE FUNCTION integraciones.enqueue_bsale_sync_request_v1(
  p_company_id uuid,
  p_credential_scope text,
  p_operation_kind text,
  p_lock_name text,
  p_incompatible_lock_names text[] DEFAULT ARRAY[]::text[],
  p_resource_key text DEFAULT NULL,
  p_priority text DEFAULT 'NORMAL',
  p_priority_weight integer DEFAULT 200,
  p_ttl_seconds integer DEFAULT 600,
  p_max_attempts integer DEFAULT 3,
  p_trigger_type text DEFAULT 'MANUAL',
  p_requested_by uuid DEFAULT NULL,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_delay_seconds integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = integraciones, core, public
AS $$
DECLARE
  v_now timestamptz;
  v_scope text := NULLIF(btrim(p_credential_scope), '');
  v_op text := NULLIF(btrim(p_operation_kind), '');
  v_lock text := NULLIF(btrim(p_lock_name), '');
  v_resource text := NULLIF(btrim(p_resource_key), '');
  v_dedupe_key text;
  v_incompatible text[];
  v_available_at timestamptz;
  v_existing integraciones.bsale_sync_queue%ROWTYPE;
  v_running integraciones.bsale_sync_queue%ROWTYPE;
  v_active_lock integraciones.bsale_sync_locks%ROWTYPE;
  v_inserted integraciones.bsale_sync_queue%ROWTYPE;
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'BSALE_QUEUE_INVALID_COMPANY';
  END IF;
  IF v_scope IS NULL OR v_scope NOT LIKE 'cred:%' THEN
    RAISE EXCEPTION 'BSALE_QUEUE_INVALID_CREDENTIAL_SCOPE';
  END IF;
  IF v_lock IS NULL THEN
    RAISE EXCEPTION 'BSALE_QUEUE_INVALID_LOCK_NAME';
  END IF;
  IF v_op IS NULL OR v_op NOT IN (
    'REPLENISHMENT_SYNC',
    'OPERATIONAL_PREP_SYNC',
    'WAREHOUSE_INCREMENTAL',
    'WAREHOUSE_OPERATIONAL',
    'WAREHOUSE_MANUAL',
    'WAREHOUSE_FULL_REFRESH',
    'CARD_SYNC',
    'INCIDENT_SYNC',
    'AUDIT_SYNC',
    'COBRANZA_SNAPSHOT',
    'CXP_THIRD_PARTY_DOCUMENTS_SYNC'
  ) THEN
    RAISE EXCEPTION 'BSALE_QUEUE_FORBIDDEN_OPERATION: %', COALESCE(v_op, 'NULL');
  END IF;

  v_dedupe_key := p_company_id::text || ':' || v_op || ':' || COALESCE(v_resource, 'ALL');
  v_incompatible := COALESCE(p_incompatible_lock_names, ARRAY[]::text[]);
  IF NOT (v_lock = ANY(v_incompatible)) THEN
    v_incompatible := array_append(v_incompatible, v_lock);
  END IF;

  -- Nivel 1 -> Nivel 2: orden canónico estricto antes de tocar filas
  PERFORM pg_advisory_xact_lock(hashtextextended('bsale_sync_coord:' || v_scope, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('bsale_sync_queue_dedupe:' || v_dedupe_key, 0));

  v_now := clock_timestamp();
  v_available_at := v_now + make_interval(secs => GREATEST(COALESCE(p_delay_seconds, 0), 0));

  -- Nivel 3: verificar si la misma operación ya está ejecutándose con lease vigente en bsale_sync_locks
  SELECT l.*
    INTO v_active_lock
    FROM integraciones.bsale_sync_locks l
   WHERE l.company_id = p_company_id
     AND l.expires_at > v_now
     AND (
       (l.operation_kind = v_op AND COALESCE(l.resource_key, '') = COALESCE(v_resource, ''))
       OR (
         v_resource IS NOT NULL
         AND v_resource LIKE 'card:%'
         AND l.resource_key = v_resource
         AND v_op IN ('CARD_SYNC', 'AUDIT_SYNC', 'INCIDENT_SYNC')
         AND l.operation_kind IN ('CARD_SYNC', 'AUDIT_SYNC', 'INCIDENT_SYNC')
       )
     )
   LIMIT 1;

  -- Nivel 4: fila RUNNING con lease vigente en bsale_sync_queue (deduplicación ante carreras simultáneas en ejecución)
  SELECT *
    INTO v_running
    FROM integraciones.bsale_sync_queue q
   WHERE q.dedupe_key = v_dedupe_key
     AND q.status = 'RUNNING'
     AND q.lease_expires_at > v_now
   FOR UPDATE;

  IF FOUND THEN
    UPDATE integraciones.bsale_sync_queue q
       SET coalesced_count = q.coalesced_count + 1,
           updated_at = v_now
     WHERE q.id = v_running.id
    RETURNING * INTO v_inserted;

    RETURN jsonb_build_object(
      'enqueued', false,
      'already_running', true,
      'deduplicated', true,
      'request_id', v_inserted.id,
      'status', 'RUNNING',
      'dedupe_key', v_inserted.dedupe_key,
      'credential_scope', v_inserted.credential_scope,
      'coalesced_count', v_inserted.coalesced_count,
      'available_at', v_inserted.available_at
    );
  END IF;

  -- Si existe ejecución directa activa equivalente en bsale_sync_locks (p. ej. múltiples pestañas simultáneas desde reposo),
  -- deduplicar atómicamente sin insertar una segunda ejecución redundante en cola.
  IF v_active_lock.company_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'enqueued', false,
      'already_running', true,
      'deduplicated', true,
      'request_id', NULLIF(v_active_lock.metadata->>'queue_request_id', ''),
      'status', 'RUNNING',
      'dedupe_key', v_dedupe_key,
      'credential_scope', v_scope,
      'coalesced_count', 2,
      'available_at', v_now
    );
  END IF;

  -- Nivel 4: fila PENDING en bsale_sync_queue
  SELECT *
    INTO v_existing
    FROM integraciones.bsale_sync_queue q
   WHERE q.dedupe_key = v_dedupe_key
     AND q.status = 'PENDING'
   FOR UPDATE;

  IF FOUND THEN
    UPDATE integraciones.bsale_sync_queue q
       SET coalesced_count = q.coalesced_count + 1,
           priority_weight = GREATEST(q.priority_weight, COALESCE(p_priority_weight, 200)),
           priority = CASE
             WHEN COALESCE(p_priority_weight, 200) > q.priority_weight THEN COALESCE(p_priority, q.priority)
             ELSE q.priority
           END,
           available_at = LEAST(q.available_at, v_available_at),
           updated_at = v_now
     WHERE q.id = v_existing.id
    RETURNING * INTO v_inserted;

    RETURN jsonb_build_object(
      'enqueued', true,
      'deduplicated', true,
      'request_id', v_inserted.id,
      'status', v_inserted.status,
      'dedupe_key', v_inserted.dedupe_key,
      'credential_scope', v_inserted.credential_scope,
      'coalesced_count', v_inserted.coalesced_count,
      'available_at', v_inserted.available_at
    );
  END IF;

  INSERT INTO integraciones.bsale_sync_queue (
    company_id,
    credential_scope,
    operation_kind,
    lock_name,
    incompatible_lock_names,
    resource_key,
    dedupe_key,
    status,
    priority,
    priority_weight,
    coalesced_count,
    attempt_count,
    max_attempts,
    ttl_seconds,
    trigger_type,
    requested_by,
    payload,
    enqueued_at,
    available_at,
    updated_at
  ) VALUES (
    p_company_id,
    v_scope,
    v_op,
    v_lock,
    v_incompatible,
    v_resource,
    v_dedupe_key,
    'PENDING',
    COALESCE(p_priority, 'NORMAL'),
    COALESCE(p_priority_weight, 200),
    1,
    0,
    LEAST(10, GREATEST(1, COALESCE(p_max_attempts, 3))),
    GREATEST(1, COALESCE(p_ttl_seconds, 600)),
    COALESCE(NULLIF(btrim(p_trigger_type), ''), 'MANUAL'),
    p_requested_by,
    COALESCE(p_payload, '{}'::jsonb),
    v_now,
    v_available_at,
    v_now
  )
  RETURNING * INTO v_inserted;

  RETURN jsonb_build_object(
    'enqueued', true,
    'deduplicated', false,
    'request_id', v_inserted.id,
    'status', v_inserted.status,
    'dedupe_key', v_inserted.dedupe_key,
    'credential_scope', v_inserted.credential_scope,
    'coalesced_count', v_inserted.coalesced_count,
    'available_at', v_inserted.available_at
  );
END;
$$;

REVOKE ALL ON FUNCTION integraciones.enqueue_bsale_sync_request_v1(uuid, text, text, text, text[], text, text, integer, integer, integer, text, uuid, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION integraciones.enqueue_bsale_sync_request_v1(uuid, text, text, text, text[], text, text, integer, integer, integer, text, uuid, jsonb, integer) TO service_role;
