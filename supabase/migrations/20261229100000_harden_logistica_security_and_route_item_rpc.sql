-- Fase 2 de blindaje de seguridad para logistica.*, core.has_company_access,
-- storage.objects (bucket recepciones) y RPC SECURITY DEFINER para la
-- actualización de route_guide_items.customer_bsale_id desde rendicion-rutas.
--
-- Reglas aplicadas:
--   * No se activa FORCE ROW LEVEL SECURITY en ninguna tabla de logistica.*.
--   * core.has_company_access no filtra por core.companies.is_active; solo
--     exige usuario activo (portal.users.is_active = true AND deleted_at IS NULL).
--   * No se modifican políticas SELECT de sales_order_preparation_*.
--   * No se toca RRHH, Mermas, Inventarios, versionado ni sesión.
--
-- Orden zero-downtime:
--   1. Endurecer funciones compartidas y crear la nueva RPC.
--   2. Otorgar EXECUTE explícito y luego revocar PUBLIC/anon en logistica.*.
--   3. Fijar search_path en funciones sin proconfig.
--   4. Habilitar RLS y ajustar políticas/privilegios de tablas.
--   5. Endurecer políticas del bucket recepciones.
--   (La revocación de UPDATE directo en route_guide_items se aplica en una
--    migración posterior, tras desplegar el código que usa la nueva RPC.)

-- ============================================================================
-- 1. core.has_company_access: exigir usuario activo y no eliminado
-- ============================================================================
CREATE OR REPLACE FUNCTION core.has_company_access(p_user_id uuid, p_company_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog'
AS $function$
    SELECT EXISTS (
        SELECT 1
        FROM core.user_company_access uca
        JOIN portal.users u ON u.id = uca.user_id
        WHERE uca.user_id = p_user_id
          AND uca.company_id = p_company_id
          AND uca.is_active = true
          AND u.is_active = true
          AND u.deleted_at IS NULL
    );
$function$;

-- ============================================================================
-- 2. Esquemas y funciones compartidas
-- ============================================================================
REVOKE CREATE ON SCHEMA adquisiciones FROM authenticated;
REVOKE USAGE ON SCHEMA logistica FROM anon;

ALTER FUNCTION portal.has_permission(character varying)
  SET search_path = pg_catalog, portal;
ALTER FUNCTION portal.user_has_permission(uuid, character varying)
  SET search_path = pg_catalog, portal;

-- ============================================================================
-- 3. Nueva RPC para rendicion-rutas (route_guide_items.customer_bsale_id)
-- ============================================================================
CREATE OR REPLACE FUNCTION logistica.update_route_guide_item_customer_bsale_id_v1(
  p_route_guide_item_id uuid,
  p_customer_bsale_id bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, logistica, core, portal
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_company_id uuid;
  v_current_customer bigint;
  v_updated integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'No autorizado' USING ERRCODE = '42501';
  END IF;

  IF p_route_guide_item_id IS NULL OR p_customer_bsale_id IS NULL THEN
    RAISE EXCEPTION 'Parámetros inválidos' USING ERRCODE = '22023';
  END IF;

  SELECT rgi.company_id, rgi.customer_bsale_id
    INTO v_company_id, v_current_customer
  FROM logistica.route_guide_items rgi
  WHERE rgi.id = p_route_guide_item_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ítem de guía no encontrado' USING ERRCODE = 'P0002';
  END IF;

  IF NOT core.has_company_access(v_uid, v_company_id) THEN
    RAISE EXCEPTION 'Sin acceso a la empresa del ítem' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    portal.user_has_permission(v_uid, 'adquisiciones.route_settlements.update')
    OR portal.has_permission('system.admin')
  ) THEN
    RAISE EXCEPTION 'Sin permiso para actualizar la identidad del cliente' USING ERRCODE = '42501';
  END IF;

  IF v_current_customer IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'updated', false
    );
  END IF;

  UPDATE logistica.route_guide_items
     SET customer_bsale_id = p_customer_bsale_id
   WHERE id = p_route_guide_item_id
     AND company_id = v_company_id
     AND customer_bsale_id IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'updated', v_updated > 0
  );
END;
$function$;

REVOKE ALL ON FUNCTION logistica.update_route_guide_item_customer_bsale_id_v1(uuid, bigint)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION logistica.update_route_guide_item_customer_bsale_id_v1(uuid, bigint)
  TO authenticated, service_role;

-- ============================================================================
-- 4. Funciones logistica.*: grants explícitos primero, luego REVOKE PUBLIC/anon
--    y search_path en las 16 funciones sin proconfig.
-- ============================================================================

-- 4.1 Grants explícitos faltantes verificados contra src/ (cliente authenticated
--     y cliente service_role). Los grants explícitos existentes se conservan.
GRANT EXECUTE ON FUNCTION logistica.preview_sales_order_preparation_candidates(uuid, date, date)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.preview_next_route_candidates(uuid)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.normalize_city(uuid, text)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.get_next_dispatch_route_context(uuid)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.preview_next_route_candidates_with_min_generation_date(uuid, timestamp with time zone)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.sync_next_route_preparation_cards(uuid, uuid, boolean, text)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.preview_sales_order_route_candidates(uuid, date, date, date, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION logistica.sync_sales_order_preparation_cards(uuid, date, date, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION logistica.sync_sales_order_preparation_cards_for_route(uuid, date, date, date, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION logistica.materialize_next_route_preparation_cards(uuid, text)
  TO service_role;

-- 4.2 Revocar EXECUTE de PUBLIC y anon sobre todas las funciones de logistica.*
DO $mig$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS fn
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'logistica'
      AND p.prokind = 'f'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', r.fn);
  END LOOP;
END;
$mig$;

-- 4.3 search_path explícito en las 16 funciones de logistica.* sin proconfig.
--     Todos sus cuerpos usan referencias calificadas por esquema y built-ins
--     de pg_catalog, por lo que pg_catalog, pg_temp es suficiente y seguro.
ALTER FUNCTION logistica.cancel_preparation_card_on_nv_cancellation()
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.create_delivery_route_inline_unchecked(uuid, text, uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.create_purchase_receipt_db(uuid, uuid, text, uuid, text, jsonb, uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.create_route_person_inline_unchecked(uuid, text, text, uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.create_route_vehicle_inline_unchecked(uuid, text, uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.dispatch_route_guide_unchecked_legacy(uuid, uuid, uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.get_next_dispatch_route_context(uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.materialize_next_route_preparation_cards(uuid, text)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.normalize_city(uuid, text)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.preview_next_route_candidates(uuid)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.preview_next_route_candidates_with_min_generation_date(uuid, timestamp with time zone)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.preview_sales_order_preparation_candidates(uuid, date, date)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.preview_sales_order_route_candidates(uuid, date, date, date, integer)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.sync_next_route_preparation_cards(uuid, uuid, boolean, text)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.sync_sales_order_preparation_cards(uuid, date, date, integer)
  SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION logistica.sync_sales_order_preparation_cards_for_route(uuid, date, date, date, integer)
  SET search_path = pg_catalog, pg_temp;

-- ============================================================================
-- 5. Tablas sin RLS
-- ============================================================================
ALTER TABLE logistica.route_guide_events ENABLE ROW LEVEL SECURITY;
REVOKE SELECT, INSERT ON logistica.route_guide_events FROM authenticated;

ALTER TABLE logistica.purchase_receipt_correlatives ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON logistica.purchase_receipt_correlatives FROM authenticated;

-- ============================================================================
-- 6. Privilegios y políticas de tablas logistica.*
-- ============================================================================
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA logistica FROM authenticated;

-- 6.1 Revocar INSERT/UPDATE/DELETE directo en todas las tablas base de
--     logistica.* sin escritura JWT confirmada. Se mantiene temporalmente
--     UPDATE en route_guide_items hasta desplegar la nueva RPC en Railway.
DO $mig$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'logistica'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> 'route_guide_items'
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON logistica.%I FROM authenticated', r.relname);
  END LOOP;
END;
$mig$;

REVOKE INSERT, DELETE ON logistica.route_guide_items FROM authenticated;

-- 6.2 Reemplazar lecturas abiertas (qual = true) por acceso por empresa.
ALTER POLICY "Allow read for authenticated on city_aliases"
  ON logistica.city_aliases
  USING (core.has_company_access(auth.uid(), company_id));

ALTER POLICY "Allow read for authenticated on dispatch_calendar_cities"
  ON logistica.dispatch_calendar_cities
  USING (core.has_company_access(auth.uid(), company_id));

ALTER POLICY "Allow read for authenticated on dispatch_calendars"
  ON logistica.dispatch_calendars
  USING (core.has_company_access(auth.uid(), company_id));

-- 6.3 route_guide_counters: SELECT deja de aplicar a PUBLIC y pasa a authenticated.
ALTER POLICY rls_route_guide_counters_select
  ON logistica.route_guide_counters
  TO authenticated
  USING (
    portal.has_permission('system.admin'::character varying)
    OR core.has_company_access(auth.uid(), company_id)
  );

-- ============================================================================
-- 7. Storage bucket recepciones (SELECT e INSERT, sin UPDATE ni DELETE)
-- ============================================================================
DO $mig$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND (
        coalesce(qual, '') ILIKE '%recepciones%'
        OR coalesce(with_check, '') ILIKE '%recepciones%'
      )
  LOOP
    EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
  END LOOP;
END;
$mig$;

CREATE POLICY recepciones_select_active_company_receipts
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'recepciones'
    AND name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/purchase-receipts/'
    AND core.has_company_access(
      auth.uid(),
      CASE
        WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
          THEN (split_part(name, '/', 1))::uuid
        ELSE NULL
      END
    )
  );

CREATE POLICY recepciones_insert_active_company_receipts
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'recepciones'
    AND name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/purchase-receipts/'
    AND core.has_company_access(
      auth.uid(),
      CASE
        WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
          THEN (split_part(name, '/', 1))::uuid
        ELSE NULL
      END
    )
  );
