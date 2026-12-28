-- Ejecutar exclusivamente sobre fixture sintético QA-01 en PostgreSQL aislado.
\set ON_ERROR_STOP on
\timing on
DO $$ DECLARE summary jsonb; a jsonb; b jsonb; filtered jsonb; BEGIN
 summary := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
 a := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[], 'secondSemester',0,'','name_asc');
 b := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[], 'secondSemester',1,'','name_asc');
 filtered := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[], 'secondSemester',0,'sintético 3999','name_asc');
 IF jsonb_array_length(summary->'periods'->0->'clients') > 50 OR jsonb_array_length(summary->'periods'->1->'clients') <> 50 THEN RAISE EXCEPTION 'Página inicial'; END IF;
 IF jsonb_array_length(a->'clients') <> 50 OR jsonb_array_length(b->'clients') <> 50 OR (a->>'matched')::integer IS DISTINCT FROM (summary->'periods'->1->>'buyers')::integer OR a ? 'net' THEN RAISE EXCEPTION 'Contrato de página'; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(a->'clients') x JOIN jsonb_array_elements(b->'clients') y ON x->>'buyerKey'=y->>'buyerKey') THEN RAISE EXCEPTION 'Duplicado entre páginas'; END IF;
 IF EXISTS (SELECT 1 FROM (SELECT lower(x->>'name') AS name, lag(lower(x->>'name')) OVER (ORDER BY ord) AS previous FROM jsonb_array_elements(a->'clients') WITH ORDINALITY AS t(x, ord)) q WHERE name < previous) THEN RAISE EXCEPTION 'Orden incorrecto'; END IF;
 IF (filtered->>'matched')::integer <> jsonb_array_length(filtered->'clients') OR (filtered->>'matched')::integer = 0 THEN RAISE EXCEPTION 'Búsqueda global: %', filtered; END IF;
END $$;
EXPLAIN (ANALYZE, BUFFERS) SELECT public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
SELECT round(octet_length(public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[])::text)/1024.0,2) AS initial_kb;
EXPLAIN (ANALYZE, BUFFERS) SELECT public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[], 'secondSemester',1,'','name_asc');
SELECT round(octet_length(public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[], 'secondSemester',1,'','name_asc')::text)/1024.0,2) AS page_kb;
