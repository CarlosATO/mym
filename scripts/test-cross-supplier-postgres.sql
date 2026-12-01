\set ON_ERROR_STOP on
-- Disposable database after test-commercial-supplier-review-postgres.sql and
-- the OC-01A migration have been applied.
ALTER TABLE adquisiciones.products ADD COLUMN IF NOT EXISTS sku text;
INSERT INTO adquisiciones.suppliers VALUES ('10000000-0000-0000-0000-000000000003','10000000-0000-0000-0000-000000000000','REAL',NULL,true,'ACTIVE');
INSERT INTO adquisiciones.products(id,company_id,is_active,source,bsale_brand_id,description,unit_of_measure,sku) VALUES
 ('20000000-0000-0000-0000-000000000090','10000000-0000-0000-0000-000000000000',true,'BSALE',48,'ADD CALM GEL 15ML','UNIDAD','78353602353325'),
 ('20000000-0000-0000-0000-000000000091','10000000-0000-0000-0000-000000000000',true,'BSALE',48,'Segundo producto','UNIDAD','CROSS-2');
INSERT INTO adquisiciones.product_supplier_mappings VALUES
 ('30000000-0000-0000-0000-000000000090','10000000-0000-0000-0000-000000000000','20000000-0000-0000-0000-000000000090','10000000-0000-0000-0000-000000000002',true,'DISPLAY',6),
 ('30000000-0000-0000-0000-000000000091','10000000-0000-0000-0000-000000000000','20000000-0000-0000-0000-000000000091','10000000-0000-0000-0000-000000000002',true,'DISPLAY',6);
DO $$
DECLARE c uuid:='10000000-0000-0000-0000-000000000000'; u uuid:='40000000-0000-0000-0000-000000000001'; p uuid; r jsonb; line jsonb; payload jsonb;
BEGIN
 line:='{"item_type":"PRODUCT","product_id":"20000000-0000-0000-0000-000000000090","product_description":"ADD CALM GEL 15ML","quantity":2,"purchase_unit_snapshot":null,"purchase_unit_factor_snapshot":1,"product_supplier_mapping_id":null,"commercial_unit_price":100,"discount_percent":10,"tax_rate":19}'::jsonb;
 payload:=jsonb_build_object('supplier_id','10000000-0000-0000-0000-000000000003','warehouse_id','60000000-0000-0000-0000-000000000001','items',jsonb_build_array(line));
 r:=adquisiciones.save_commercial_draft_request(NULL,payload,u,c,gen_random_uuid(),NULL); p:=(r->>'po_id')::uuid;
 IF (r->>'net_total')::numeric<>180 OR (r->>'grand_total')::numeric<>214.2 THEN RAISE EXCEPTION 'cross totals %',r; END IF;
 IF NOT EXISTS(SELECT 1 FROM adquisiciones.purchase_order_items WHERE po_id=p AND purchase_unit_factor_snapshot=1 AND product_supplier_mapping_id IS NULL AND quantity=2 AND unit_price=100) THEN RAISE EXCEPTION 'cross inherited mapping'; END IF;
 BEGIN PERFORM adquisiciones.save_commercial_draft_request(NULL,jsonb_set(payload,'{items,0,purchase_unit_factor_snapshot}','6'),u,c,gen_random_uuid(),NULL); RAISE EXCEPTION 'invalid accepted'; EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT LIKE '%78353602353325%ADD CALM GEL 15ML%' THEN RAISE; END IF; END;
 PERFORM adquisiciones.emit_commercial_purchase_draft(p,1,u,c); PERFORM adquisiciones.send_commercial_purchase_order(p,u,c);
 line:=jsonb_set(jsonb_set(line,'{product_id}','"20000000-0000-0000-0000-000000000091"'),'{product_description}','"Segundo producto"');
 payload:=jsonb_build_object('items',jsonb_build_array((SELECT jsonb_build_object('item_id',id,'item_type','PRODUCT','product_id',product_id,'quantity',quantity,'commercial_unit_price',commercial_unit_price_snapshot,'discount_percent',discount_percent,'tax_rate',tax_rate) FROM adquisiciones.purchase_order_items WHERE po_id=p),line));
 r:=adquisiciones.save_commercial_supplier_review(p,payload,u,c,gen_random_uuid(),1);
 IF (r->>'grand_total')::numeric<>428.4 OR NOT EXISTS(SELECT 1 FROM adquisiciones.purchase_order_items WHERE po_id=p AND product_id='20000000-0000-0000-0000-000000000091' AND purchase_unit_factor_snapshot=1 AND product_supplier_mapping_id IS NULL) THEN RAISE EXCEPTION 'cross review %',r; END IF;
 INSERT INTO adquisiciones.product_supplier_mappings VALUES ('30000000-0000-0000-0000-000000000092',c,'20000000-0000-0000-0000-000000000090','10000000-0000-0000-0000-000000000003',true,'CAJA',12);
 line:=jsonb_set(jsonb_set(jsonb_set(line,'{product_id}','"20000000-0000-0000-0000-000000000090"'),'{purchase_unit_snapshot}','"CAJA"'),'{purchase_unit_factor_snapshot}','12');
 line:=jsonb_set(jsonb_set(line,'{product_supplier_mapping_id}','"30000000-0000-0000-0000-000000000092"'),'{quantity}','12');
 r:=adquisiciones.save_commercial_draft_request(NULL,jsonb_build_object('supplier_id','10000000-0000-0000-0000-000000000003','items',jsonb_build_array(line)),u,c,gen_random_uuid(),NULL);
 IF NOT EXISTS(SELECT 1 FROM adquisiciones.purchase_order_items WHERE po_id=(r->>'po_id')::uuid AND purchase_unit_factor_snapshot=12 AND product_supplier_mapping_id='30000000-0000-0000-0000-000000000092') THEN RAISE EXCEPTION 'specific mapping ignored'; END IF;
END $$;
SELECT 'cross supplier tests passed' AS result;
