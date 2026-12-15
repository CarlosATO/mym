-- Validación aislada definitiva para PROV-STOCK-10 (20261215160000 + 20261215170000).
-- Ejecutar en PostgreSQL local aislado; la transacción se revierte al final.
\set ON_ERROR_STOP on
BEGIN;

CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS integraciones;
CREATE SCHEMA IF NOT EXISTS adquisiciones;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;

CREATE TABLE IF NOT EXISTS core.companies (id uuid PRIMARY KEY, rut text);
CREATE TABLE IF NOT EXISTS adquisiciones.suppliers (id uuid PRIMARY KEY, company_id uuid, parent_supplier_id uuid, is_active boolean);
CREATE TABLE IF NOT EXISTS adquisiciones.products (id uuid PRIMARY KEY, company_id uuid, sku text, description text, bsale_variant_id int);
CREATE TABLE IF NOT EXISTS adquisiciones.product_supplier_mappings (company_id uuid, supplier_id uuid, sku text, is_active boolean);
CREATE TABLE IF NOT EXISTS integraciones.bsale_variants (company_id uuid, bsale_id int, code text);
CREATE TABLE IF NOT EXISTS integraciones.bsale_stock_current (company_id uuid, office_id int, variant_id int, quantity numeric, quantity_reserved numeric, quantity_available numeric, synced_at timestamptz);
CREATE TABLE IF NOT EXISTS integraciones.bsale_stock_daily_snapshots (company_id uuid, office_id int, variant_id int, variant_code text, snapshot_date date, quantity numeric, quantity_reserved numeric, quantity_available numeric, captured_at timestamptz);
CREATE TABLE IF NOT EXISTS integraciones.bsale_stock_kardex_events (
  company_id uuid, office_id int, variant_id int, variant_code text, event_date date,
  source_type text, source_header_id bigint, source_detail_id bigint,
  quantity_delta numeric, variant_stock_after numeric, update_stock boolean, source_state int,
  raw_json jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS integraciones.bsale_documents (company_id uuid, bsale_id bigint, document_type_id int, state int, emission_date date, client_id bigint);
CREATE TABLE IF NOT EXISTS integraciones.bsale_document_details (company_id uuid, bsale_document_id bigint, variant_id int, variant_code text, quantity numeric, net_amount numeric);
CREATE TABLE IF NOT EXISTS integraciones.bsale_document_references (company_id uuid, bsale_id bigint, bsale_document_id bigint, referenced_document_id bigint, reference_code text);
CREATE TABLE IF NOT EXISTS integraciones.bsale_clients (company_id uuid, bsale_client_id bigint, code text, code_clean text);
CREATE TABLE IF NOT EXISTS integraciones.bsale_document_costs (company_id uuid, bsale_document_id bigint, status text);
CREATE TABLE IF NOT EXISTS integraciones.bsale_document_cost_details (company_id uuid, bsale_document_id bigint, bsale_variant_id int, total_cost numeric);
CREATE TABLE IF NOT EXISTS integraciones.bsale_credit_note_cogs_resolutions (company_id uuid, bsale_credit_note_id bigint, resolution_status text, reversal_cogs numeric);
CREATE OR REPLACE FUNCTION public.proveedores_canonical_rut(p_rut text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT p_rut $$;

\i supabase/migrations/20261215120000_proveedores_stock_break_intervals_12m_v1.sql
\i supabase/migrations/20261215140000_proveedores_stockout_period_detail_v1.sql
\i supabase/migrations/20261215130000_proveedores_product_ranking_v1.sql
\i supabase/migrations/20261215160000_proveedores_stock_inventory_series_v1.sql
\i supabase/migrations/20261215170000_proveedores_stock_break_12m_kardex_and_type_v1.sql

DO $$
DECLARE
  v_company uuid := 'd1000000-0000-0000-0000-000000000001';
  v_sup uuid := '00000000-0000-0000-0000-000000000001';
  v_res jsonb;
  v_series jsonb;
  v_cov record;
  v_cov_after record;
  v_rank record;
  v_n int;
  v_p1 text[];
  v_p2 text[];
  v_desc text[];
BEGIN
  INSERT INTO core.companies (id) VALUES (v_company);
  INSERT INTO adquisiciones.suppliers VALUES (v_sup, v_company, NULL, true);
  INSERT INTO adquisiciones.products VALUES ('20000000-0000-0000-0000-000000000001', v_company, 'ANC001', 'Producto ANC001', 6462);
  INSERT INTO adquisiciones.product_supplier_mappings VALUES (v_company, v_sup, 'ANC001', true);

  -- 1. Quiebre intradiario el 2026-02-18 + evento anulado 2026-02-19 + devolución anulada que no debe suprimir recepción
  INSERT INTO integraciones.bsale_stock_kardex_events VALUES
    (v_company, 1, 6462, 'ANC001', '2026-02-18', 'SHIPPING', 101, 1001, -5, 0, NULL, 0, '{"header":{"state":0}}'::jsonb, now()),
    (v_company, 1, 6462, 'ANC001', '2026-02-19', 'SHIPPING', 102, 1002, -1, 0, NULL, 1, '{"header":{"state":1}}'::jsonb, now()),
    (v_company, 1, 6462, 'ANC001', '2026-02-20', 'RECEPTION', 104, 1004, 3, 3, NULL, 0, '{"header":{"state":0,"note":"105","documentNumber":"NC-1"}}'::jsonb, now()),
    (v_company, 1, 6462, 'ANC001', '2026-02-20', 'RETURN', 105, 1005, 3, 3, NULL, 1, '{"header":{"state":1,"credit_note":{"number":"NC-1","state":1}}}'::jsonb, now());

  -- 2. Días consecutivos: 2026-09-15 PHYSICAL (qty=0), 2026-09-16 COMMERCIAL (qty=2, avail=0), 2026-09-17 intradiario no abierto
  INSERT INTO integraciones.bsale_stock_daily_snapshots VALUES
    (v_company, 1, 6462, 'ANC001', '2026-09-15', 0, 0, 1, now()),
    (v_company, 1, 6462, 'ANC001', '2026-09-16', 2, 2, 0, now());
  INSERT INTO integraciones.bsale_stock_kardex_events VALUES
    (v_company, 1, 6462, 'ANC001', '2026-09-17', 'SHIPPING', 103, 1003, -2, 0, NULL, 0, '{"header":{"state":0}}'::jsonb, now());

  -- 3. Ejecución inicial + idempotencia + refresco parcial
  v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-02-18', '2026-09-17', ARRAY[1], NULL, false);
  SELECT * INTO v_cov FROM integraciones.bsale_stock_break_coverage_12m WHERE company_id = v_company AND office_id = 1 AND variant_id = 6462;

  v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-02-18', '2026-09-17', ARRAY[1], NULL, false);
  v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-09-15', '2026-09-16', ARRAY[1], NULL, false);
  SELECT * INTO v_cov_after FROM integraciones.bsale_stock_break_coverage_12m WHERE company_id = v_company AND office_id = 1 AND variant_id = 6462;

  IF v_cov_after.observed_days_count IS DISTINCT FROM v_cov.observed_days_count
     OR v_cov_after.unknown_days_count IS DISTINCT FROM v_cov.unknown_days_count
     OR v_cov_after.unknown_days_count <= 0 THEN
    RAISE EXCEPTION 'Cobertura alterada tras refresco parcial/idempotente: antes=% despues=%', row_to_json(v_cov), row_to_json(v_cov_after);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM integraciones.bsale_stock_break_intervals_12m WHERE company_id = v_company AND variant_id = 6462 AND start_date = '2026-02-18' AND break_type = 'PHYSICAL' AND is_open = false) THEN
    RAISE EXCEPTION 'Falta quiebre intradiario ANC001 2026-02-18';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM integraciones.bsale_stock_break_intervals_12m WHERE company_id = v_company AND variant_id = 6462 AND start_date = '2026-09-15' AND end_date = '2026-09-15' AND break_type = 'PHYSICAL') THEN
    RAISE EXCEPTION 'Día 2026-09-15 se fusionó indebidamente con COMMERCIAL';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM integraciones.bsale_stock_break_intervals_12m WHERE company_id = v_company AND variant_id = 6462 AND start_date = '2026-09-16' AND end_date = '2026-09-16' AND break_type = 'COMMERCIAL') THEN
    RAISE EXCEPTION 'Día 2026-09-16 COMMERCIAL ausente';
  END IF;
  IF EXISTS (SELECT 1 FROM integraciones.bsale_stock_break_intervals_12m WHERE company_id = v_company AND variant_id = 6462 AND start_date = '2026-09-17' AND is_open = true) THEN
    RAISE EXCEPTION 'Quiebre intradiario en extremo final no debe marcarse is_open=true';
  END IF;

  -- 4. Serie individual y cobertura de días desconocidos
  v_series := public.proveedores_stock_inventory_series_v1(v_company, 1, 6462, '2026-02-18', '2026-02-20');
  IF (v_series->'coverage'->'intraday'->>'days_with_zero')::int <> 1
     OR (v_series->'coverage'->'available'->>'unknown_days')::int <> 3 THEN
    RAISE EXCEPTION 'Cobertura/filtro serie individual incorrecto: %', v_series;
  END IF;

  -- 5. Compatibilidad con ranking
  SELECT * INTO v_rank FROM public.proveedores_product_ranking_v1(v_company, v_sup, '2026-01-01', '2026-09-30', ARRAY[]::text[]) WHERE sku = 'ANC001';
  IF v_rank.stockout_days IS DISTINCT FROM 4 OR NOT ('PHYSICAL' = ANY(v_rank.stockout_break_types) AND 'COMMERCIAL' = ANY(v_rank.stockout_break_types)) THEN
    RAISE EXCEPTION 'Ranking incompatible o break_types incorrectos: % | intervals=%', row_to_json(v_rank), (SELECT jsonb_agg(i ORDER BY i.start_date) FROM integraciones.bsale_stock_break_intervals_12m i WHERE i.company_id = v_company);
  END IF;

  -- 6. Fixture paginado (120 SKU sintéticos) para PROV-QA-02B: conteo, búsqueda, orden y paginación
  INSERT INTO adquisiciones.products
  SELECT md5('qa-' || g)::uuid, v_company, 'S-' || lpad(g::text, 4, '0'), 'Desc ' || lpad((1000 - g)::text, 4, '0'), 10000 + g
  FROM generate_series(1, 120) g;
  INSERT INTO adquisiciones.product_supplier_mappings
  SELECT v_company, v_sup, 'S-' || lpad(g::text, 4, '0'), true FROM generate_series(1, 120) g;
  INSERT INTO integraciones.bsale_stock_break_intervals_12m (company_id, variant_id, start_date, end_date, days_without_stock, evidence_level, is_open, break_type)
  SELECT v_company, 10000 + g, '2026-03-01'::date, '2026-03-02'::date, 2, 'OBSERVED', false, 'COMMERCIAL'
  FROM generate_series(1, 120) g;

  SELECT count(*) INTO v_n FROM public.proveedores_stockout_period_detail_v1(v_company, v_sup, '2026-02-01', '2026-09-30', NULL);
  IF v_n IS DISTINCT FROM 121 THEN RAISE EXCEPTION 'Conteo total incorrecto: %', v_n; END IF;
  SELECT count(*) INTO v_n FROM public.proveedores_stockout_period_detail_v1(v_company, v_sup, '2026-02-01', '2026-09-30', NULL) WHERE sku ILIKE '%S-009%';
  IF v_n IS DISTINCT FROM 10 THEN RAISE EXCEPTION 'Búsqueda global incorrecta: %', v_n; END IF;
  SELECT array_agg(sku ORDER BY sku) INTO v_p1 FROM (SELECT sku FROM public.proveedores_stockout_period_detail_v1(v_company, v_sup, '2026-02-01', '2026-09-30', NULL) ORDER BY sku LIMIT 50) q;
  SELECT array_agg(sku ORDER BY sku) INTO v_p2 FROM (SELECT sku FROM public.proveedores_stockout_period_detail_v1(v_company, v_sup, '2026-02-01', '2026-09-30', NULL) ORDER BY sku LIMIT 50 OFFSET 50) q;
  SELECT array_agg(description ORDER BY description DESC) INTO v_desc FROM (SELECT description FROM public.proveedores_stockout_period_detail_v1(v_company, v_sup, '2026-02-01', '2026-09-30', NULL) ORDER BY description DESC LIMIT 10) q;
  IF cardinality(v_p1) <> 50 OR cardinality(v_p2) <> 50 OR v_p1 && v_p2 OR cardinality(v_desc) <> 10 THEN
    RAISE EXCEPTION 'Paginación u ordenamiento incorrecto';
  END IF;
END $$;

ANALYZE;
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM public.proveedores_stockout_period_detail_v1('d1000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-02-01','2026-09-30',NULL)
ORDER BY sku LIMIT 50;

SELECT count(*) AS rows, round(octet_length(jsonb_agg(row_to_json(t))::text)/1024.0, 2) AS payload_kb
FROM (
  SELECT * FROM public.proveedores_stockout_period_detail_v1('d1000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','2026-02-01','2026-09-30',NULL)
  ORDER BY sku LIMIT 50
) t;

ROLLBACK;
