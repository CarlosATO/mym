-- Patch only the two current RPC definitions, retaining their transactional,
-- authorization, concurrency and historical-snapshot behavior. Fail closed if
-- a parallel migration changed the expected implementation.
DO $migration$
DECLARE
  v_signature regprocedure;
  v_source text;
  v_start integer;
  v_end integer;
  v_supplier text;
  v_marker text;
  v_resolution text;
BEGIN
  FOREACH v_signature IN ARRAY ARRAY[
    'adquisiciones.save_commercial_purchase_draft(uuid,jsonb,uuid,uuid)'::regprocedure,
    'adquisiciones.save_commercial_supplier_review(uuid,jsonb,uuid,uuid,uuid,bigint)'::regprocedure
  ] LOOP
    v_source := pg_get_functiondef(v_signature);
    v_supplier := CASE WHEN v_signature::text LIKE '%save_commercial_purchase_draft%' THEN 'v_supplier_id' ELSE 'v_po.supplier_id' END;
    v_start := strpos(v_source, '        IF v_product.source=''BSALE'' THEN');
    v_marker := CASE WHEN v_supplier = 'v_supplier_id' THEN '        v_factor := COALESCE(v_factor,1);' ELSE '        v_factor:=COALESCE(v_factor,1);' END;
    v_end := strpos(v_source, v_marker);
    IF v_start = 0 OR v_end <= v_start THEN
      RAISE EXCEPTION 'Definición inesperada de %, no se aplicó OC-01A', v_signature;
    END IF;
    v_resolution := format($sql$
        SELECT count(*),(array_agg(m.id))[1],(array_agg(m.purchase_unit))[1],(array_agg(m.purchase_unit_factor))[1]
        INTO v_count,v_mapping,v_unit,v_factor
        FROM adquisiciones.product_supplier_mappings m
        JOIN adquisiciones.suppliers s ON s.id=m.supplier_id AND s.company_id=p_company_id
        WHERE m.company_id=p_company_id AND m.product_id=v_product_id AND m.is_active
          AND (s.id=%1$s OR (s.supplier_kind='BSALE_OPERATIVE' AND
            (s.parent_supplier_id=%1$s OR (s.parent_supplier_id IS NULL AND v_product.source='BSALE'
              AND (SELECT count(*) FROM integraciones.bsale_brand_supplier_links l WHERE l.company_id=p_company_id AND l.bsale_brand_id=v_product.bsale_brand_id)=1
              AND EXISTS (SELECT 1 FROM integraciones.bsale_brand_supplier_links l WHERE l.company_id=p_company_id AND l.bsale_brand_id=v_product.bsale_brand_id AND l.supplier_id=%1$s)))));
        IF v_count>1 THEN RAISE EXCEPTION 'Mapeo comercial ambiguo'; END IF;
$sql$, v_supplier);
    v_source := substring(v_source FROM 1 FOR v_start-1) || v_resolution || substring(v_source FROM v_end);
    -- Add product identity without exposing unrelated products or changing SQLSTATE.
    v_marker := '  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->''items'') LOOP';
    IF strpos(v_source,v_marker)=0 OR strpos(v_source,'    v_ids := array_append(v_ids,v_item_id);')=0 AND strpos(v_source,'    v_ids:=array_append(v_ids,v_id);')=0 THEN
      RAISE EXCEPTION 'Bucle inesperado de %, no se aplicó OC-01A', v_signature;
    END IF;
    v_source := replace(v_source,v_marker,v_marker || E'\n    v_product_id := NULL;\n    BEGIN');
    v_marker := CASE WHEN v_supplier='v_supplier_id' THEN '    v_ids := array_append(v_ids,v_item_id);' ELSE '    v_ids:=array_append(v_ids,v_id);' END;
    v_source := replace(v_source,v_marker,v_marker || $exception$
    EXCEPTION WHEN OTHERS THEN
      IF v_product_id IS NULL THEN RAISE; END IF;
      RAISE EXCEPTION '% (SKU: %, producto: %)', SQLERRM,
        COALESCE((SELECT to_jsonb(p)->>'sku' FROM adquisiciones.products p WHERE p.id=v_product_id AND p.company_id=p_company_id),'—'),
        COALESCE((SELECT to_jsonb(p)->>'description' FROM adquisiciones.products p WHERE p.id=v_product_id AND p.company_id=p_company_id),v_item->>'product_description','—')
        USING ERRCODE = SQLSTATE;
    END;
$exception$);
    EXECUTE v_source;
  END LOOP;
END
$migration$;
