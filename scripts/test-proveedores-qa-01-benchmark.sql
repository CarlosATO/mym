-- Datos exclusivamente sintéticos sobre el fixture de QA aislado.
\set ON_ERROR_STOP on
\timing on
INSERT INTO adquisiciones.products(company_id, sku, description, bsale_variant_id)
SELECT '30000000-0000-0000-0000-000000000002', 'BG-' || g, 'Producto sintético ' || g, 100000 + g FROM generate_series(1,1000) g;
INSERT INTO adquisiciones.product_supplier_mappings(company_id, supplier_id, sku, is_active)
SELECT '30000000-0000-0000-0000-000000000002', '30000000-0000-0000-0000-000000000001', 'BG-' || g, true FROM generate_series(1,1000) g;
INSERT INTO integraciones.bsale_stock_break_intervals_12m(company_id, variant_id, start_date, end_date, days_without_stock, evidence_level, is_open)
SELECT '30000000-0000-0000-0000-000000000002', 100000 + v, '2026-01-01'::date + n * 30, '2026-01-03'::date + n * 30, 3, 'OBSERVED', false
FROM generate_series(1,1000) v CROSS JOIN generate_series(0,10) n;
INSERT INTO integraciones.bsale_stock_current(company_id, variant_id, office_id, quantity_available, synced_at)
SELECT '30000000-0000-0000-0000-000000000002',100000+g,1,g % 30,now() FROM generate_series(1,1000) g;
INSERT INTO integraciones.bsale_clients(company_id, bsale_client_id, code, business_name, commune)
SELECT '30000000-0000-0000-0000-000000000002',300000+g,(10000000+g)::text || '-1','Cliente sintético ' || g, CASE WHEN g % 2 = 0 THEN 'Talca' ELSE 'San Fernando' END
FROM generate_series(1,4000) g;
INSERT INTO integraciones.bsale_documents(company_id, bsale_id, document_type_id, emission_date, client_id, state, raw_json)
SELECT '30000000-0000-0000-0000-000000000002',300000+g,1,'2025-01-01'::date + (g % 710),300001+(g % 4000),0,NULL FROM generate_series(1,20000) g;
INSERT INTO integraciones.bsale_document_details(company_id, bsale_id, bsale_document_id, variant_code, variant_id, quantity, net_amount)
SELECT '30000000-0000-0000-0000-000000000002',300000+g,300001+((g-1)/2),'BG-' || (1 + (g % 1000)),100001+(g % 1000),1,1000 FROM generate_series(1,40000) g;
ANALYZE;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM public.proveedores_stockout_period_detail_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2026-01-01','2026-12-14',NULL);
SELECT count(*) AS stock_rows, round(octet_length(jsonb_agg(row_to_json(t))::text)/1024.0,2) AS stock_payload_kb FROM public.proveedores_stockout_period_detail_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2026-01-01','2026-12-14',NULL) t;
EXPLAIN (ANALYZE, BUFFERS) SELECT public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[]);
SELECT round(octet_length(public.proveedores_growth_total_comparison_v1('30000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','2025-12-15','2026-06-14','2026-06-15','2026-12-14','2026-09-15',ARRAY[]::text[])::text)/1024.0,2) AS total_payload_kb;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM integraciones.bsale_documents d JOIN integraciones.bsale_document_details l ON l.company_id=d.company_id AND l.bsale_document_id=d.bsale_id WHERE d.company_id='30000000-0000-0000-0000-000000000002' AND d.emission_date BETWEEN '2025-12-15' AND '2026-12-14';
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM integraciones.bsale_stock_break_intervals_12m WHERE company_id='30000000-0000-0000-0000-000000000002' AND start_date <= '2026-12-14' AND end_date >= '2026-01-01';
