-- Solo para una base PostgreSQL vacía y aislada; la transacción se revierte.
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA adquisiciones;
CREATE SCHEMA integraciones;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
CREATE TABLE adquisiciones.suppliers (id uuid, company_id uuid, parent_supplier_id uuid, is_active boolean);
CREATE TABLE adquisiciones.products (id uuid, company_id uuid, sku text, description text, bsale_variant_id integer);
CREATE TABLE adquisiciones.product_supplier_mappings (company_id uuid, supplier_id uuid, sku text, is_active boolean);
CREATE TABLE integraciones.bsale_stock_break_intervals_12m (company_id uuid, variant_id integer, start_date date, end_date date, evidence_level text);
CREATE TABLE integraciones.bsale_stock_current (company_id uuid, office_id integer, variant_id integer, quantity_available numeric, synced_at timestamptz);
CREATE TABLE integraciones.bsale_stock_break_coverage_12m (company_id uuid, office_id integer, variant_id integer, snapshots_from date, coverage_to date, observed_days_count integer, unknown_days_count integer);
CREATE INDEX ON integraciones.bsale_stock_break_intervals_12m(company_id, variant_id, start_date, end_date);
CREATE UNIQUE INDEX ON integraciones.bsale_stock_current(company_id, variant_id, office_id);
CREATE UNIQUE INDEX ON integraciones.bsale_stock_break_coverage_12m(company_id, office_id, variant_id);
\i supabase/migrations/20261215140000_proveedores_stockout_period_detail_v1.sql
INSERT INTO adquisiciones.suppliers VALUES
 ('00000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001',null,true),
 ('00000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001',true);
INSERT INTO adquisiciones.products VALUES
 ('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','A','Producto A',1),
 ('20000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001','B','Producto B',2),
 ('20000000-0000-0000-0000-000000000003','10000000-0000-0000-0000-000000000002','C','Ajeno',3);
INSERT INTO adquisiciones.product_supplier_mappings VALUES
 ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','A',true),
 ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','A',true),
 ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','B',true);
INSERT INTO integraciones.bsale_stock_break_intervals_12m VALUES
 ('10000000-0000-0000-0000-000000000001',1,'2026-01-01','2026-01-04','OBSERVED'),
 ('10000000-0000-0000-0000-000000000001',1,'2026-01-03','2026-01-06','OBSERVED'),
 ('10000000-0000-0000-0000-000000000001',1,'2026-01-05','2026-01-07','RECONSTRUCTED'),
 ('10000000-0000-0000-0000-000000000001',2,'2026-01-03','2026-01-03','OBSERVED'),
 ('10000000-0000-0000-0000-000000000002',1,'2026-01-01','2026-01-07','OBSERVED');
INSERT INTO integraciones.bsale_stock_current VALUES ('10000000-0000-0000-0000-000000000001',1,1,0,'2026-01-08T12:00:00Z');
INSERT INTO integraciones.bsale_stock_current VALUES ('10000000-0000-0000-0000-000000000001',2,2,99,'2026-01-08T12:00:00Z');
INSERT INTO integraciones.bsale_stock_break_coverage_12m VALUES ('10000000-0000-0000-0000-000000000001',1,1,'2026-01-01','2026-01-08',7,1);
DO $$ DECLARE a record; b record; n integer; BEGIN
  SELECT * INTO a FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) WHERE sku='A';
  IF NOT FOUND OR a.observed_days IS DISTINCT FROM 5 OR a.start_date IS DISTINCT FROM '2026-01-02'::date OR a.end_date IS DISTINCT FROM '2026-01-06'::date OR a.last_evidence_date IS DISTINCT FROM '2026-01-07'::date OR a.stock_available IS DISTINCT FROM 0 OR a.unknown_days_count IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Incorrect A: %', row_to_json(a); END IF;
  SELECT * INTO b FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06','B');
  IF NOT FOUND OR b.sku IS DISTINCT FROM 'B' OR b.stock_available IS NOT NULL OR b.coverage_to IS NOT NULL OR b.observed_days IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Incorrect B: %', row_to_json(b); END IF;
  SELECT count(*) INTO n FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL);
  IF n IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'Duplicated or missing products: %', n; END IF;
  SELECT count(*) INTO n FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL);
  IF n IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'Company isolation failure'; END IF;
  SELECT count(*) INTO n FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-04','2026-01-06',NULL);
  IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Quarter boundary filtering failure: %', n; END IF;
  INSERT INTO adquisiciones.products VALUES ('20000000-0000-0000-0000-000000000004','10000000-0000-0000-0000-000000000001','AA','Alias',1);
  INSERT INTO adquisiciones.product_supplier_mappings VALUES ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','AA',true);
  SELECT * INTO a FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) WHERE sku='AA';
  IF NOT FOUND OR a.observed_days IS DISTINCT FROM 5 THEN RAISE EXCEPTION 'Shared variant failure'; END IF;
  IF has_function_privilege('anon', 'public.proveedores_stockout_period_detail_v1(uuid,uuid,date,date,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.proveedores_stockout_period_detail_v1(uuid,uuid,date,date,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.proveedores_stockout_period_detail_v1(uuid,uuid,date,date,text)', 'EXECUTE')
  THEN RAISE EXCEPTION 'Invalid effective function privileges'; END IF;
END $$;
INSERT INTO adquisiciones.products
SELECT md5('qa-product-' || g)::uuid, '10000000-0000-0000-0000-000000000001'::uuid,
  'S-' || lpad(g::text, 4, '0'), 'Producto sintético ' || g, 10000 + g FROM generate_series(1, 1000) g;
INSERT INTO adquisiciones.product_supplier_mappings
SELECT '10000000-0000-0000-0000-000000000001'::uuid, '00000000-0000-0000-0000-000000000001'::uuid,
  'S-' || lpad(g::text, 4, '0'), true FROM generate_series(1, 1000) g;
INSERT INTO integraciones.bsale_stock_break_intervals_12m
SELECT '10000000-0000-0000-0000-000000000001'::uuid, 10000 + g, '2026-01-02'::date, '2026-01-03'::date, 'OBSERVED'
FROM generate_series(1, 1000) g;
DO $$ DECLARE n integer; matched integer; p1 text[]; p2 text[]; BEGIN
 SELECT count(*) INTO n FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL);
 IF n IS DISTINCT FROM 1002 THEN RAISE EXCEPTION 'Total de SKU incorrecto: %', n; END IF;
 SELECT count(*) INTO matched FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) WHERE sku ILIKE '%S-099%';
 IF matched IS DISTINCT FROM 10 THEN RAISE EXCEPTION 'Búsqueda global incorrecta: %', matched; END IF;
 SELECT array_agg(sku ORDER BY sku) INTO p1 FROM (SELECT sku FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) ORDER BY sku LIMIT 50) q;
 SELECT array_agg(sku ORDER BY sku) INTO p2 FROM (SELECT sku FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) ORDER BY sku LIMIT 50 OFFSET 50) q;
 IF cardinality(p1) IS DISTINCT FROM 50 OR cardinality(p2) IS DISTINCT FROM 50 OR p1 && p2 THEN RAISE EXCEPTION 'Páginas incompletas o duplicadas'; END IF;
END $$;
ANALYZE;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) ORDER BY sku LIMIT 50;
SELECT count(*) AS rows, round(octet_length(jsonb_agg(row_to_json(t))::text)/1024.0, 2) AS payload_kb
FROM (SELECT * FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL) ORDER BY sku LIMIT 50) t;
GRANT USAGE ON SCHEMA adquisiciones, integraciones TO service_role;
GRANT SELECT ON ALL TABLES IN SCHEMA adquisiciones, integraciones TO service_role;
SET LOCAL ROLE service_role;
DO $$ BEGIN
  IF (SELECT count(*) FROM public.proveedores_stockout_period_detail_v1('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-01-02','2026-01-06',NULL)) IS DISTINCT FROM 1002 THEN
    RAISE EXCEPTION 'Lectura efectiva service_role incorrecta';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;
