-- Eleva el statement_timeout exclusivamente para el refresco read-model de
-- Kardex. Hereda statement_timeout=8s de authenticator y su media histórica
-- ronda 5.5s con máximos cercanos a 8s.
--
-- No modifica lógica, ACLs, SECURITY DEFINER ni el search_path existente.
-- Se aplica manualmente envuelta en BEGIN/COMMIT vía
-- `npx supabase db query --linked -f <archivo>`, sin `db push`.

DO $verify$
DECLARE
  v_matches integer;
BEGIN
  SELECT count(*)
    INTO v_matches
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'integraciones'
    AND p.proname = 'refresh_bsale_stock_break_read_models'
    AND p.pronargs = 4
    AND replace(oidvectortypes(p.proargtypes), ' ', '') = 'uuid,integer,date,date';

  IF v_matches <> 1 THEN
    RAISE EXCEPTION 'Firma inesperada para integraciones.refresh_bsale_stock_break_read_models: se esperaba (uuid, integer, date, date) y se encontraron % coincidencias', v_matches;
  END IF;
END;
$verify$;

ALTER FUNCTION integraciones.refresh_bsale_stock_break_read_models(uuid, integer, date, date)
  SET statement_timeout = '30s';
