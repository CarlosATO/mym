-- Eleva el statement_timeout exclusivamente para la RPC de reconciliación de
-- Preparación V2. El rol authenticator de PostgREST hereda un límite de 8 s y
-- la función supera ese límite de forma intermitente.
--
-- No modifica lógica, ACLs, SECURITY DEFINER ni el search_path existente de la
-- función. Se aplica manualmente envuelta en BEGIN/COMMIT vía
-- `npx supabase db query --linked -f <archivo>`, sin `db push`.

DO $verify$
DECLARE
  v_matches integer;
BEGIN
  SELECT count(*)
    INTO v_matches
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'logistica'
    AND p.proname = 'reconcile_bodega_preparation_cards'
    AND p.pronargs = 1
    AND oidvectortypes(p.proargtypes) = 'uuid'
    AND p.proargnames = ARRAY['p_company_id'];

  IF v_matches <> 1 THEN
    RAISE EXCEPTION 'Firma inesperada para logistica.reconcile_bodega_preparation_cards: se esperaba (p_company_id uuid) y se encontraron % coincidencias', v_matches;
  END IF;
END;
$verify$;

ALTER FUNCTION logistica.reconcile_bodega_preparation_cards(uuid)
  SET statement_timeout = '30s';
