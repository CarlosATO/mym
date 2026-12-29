-- Permite que la conexión directa de runtime (petgroup_backend_runtime)
-- ejecute el refresco de read-models de Kardex dentro de una transacción con
-- SET LOCAL statement_timeout='30s', evitando el límite de 8 s de PostgREST.
-- No modifica lógica, search_path, SECURITY DEFINER ni ACLs de otros roles.

DO $verify$
BEGIN
  IF to_regprocedure('integraciones.refresh_bsale_stock_break_read_models(uuid, integer, date, date)') IS NULL THEN
    RAISE EXCEPTION 'No existe integraciones.refresh_bsale_stock_break_read_models(uuid, integer, date, date)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'petgroup_backend_runtime') THEN
    RAISE EXCEPTION 'No existe el rol petgroup_backend_runtime';
  END IF;
END;
$verify$;

GRANT EXECUTE ON FUNCTION integraciones.refresh_bsale_stock_break_read_models(uuid, integer, date, date)
  TO petgroup_backend_runtime;
