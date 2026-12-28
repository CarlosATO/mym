-- Blindaje crítico de RPCs de logística y rutas Bsale.
-- Aplicar manualmente envuelto en BEGIN/COMMIT vía:
--   npx supabase db query --linked -o json --file <archivo_envuelto>
-- No registra la versión en supabase_migrations.schema_migrations.

-- create_stock_adjustment_db: solo service_role; el server action valida system.admin.
-- Todos los objetos/funciones referenciados están calificados o son pg_catalog.
REVOKE ALL ON FUNCTION logistica.create_stock_adjustment_db(uuid, text, text, uuid, text, jsonb, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.create_stock_adjustment_db(uuid, text, text, uuid, text, jsonb, uuid)
  TO service_role;
ALTER FUNCTION logistica.create_stock_adjustment_db(uuid, text, text, uuid, text, jsonb, uuid)
  SET search_path = pg_catalog, pg_temp;

-- preview_location_bulk: solo service_role; create_location_bulk: solo service_role.
REVOKE ALL ON FUNCTION logistica.preview_location_bulk(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.preview_location_bulk(uuid, jsonb)
  TO service_role;

REVOKE ALL ON FUNCTION logistica.create_location_bulk(uuid, jsonb, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.create_location_bulk(uuid, jsonb, uuid)
  TO service_role;

-- find_historical_duplicate_invoices: helper interno solo owner postgres.
-- Todos los objetos/funciones referenciados están calificados o son pg_catalog.
REVOKE ALL ON FUNCTION logistica.find_historical_duplicate_invoices(uuid, text[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION logistica.find_historical_duplicate_invoices(uuid, text[], uuid)
  SET search_path = pg_catalog, pg_temp;

-- mark_*: solo service_role; callers internos migrados a createAdminClient()
-- tras validar sesión, empresa activa, company_id del intento y permiso de facturación.
REVOKE ALL ON FUNCTION logistica.mark_sales_order_invoice_unknown(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.mark_sales_order_invoice_unknown(uuid, text)
  TO service_role;

REVOKE ALL ON FUNCTION logistica.mark_sales_order_invoice_reconciliation_required(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.mark_sales_order_invoice_reconciliation_required(uuid, text)
  TO service_role;

REVOKE ALL ON FUNCTION logistica.mark_sales_order_invoice_retryable(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.mark_sales_order_invoice_retryable(uuid, text)
  TO service_role;
