-- Exclusivamente PostgreSQL local aislado con el fixture especializado ya cargado.
\set ON_ERROR_STOP on
\timing on
CREATE TABLE integraciones.bsale_stock_break_intervals_12m (company_id uuid NOT NULL, variant_id integer NOT NULL, start_date date NOT NULL, end_date date NOT NULL, days_without_stock int NOT NULL, evidence_level text NOT NULL, is_open boolean NOT NULL, refreshed_at timestamptz NOT NULL DEFAULT now(), UNIQUE(company_id, variant_id, start_date));
CREATE INDEX idx_qa_stock_intervals ON integraciones.bsale_stock_break_intervals_12m(company_id, variant_id, start_date, end_date);
CREATE TABLE integraciones.bsale_stock_current (company_id uuid NOT NULL, variant_id integer NOT NULL, office_id integer NOT NULL, quantity_available numeric, synced_at timestamptz, UNIQUE(company_id, variant_id, office_id));
CREATE TABLE integraciones.bsale_stock_break_coverage_12m (company_id uuid NOT NULL, office_id integer NOT NULL, variant_id integer NOT NULL, snapshots_from date, coverage_to date, observed_days_count integer, unknown_days_count integer, UNIQUE(company_id, office_id, variant_id));
\ir ../supabase/migrations/20261215140000_proveedores_stockout_period_detail_v1.sql
INSERT INTO adquisiciones.suppliers(id, company_id, is_active) VALUES ('30000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000002', true);
INSERT INTO adquisiciones.products(company_id, sku, description, bsale_variant_id) VALUES ('30000000-0000-0000-0000-000000000002', 'S-QA', 'Sintético', 99001);
INSERT INTO adquisiciones.product_supplier_mappings(company_id, supplier_id, sku, is_active) VALUES ('30000000-0000-0000-0000-000000000002', '30000000-0000-0000-0000-000000000001', 'S-QA', true);
INSERT INTO integraciones.bsale_clients(company_id, bsale_client_id, code, business_name, commune) VALUES
 ('30000000-0000-0000-0000-000000000002',1,'11111111-1','Recurrente','Talca'),
 ('30000000-0000-0000-0000-000000000002',2,'011.111.111-1','Sucursal','San Fernando'),
 ('30000000-0000-0000-0000-000000000002',3,'22222222-2','Nuevo','Talca'),
 ('30000000-0000-0000-0000-000000000002',4,'33333333-3','Recuperado','Talca'),
 ('30000000-0000-0000-0000-000000000002',5,'44444444-4','Solo NC','Talca');
INSERT INTO integraciones.bsale_documents VALUES
 ('30000000-0000-0000-0000-000000000002',200001,1,'2024-01-01',2,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200002,1,'2026-02-01',1,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200003,1,'2026-10-01',1,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200004,1,'2026-10-02',2,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200005,1,'2026-10-03',3,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200006,1,'2025-02-01',4,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200007,1,'2026-10-04',4,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200008,2,'2026-10-05',3,0,NULL),
 ('30000000-0000-0000-0000-000000000002',200009,1,'2026-10-06',NULL,0,'{"municipality":"Talca"}'),
 ('30000000-0000-0000-0000-000000000002',200010,2,'2026-10-07',5,0,NULL);
INSERT INTO integraciones.bsale_document_references VALUES ('30000000-0000-0000-0000-000000000002',200001,200008,200005,'3');
INSERT INTO integraciones.bsale_document_details VALUES
 ('30000000-0000-0000-0000-000000000002',200001,200001,'S-QA',99001,1,10),
 ('30000000-0000-0000-0000-000000000002',200002,200002,'S-QA',99001,1,100),
 ('30000000-0000-0000-0000-000000000002',200003,200003,'S-QA',99001,1,100),
 ('30000000-0000-0000-0000-000000000002',200004,200004,'S-QA',99001,1,40),
 ('30000000-0000-0000-0000-000000000002',200005,200005,'S-QA',99001,2,200),
 ('30000000-0000-0000-0000-000000000002',200006,200006,'S-QA',99001,1,10),
 ('30000000-0000-0000-0000-000000000002',200007,200007,'S-QA',99001,3,300),
 ('30000000-0000-0000-0000-000000000002',200008,200008,'S-QA',99001,1,20),
 ('30000000-0000-0000-0000-000000000002',200009,200009,'S-QA',99001,1,50),
 ('30000000-0000-0000-0000-000000000002',200010,200010,'S-QA',99001,1,150);
DO $$ DECLARE j jsonb; f jsonb; s jsonb; r jsonb; BEGIN
 j := public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
 f := j->'periods'->0; s := j->'periods'->1; r := j->'periods'->2;
 IF (f->>'net')::numeric IS DISTINCT FROM 100 OR (f->>'buyers')::int IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Primer semestre %', f; END IF;
 IF (s->>'net')::numeric IS DISTINCT FROM 520 OR (s->>'units')::numeric IS DISTINCT FROM 8 OR (s->>'buyers')::int IS DISTINCT FROM 3 THEN RAISE EXCEPTION 'Segundo semestre %', s; END IF;
 IF (r->>'buyers')::int IS DISTINCT FROM 1 OR (r->>'net')::numeric IS DISTINCT FROM 180 OR r->'clients'->0->>'buyerKey' IS DISTINCT FROM '22222222-2' THEN RAISE EXCEPTION 'Recientes %', r; END IF;
 IF has_function_privilege('anon','public.proveedores_growth_total_comparison_v1(uuid,uuid,date,date,date,date,date,text[],text,integer,text,text)','EXECUTE') OR has_function_privilege('authenticated','public.proveedores_growth_total_comparison_v1(uuid,uuid,date,date,date,date,date,text[],text,integer,text,text)','EXECUTE') OR NOT has_function_privilege('service_role','public.proveedores_growth_total_comparison_v1(uuid,uuid,date,date,date,date,date,text[],text,integer,text,text)','EXECUTE') THEN RAISE EXCEPTION 'Permisos incorrectos'; END IF;
 j := public.proveedores_growth_total_comparison_v1('00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
 IF (j->'periods'->1->>'buyers')::int IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'Aislamiento'; END IF;
END $$;
