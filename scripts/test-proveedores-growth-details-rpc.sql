\set ON_ERROR_STOP on
-- Solo para una base local temporal y vacía: crea esquemas y roles de prueba.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA integraciones;
CREATE TABLE integraciones.bsale_document_details (
  company_id uuid NOT NULL, bsale_id integer NOT NULL, bsale_document_id integer NOT NULL,
  variant_code text, variant_id integer, quantity numeric, net_amount numeric,
  UNIQUE (company_id, bsale_id)
);
\ir ../supabase/migrations/20261215090000_proveedores_growth_details_v1.sql
INSERT INTO integraciones.bsale_document_details VALUES
 ('00000000-0000-0000-0000-000000000001', 1, 1, 'A', 10, 1, 100),
 ('00000000-0000-0000-0000-000000000001', 2, 1, NULL, 10, 2, 200),
 ('00000000-0000-0000-0000-000000000001', 3, 2, 'B', 99, -1, -100),
 ('00000000-0000-0000-0000-000000000001', 4, 2, 'C', 10, 3, 300),
 ('00000000-0000-0000-0000-000000000002', 5, 3, 'A', 10, 9, 900);
DO $$
DECLARE diff integer;
BEGIN
  WITH old AS (
    SELECT bsale_id, bsale_document_id, variant_code, variant_id, quantity, net_amount
    FROM integraciones.bsale_document_details
    WHERE company_id = '00000000-0000-0000-0000-000000000001'
      AND (variant_code = ANY(ARRAY['A','B']) OR variant_id = ANY(ARRAY[10]))
  ), result AS (
    SELECT * FROM public.proveedores_growth_details_v1('00000000-0000-0000-0000-000000000001', ARRAY['A','B'], ARRAY[10])
  ), differences AS (
    (SELECT * FROM old EXCEPT ALL SELECT * FROM result)
    UNION ALL
    (SELECT * FROM result EXCEPT ALL SELECT * FROM old)
  ) SELECT count(*) INTO diff FROM differences;
  IF diff <> 0 THEN RAISE EXCEPTION 'Diferencia en líneas: %', diff; END IF;
  IF (SELECT count(*) FROM public.proveedores_growth_details_v1('00000000-0000-0000-0000-000000000001', ARRAY[]::text[], ARRAY[]::integer[])) <> 0 THEN
    RAISE EXCEPTION 'Listas vacías deben devolver cero filas';
  END IF;
  IF has_function_privilege('anon', 'public.proveedores_growth_details_v1(uuid,text[],integer[])', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.proveedores_growth_details_v1(uuid,text[],integer[])', 'EXECUTE') OR
     NOT has_function_privilege('service_role', 'public.proveedores_growth_details_v1(uuid,text[],integer[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'Permisos de ejecución incorrectos';
  END IF;
END $$;
