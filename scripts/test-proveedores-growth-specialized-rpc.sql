\set ON_ERROR_STOP on
\timing on

-- Base local aislada para validar PROV-PERF-03 (equivalencia, permisos, índices concurrentes y rendimiento).
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;

CREATE SCHEMA core;
CREATE SCHEMA adquisiciones;
CREATE SCHEMA integraciones;

CREATE TABLE core.companies (
  id uuid PRIMARY KEY,
  rut text
);

CREATE TABLE adquisiciones.suppliers (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  parent_supplier_id uuid,
  is_active boolean DEFAULT true
);

CREATE TABLE adquisiciones.products (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id uuid NOT NULL,
  sku text NOT NULL,
  description text,
  bsale_variant_id integer
);

CREATE TABLE adquisiciones.product_supplier_mappings (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  sku text NOT NULL,
  is_active boolean DEFAULT true
);

CREATE TABLE integraciones.bsale_clients (
  company_id uuid NOT NULL,
  bsale_client_id bigint NOT NULL,
  code text,
  code_clean text,
  business_name text,
  company text,
  first_name text,
  last_name text,
  commune text,
  district text,
  UNIQUE (company_id, bsale_client_id)
);

CREATE TABLE integraciones.bsale_documents (
  company_id uuid NOT NULL,
  bsale_id integer NOT NULL,
  document_type_id integer,
  emission_date date,
  client_id integer,
  state integer,
  raw_json jsonb,
  UNIQUE (company_id, bsale_id)
);
CREATE INDEX idx_bsale_docs_emission ON integraciones.bsale_documents(company_id, emission_date);

CREATE TABLE integraciones.bsale_document_details (
  company_id uuid NOT NULL,
  bsale_id integer NOT NULL,
  bsale_document_id integer NOT NULL,
  variant_code text,
  variant_id integer,
  quantity numeric,
  net_amount numeric,
  UNIQUE (company_id, bsale_id)
);
CREATE INDEX idx_bsale_detail_doc ON integraciones.bsale_document_details(company_id, bsale_document_id);
CREATE INDEX idx_bsale_detail_var ON integraciones.bsale_document_details(company_id, variant_code);

CREATE TABLE integraciones.bsale_document_references (
  company_id uuid NOT NULL,
  bsale_id bigint NOT NULL,
  bsale_document_id bigint NOT NULL,
  referenced_document_id bigint,
  reference_code text,
  UNIQUE (company_id, bsale_id)
);
CREATE INDEX idx_bsale_doc_ref_doc_id ON integraciones.bsale_document_references(company_id, bsale_document_id);

\ir pre-migration-proveedores-growth-indexes.sql
\ir ../supabase/migrations/20261215100000_proveedores_growth_specialized_v1.sql

-- Datos de prueba representativos
INSERT INTO core.companies VALUES ('00000000-0000-0000-0000-000000000001', '76.111.222-3');

INSERT INTO adquisiciones.suppliers VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', NULL, true),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', true),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', false);

INSERT INTO adquisiciones.products (company_id, sku, description, bsale_variant_id) VALUES
  ('00000000-0000-0000-0000-000000000001', 'SKU-1', 'Alimento Perro', 101),
  ('00000000-0000-0000-0000-000000000001', 'SKU-2', 'Alimento Gato', 102);

INSERT INTO adquisiciones.product_supplier_mappings (company_id, supplier_id, sku, is_active) VALUES
  ('00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'SKU-1', true),
  ('00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', 'SKU-2', true);

INSERT INTO integraciones.bsale_clients VALUES
  ('00000000-0000-0000-0000-000000000001', 1, '011.111.111-1', '11111111-1', 'Veterinaria Curicó', NULL, NULL, NULL, 'Curicó', NULL),
  ('00000000-0000-0000-0000-000000000001', 2, '22222222-2', NULL, 'Pet Talca', NULL, NULL, NULL, 'Talca', NULL),
  ('00000000-0000-0000-0000-000000000001', 3, NULL, NULL, NULL, NULL, 'Juan', 'Pérez', 'San Fernado', NULL),
  ('00000000-0000-0000-0000-000000000001', 4, '76.111.222-3', NULL, 'Empresa Interna', NULL, NULL, NULL, 'Curicó', NULL),
  -- Sucursal del mismo RUT 11111111-1 en Talca (prueba clasificación global)
  ('00000000-0000-0000-0000-000000000001', 5, '11111111-1', '11111111-1', 'Veterinaria Curicó Sucursal', NULL, NULL, NULL, 'Talca', NULL);

INSERT INTO integraciones.bsale_documents VALUES
  -- Compra histórica 2025-01-10 de cliente 5 (RUT 11111111-1 en Talca) -> hace que RUT 11111111-1 NO sea reciente en Curicó ni globalmente
  ('00000000-0000-0000-0000-000000000001', 1001, 1, '2025-01-10', 5, 0, NULL),
  -- Primer semestre (2025-12-15..2026-06-14): cliente 1 compra en Curicó
  ('00000000-0000-0000-0000-000000000001', 1002, 1, '2026-02-10', 1, 0, NULL),
  -- Segundo semestre / reciente (2026-09-15..2026-12-14): cliente 3 (sin RUT -> client:3, San Fernando)
  ('00000000-0000-0000-0000-000000000001', 1003, 5, '2026-10-05', 3, 0, NULL),
  -- NC ref_code='3' (corrección monetaria, 0 unidades) sobre cliente 3
  ('00000000-0000-0000-0000-000000000001', 1004, 2, '2026-10-06', 3, 0, NULL),
  -- Cliente 2 (Talca, SUR, reciente)
  ('00000000-0000-0000-0000-000000000001', 1005, 1, '2026-11-01', 2, 0, NULL),
  -- Cliente interno 4 (excluido)
  ('00000000-0000-0000-0000-000000000001', 1006, 1, '2026-11-02', 4, 0, NULL),
  -- Documento tipo 7 (excluido) referenciado por NC 1008
  ('00000000-0000-0000-0000-000000000001', 1007, 7, '2026-11-03', 1, 0, NULL),
  ('00000000-0000-0000-0000-000000000001', 1008, 2, '2026-11-04', 1, 0, NULL);

INSERT INTO integraciones.bsale_document_references VALUES
  ('00000000-0000-0000-0000-000000000001', 1, 1004, 1003, '3'),
  ('00000000-0000-0000-0000-000000000001', 2, 1008, 1007, '1');

INSERT INTO integraciones.bsale_document_details VALUES
  ('00000000-0000-0000-0000-000000000001', 1, 1001, 'SKU-1', 101, 2, 200),
  ('00000000-0000-0000-0000-000000000001', 2, 1002, 'SKU-1', 101, 3, 300),
  ('00000000-0000-0000-0000-000000000001', 3, 1003, NULL, 102, 5, 500),
  ('00000000-0000-0000-0000-000000000001', 4, 1004, 'SKU-2', 102, 1, 50),
  ('00000000-0000-0000-0000-000000000001', 5, 1005, 'SKU-1', 101, 4, 400),
  ('00000000-0000-0000-0000-000000000001', 6, 1006, 'SKU-1', 101, 10, 1000),
  ('00000000-0000-0000-0000-000000000001', 7, 1008, 'SKU-1', 101, 1, 100);

-- Imprimir JSONs completos para comparación bit-a-bit con la ruta anterior en Node.js
SELECT 'JSON_OVERVIEW:' || public.proveedores_growth_overview_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date,
  '2026-12-14'::date,
  '2026-09-15'::date,
  ARRAY['76717676-7', '76111222-3']
)::text;

SELECT 'JSON_COMMUNE:' || public.proveedores_growth_commune_analysis_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date,
  '2026-12-14'::date,
  '2026-09-15'::date,
  'CURICO',
  'NORTE',
  ARRAY['76717676-7', '76111222-3']
)::text;

SELECT 'JSON_COMPARISON:' || public.proveedores_growth_comparison_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date,
  '2026-06-14'::date,
  '2026-06-15'::date,
  '2026-12-14'::date,
  '2026-09-15'::date,
  'SAN FERNANDO',
  ARRAY['76717676-7', '76111222-3']
)::text;

SELECT 'JSON_CUSTOMER_11111111:' || public.proveedores_growth_customer_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date,
  '2026-12-14'::date,
  '2026-06-15'::date,
  '2026-09-15'::date,
  '11111111-1',
  ARRAY['76717676-7', '76111222-3']
)::text;

SELECT 'JSON_CUSTOMER_CLIENT3:' || public.proveedores_growth_customer_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date,
  '2026-12-14'::date,
  '2026-06-15'::date,
  '2026-09-15'::date,
  'client:3',
  ARRAY['76717676-7', '76111222-3']
)::text;

DO $$
DECLARE
  v_cust1 jsonb;
  v_cust3 jsonb;
  v_fn text;
BEGIN
  -- Verificar detalle individual 12 meses para 11111111-1 (compra histórica 2025-01-10 NO entra en total 12m, pero sí mantiene recent=false)
  v_cust1 := public.proveedores_growth_customer_v1(
    '00000000-0000-0000-0000-000000000001',
    '10000000-0000-0000-0000-000000000001',
    '2025-12-15'::date, '2026-12-14'::date, '2026-06-15'::date, '2026-09-15'::date,
    '11111111-1', ARRAY['76717676-7', '76111222-3']
  );
  IF (v_cust1->>'net')::numeric <> 300 OR (v_cust1->>'units')::numeric <> 3 OR (v_cust1->>'recent')::boolean <> false THEN
    RAISE EXCEPTION 'Customer 11111111-1 12m inesperado: %', v_cust1;
  END IF;

  -- Verificar client:3: segundo semestre completo (periods[1]) incluye últimos 3 meses (periods[2]) como subconjunto
  v_cust3 := public.proveedores_growth_customer_v1(
    '00000000-0000-0000-0000-000000000001',
    '10000000-0000-0000-0000-000000000001',
    '2025-12-15'::date, '2026-12-14'::date, '2026-06-15'::date, '2026-09-15'::date,
    'client:3', ARRAY['76717676-7', '76111222-3']
  );
  IF (v_cust3->'products'->0->'periods'->1->>'net')::numeric <> 450
     OR (v_cust3->'products'->0->'periods'->2->>'net')::numeric <> 450
     OR (v_cust3->>'net')::numeric <> 450
     OR (v_cust3->>'recent')::boolean <> true THEN
    RAISE EXCEPTION 'Customer client:3 semestres/subconjunto inesperado: %', v_cust3;
  END IF;

  -- Validar permisos en todas las funciones
  FOREACH v_fn IN ARRAY ARRAY[
    'public.proveedores_norm_key(text)',
    'public.proveedores_canonical_rut(text)',
    'public.proveedores_classify_commune(text)',
    'public.proveedores_growth_overview_v1(uuid,uuid,date,date,date,text[])',
    'public.proveedores_growth_commune_analysis_v1(uuid,uuid,date,date,date,text,text,text[])',
    'public.proveedores_growth_comparison_v1(uuid,uuid,date,date,date,date,date,text,text[])',
    'public.proveedores_growth_customer_v1(uuid,uuid,date,date,date,date,text,text[])'
  ] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'Permisos incorrectos en %', v_fn;
    END IF;
  END LOOP;
END $$;

-- Benchmark sintético (20.000 líneas, 5.000 documentos)
INSERT INTO integraciones.bsale_documents
SELECT
  '00000000-0000-0000-0000-000000000001',
  10000 + g,
  1,
  ('2025-01-01'::date + (g % 700)),
  1 + (g % 3),
  0,
  NULL
FROM generate_series(1, 5000) AS g;

INSERT INTO integraciones.bsale_document_details
SELECT
  '00000000-0000-0000-0000-000000000001',
  10000 + g,
  10000 + ((g - 1) / 4) + 1,
  CASE WHEN g % 2 = 0 THEN 'SKU-1' ELSE NULL END,
  CASE WHEN g % 2 = 0 THEN 101 ELSE 102 END,
  2,
  150
FROM generate_series(1, 20000) AS g;

ANALYZE;

SELECT 'BENCH_OVERVIEW:' || round(extract(epoch from clock_timestamp())::numeric, 3);
SELECT length(public.proveedores_growth_overview_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date, '2026-12-14'::date, '2026-09-15'::date,
  ARRAY['76717676-7', '76111222-3']
)::text) AS overview_bytes;

SELECT length(public.proveedores_growth_commune_analysis_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date, '2026-12-14'::date, '2026-09-15'::date,
  'CURICO', 'NORTE', ARRAY['76717676-7', '76111222-3']
)::text) AS commune_bytes;

SELECT length(public.proveedores_growth_comparison_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date, '2026-06-14'::date, '2026-06-15'::date, '2026-12-14'::date, '2026-09-15'::date,
  'CURICO', ARRAY['76717676-7', '76111222-3']
)::text) AS comparison_bytes;

SELECT length(public.proveedores_growth_customer_v1(
  '00000000-0000-0000-0000-000000000001',
  '10000000-0000-0000-0000-000000000001',
  '2025-12-15'::date, '2026-12-14'::date, '2026-06-15'::date, '2026-09-15'::date,
  '11111111-1', ARRAY['76717676-7', '76111222-3']
)::text) AS customer_bytes;
