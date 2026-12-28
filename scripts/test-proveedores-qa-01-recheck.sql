\set ON_ERROR_STOP on
BEGIN;
-- Excluir temporalmente el volumen de benchmark, conservando el fixture funcional.
DELETE FROM integraciones.bsale_documents WHERE company_id='30000000-0000-0000-0000-000000000002' AND bsale_id >= 300000;
DO $$ DECLARE j jsonb; f jsonb; s jsonb; r jsonb; BEGIN
 j := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
 f := j->'periods'->0; s := j->'periods'->1; r := j->'periods'->2;
 IF (f->>'net')::numeric IS DISTINCT FROM 100 OR (f->>'buyers')::int IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Primer semestre %', f; END IF;
 IF (s->>'net')::numeric IS DISTINCT FROM 520 OR (s->>'units')::numeric IS DISTINCT FROM 8 OR (s->>'buyers')::int IS DISTINCT FROM 3 THEN RAISE EXCEPTION 'Segundo semestre %', s; END IF;
 IF (r->>'buyers')::int IS DISTINCT FROM 1 OR (r->>'net')::numeric IS DISTINCT FROM 180 OR r->'clients'->0->>'buyerKey' IS DISTINCT FROM '22222222-2' THEN RAISE EXCEPTION 'Recientes %', r; END IF;
END $$;
GRANT USAGE ON SCHEMA adquisiciones, integraciones TO service_role;
GRANT SELECT ON ALL TABLES IN SCHEMA adquisiciones, integraciones TO service_role;
SET LOCAL ROLE service_role;
DO $$ DECLARE j jsonb; BEGIN
 j := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
 IF (j->'periods'->1->>'buyers')::int IS DISTINCT FROM 3 THEN RAISE EXCEPTION 'Lectura efectiva service_role incorrecta'; END IF;
END $$;
RESET ROLE;
ROLLBACK;
