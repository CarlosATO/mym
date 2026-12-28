-- Blindaje mínimo de seguridad del schema inventarios.
-- Aplicar manualmente envuelto en BEGIN/COMMIT vía:
--   npx supabase db query --linked -o json --file <archivo_envuelto>
-- No registra la versión en supabase_migrations.schema_migrations.

-- ============================================================
-- 1) Cerrar mutación logística protegida solo por sessions.read
-- ============================================================

ALTER FUNCTION inventarios.apply_inventory_campaign_logistics(uuid, uuid, uuid[], uuid)
  RENAME TO _apply_inventory_campaign_logistics_impl;

REVOKE EXECUTE ON FUNCTION inventarios._apply_inventory_campaign_logistics_impl(uuid, uuid, uuid[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION inventarios.apply_inventory_campaign_logistics(
  p_company_id uuid,
  p_campaign_id uuid,
  p_reconciliation_item_ids uuid[],
  p_idempotency_key uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $wrapper$
BEGIN
  PERFORM inventarios.require_permission(p_company_id, 'inventarios.campaigns.manage');
  RETURN inventarios._apply_inventory_campaign_logistics_impl(
    p_company_id,
    p_campaign_id,
    p_reconciliation_item_ids,
    p_idempotency_key
  );
END;
$wrapper$;

REVOKE EXECUTE ON FUNCTION inventarios.apply_inventory_campaign_logistics(uuid, uuid, uuid[], uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION inventarios.apply_inventory_campaign_logistics(uuid, uuid, uuid[], uuid)
  TO authenticated, service_role;

ALTER FUNCTION inventarios.refresh_inventory_campaign_stock_reconciliation(uuid, uuid)
  RENAME TO _refresh_inventory_campaign_stock_reconciliation_impl;

REVOKE EXECUTE ON FUNCTION inventarios._refresh_inventory_campaign_stock_reconciliation_impl(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION inventarios.refresh_inventory_campaign_stock_reconciliation(
  p_company_id uuid,
  p_campaign_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $wrapper$
BEGIN
  PERFORM inventarios.require_permission(p_company_id, 'inventarios.campaigns.manage');
  RETURN inventarios._refresh_inventory_campaign_stock_reconciliation_impl(
    p_company_id,
    p_campaign_id
  );
END;
$wrapper$;

REVOKE EXECUTE ON FUNCTION inventarios.refresh_inventory_campaign_stock_reconciliation(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION inventarios.refresh_inventory_campaign_stock_reconciliation(uuid, uuid)
  TO authenticated, service_role;

-- ============================================================
-- 2) Cerrar lectura directa de las 3 tablas con RLS=false
-- ============================================================

REVOKE ALL PRIVILEGES ON TABLE inventarios.official_version_location_items
  FROM authenticated, anon, PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE inventarios.snapshot_theoretical_stocks
  FROM authenticated, anon, PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE inventarios.snapshot_unit_costs
  FROM authenticated, anon, PUBLIC;

ALTER TABLE inventarios.official_version_location_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventarios.snapshot_theoretical_stocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventarios.snapshot_unit_costs ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- 3) Bucket inventario-imports: exigir permisos de importaciones
-- ============================================================

ALTER POLICY "Permitir SELECT en inventario-imports con acceso a la empresa"
ON storage.objects
USING (
  bucket_id = 'inventario-imports'
  AND name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
  AND core.has_company_access(
    auth.uid(),
    CASE
      WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
        THEN ((string_to_array(name, '/'))[1])::uuid
      ELSE NULL
    END
  )
  AND (
    core.has_permission_for_company(
      auth.uid(),
      CASE
        WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
          THEN ((string_to_array(name, '/'))[1])::uuid
        ELSE NULL
      END,
      'inventarios.imports.read'
    )
    OR core.has_permission_for_company(
      auth.uid(),
      CASE
        WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
          THEN ((string_to_array(name, '/'))[1])::uuid
        ELSE NULL
      END,
      'inventarios.imports.manage'
    )
  )
);

ALTER POLICY "Permitir INSERT en inventario-imports con acceso a la empresa"
ON storage.objects
WITH CHECK (
  bucket_id = 'inventario-imports'
  AND name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
  AND core.has_company_access(
    auth.uid(),
    CASE
      WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
        THEN ((string_to_array(name, '/'))[1])::uuid
      ELSE NULL
    END
  )
  AND core.has_permission_for_company(
    auth.uid(),
    CASE
      WHEN name ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/'
        THEN ((string_to_array(name, '/'))[1])::uuid
      ELSE NULL
    END,
    'inventarios.imports.manage'
  )
);

-- ============================================================
-- 4) Revocar anon/PUBLIC de RPCs y endurecer helpers de permisos
-- ============================================================

DO $do$
DECLARE
  f text;
  fns text[] := ARRAY[
    'inventarios.admin_correct_barcode_incident_product(uuid,uuid,uuid,integer,text,uuid)',
    'inventarios.admin_invalidate_barcode_incident_count(uuid,uuid,uuid,text,text,uuid)',
    'inventarios.approve_inventory_barcode(uuid,uuid,text,integer,uuid)',
    'inventarios.get_inventory_barcode_incident_detail(uuid,uuid,integer)',
    'inventarios.get_inventory_campaign_close_readiness(uuid,uuid)',
    'inventarios.get_inventory_campaign_export(uuid,uuid)',
    'inventarios.get_inventory_campaign_readiness_detail(uuid,uuid,text)',
    'inventarios.get_inventory_campaign_review_summary(uuid,uuid)',
    'inventarios.get_inventory_evidence_review_reference(uuid,uuid,uuid)',
    'inventarios.list_inventory_barcode_incident_summary(uuid,uuid,integer,integer)',
    'inventarios.list_inventory_campaign_approved_barcodes(uuid,uuid)',
    'inventarios.materialize_campaign_global_stock(uuid,uuid,uuid,uuid)',
    'inventarios.reject_inventory_barcode(uuid,uuid,text,integer,text,uuid,text)',
    'inventarios.search_barcode_incident_target_products(uuid,uuid,text,integer,integer)'
  ];
BEGIN
  FOREACH f IN ARRAY fns LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f);
  END LOOP;
END
$do$;

-- 3 helpers sin auth (solo uso interno desde funciones SECURITY DEFINER owner postgres)
REVOKE EXECUTE ON FUNCTION inventarios.campaign_product_display_name(integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION inventarios.barcode_product_identity(uuid, integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION inventarios.inventory_campaign_product_original_barcode(uuid, uuid, integer)
  FROM PUBLIC, anon, authenticated, service_role;

-- 3 funciones trigger-only
REVOKE EXECUTE ON FUNCTION inventarios.trg_remove_location_mapping()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION inventarios.trg_sync_location()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION inventarios.trg_sync_warehouse()
  FROM PUBLIC, anon, authenticated, service_role;

-- Helper de permisos: solo lo invoca inventarios.require_permission (owner postgres)
REVOKE EXECUTE ON FUNCTION inventarios.has_permission_for_company(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- Helper de UI: conservar cuerpo original y agregar únicamente el guard de identidad
CREATE OR REPLACE FUNCTION inventarios.get_company_permissions(p_user_id uuid, p_company_id uuid)
 RETURNS TABLE(permission_code text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
    v_company_role_id uuid;
BEGIN
    IF p_user_id IS NULL OR p_company_id IS NULL THEN
        RETURN;
    END IF;

    IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
        RETURN;
    END IF;

    -- Keep the UI read model aligned with the server-side authorization.
    IF portal.user_has_permission(p_user_id, 'system.admin') THEN
        RETURN QUERY
        SELECT p.code::text
        FROM portal.permissions p
        WHERE p.is_active = true;
        RETURN;
    END IF;

    v_company_role_id := inventarios.resolve_company_role_id(p_user_id, p_company_id);

    IF v_company_role_id IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT DISTINCT p.code::text
    FROM portal.role_permissions rp
    JOIN portal.permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = v_company_role_id
      AND p.is_active = true;
END;
$function$;
