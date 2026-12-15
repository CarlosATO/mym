-- Comparación consolidada bajo demanda. Preparada para revisión; no aplicar automáticamente.
CREATE FUNCTION public.proveedores_growth_total_comparison_v1(
  p_company_id uuid, p_supplier_id uuid,
  p_first_from date, p_first_to date, p_second_from date, p_second_to date,
  p_recent_from date, p_internal_ruts text[] DEFAULT ARRAY[]::text[],
  p_period text DEFAULT NULL, p_page integer DEFAULT 0, p_search text DEFAULT '', p_sort text DEFAULT 'net_desc'
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH supplier_ids AS (
    SELECT s.id FROM adquisiciones.suppliers s WHERE s.company_id = p_company_id AND s.id = p_supplier_id
    UNION
    SELECT s.id FROM adquisiciones.suppliers s WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id AND s.is_active = true
      AND EXISTS (SELECT 1 FROM adquisiciones.suppliers root WHERE root.company_id = p_company_id AND root.id = p_supplier_id)
  ), supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE m.company_id = p_company_id AND m.is_active = true AND NULLIF(btrim(m.sku), '') IS NOT NULL
  ), sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus FROM supplier_skus
  ), variant_list AS (
    SELECT COALESCE(array_agg(DISTINCT p.bsale_variant_id), ARRAY[]::integer[]) AS variant_ids
    FROM adquisiciones.products p JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id AND p.bsale_variant_id IS NOT NULL
  ), period_docs AS (
    SELECT doc.bsale_id, doc.document_type_id, doc.emission_date, doc.client_id, doc.raw_json
    FROM integraciones.bsale_documents doc
    WHERE doc.company_id = p_company_id AND doc.state = 0 AND doc.document_type_id IN (1, 2, 5)
      AND doc.emission_date BETWEEN p_first_from AND p_second_to
      AND p_first_from <= p_first_to AND p_first_to < p_second_from
      AND p_second_from <= p_recent_from AND p_recent_from <= p_second_to
      AND p_second_to - p_first_from <= 366
      AND EXISTS (
        SELECT 1 FROM integraciones.bsale_document_details d CROSS JOIN sku_list sl CROSS JOIN variant_list vl
        WHERE d.company_id = p_company_id AND d.bsale_document_id = doc.bsale_id
          AND (COALESCE(d.variant_code = ANY(sl.skus), false) OR COALESCE(d.variant_id = ANY(vl.variant_ids), false))
      )
  ), period_details AS (
    SELECT d.bsale_id, d.bsale_document_id, d.quantity, d.net_amount
    FROM period_docs doc
    JOIN integraciones.bsale_document_details d ON d.company_id = p_company_id AND d.bsale_document_id = doc.bsale_id
    CROSS JOIN sku_list sl CROSS JOIN variant_list vl
    WHERE COALESCE(d.variant_code = ANY(sl.skus), false)
       OR COALESCE(d.variant_id = ANY(vl.variant_ids), false)
  ), doc_refs AS (
    SELECT DISTINCT ON (r.bsale_document_id) r.bsale_document_id, r.reference_code,
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc ON ref_doc.company_id = p_company_id AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id AND r.bsale_document_id IN (SELECT bsale_id FROM period_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ), movements AS (
    SELECT md.bsale_id AS detail_id, doc.emission_date AS day, cls.commune_name AS commune,
      COALESCE(rut.val, CASE WHEN doc.client_id IS NOT NULL THEN 'client:' || doc.client_id::text END) AS buyer_key,
      COALESCE(NULLIF(btrim(c.business_name), ''), NULLIF(btrim(c.company), ''),
        NULLIF(btrim(concat_ws(' ', NULLIF(btrim(c.first_name), ''), NULLIF(btrim(c.last_name), ''))), ''),
        rut.val, CASE WHEN doc.client_id IS NOT NULL THEN 'Cliente ' || doc.client_id::text ELSE 'Cliente sin identificación' END) AS client_name,
      COALESCE(md.net_amount, 0)::numeric * eff.amount_sign AS net,
      COALESCE(md.quantity, 0)::numeric * eff.units_sign AS units,
      (eff.units_sign = 1 AND COALESCE(md.net_amount, 0)::numeric * eff.amount_sign > 0) AS purchase
    FROM period_details md JOIN period_docs doc ON doc.bsale_id = md.bsale_document_id
    LEFT JOIN doc_refs dr ON doc.document_type_id = 2 AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c ON c.company_id = p_company_id AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val) rut
    CROSS JOIN LATERAL (SELECT * FROM public.proveedores_classify_commune(COALESCE(NULLIF(c.commune, ''), NULLIF(c.district, ''), doc.raw_json->>'municipality'))) cls
    CROSS JOIN LATERAL (SELECT CASE WHEN doc.document_type_id IN (1, 5) THEN 1 ELSE -1 END AS amount_sign,
      CASE WHEN doc.document_type_id IN (1, 5) THEN 1 WHEN btrim(COALESCE(dr.reference_code, '')) = '1' THEN -1 ELSE 0 END AS units_sign) eff
    WHERE cls.zone IN ('NORTE', 'SUR')
      AND NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ), relevant_buyers AS (
    SELECT DISTINCT buyer_key FROM movements
    WHERE purchase AND buyer_key IS NOT NULL AND day >= p_recent_from
  ), relevant_buyer_clients AS (
    SELECT DISTINCT rb.buyer_key, c.bsale_client_id FROM relevant_buyers rb
    JOIN integraciones.bsale_clients c ON c.company_id = p_company_id AND rb.buyer_key NOT LIKE 'client:%'
      AND public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) = rb.buyer_key
    UNION
    SELECT rb.buyer_key, substring(rb.buyer_key FROM 8)::bigint FROM relevant_buyers rb WHERE rb.buyer_key LIKE 'client:%'
  ), buyer_prior_history AS (
    SELECT rb.buyer_key, EXISTS (
      SELECT 1 FROM relevant_buyer_clients rbc
      JOIN integraciones.bsale_documents doc ON doc.company_id = p_company_id AND doc.client_id = rbc.bsale_client_id
        AND doc.state = 0 AND doc.document_type_id IN (1, 5) AND doc.emission_date < p_recent_from
      JOIN integraciones.bsale_document_details md ON md.company_id = p_company_id
        AND md.bsale_document_id = doc.bsale_id AND COALESCE(md.net_amount, 0) > 0
      CROSS JOIN sku_list sl CROSS JOIN variant_list vl
      WHERE rbc.buyer_key = rb.buyer_key
        AND (COALESCE(md.variant_code = ANY(sl.skus), false) OR COALESCE(md.variant_id = ANY(vl.variant_ids), false))
    ) AS has_prior FROM relevant_buyers rb
  ), periods_meta(key, title, p_from, p_to, days, only_recent, ord) AS (
    SELECT v.* FROM (VALUES ('firstSemester', 'Primer semestre', p_first_from, p_first_to, p_first_to - p_first_from + 1, false, 1),
      ('secondSemester', 'Segundo semestre', p_second_from, p_second_to, p_second_to - p_second_from + 1, false, 2),
      ('recent', 'Compradores incorporados · últimos 3 meses', p_recent_from, p_second_to, p_second_to - p_recent_from + 1, true, 3)) v
    WHERE (p_period IS NULL OR v.column1 = p_period) AND p_page BETWEEN 0 AND 100000
      AND length(p_search) <= 100 AND p_sort IN ('net_desc', 'net_asc', 'name_asc', 'name_desc', 'units_desc', 'units_asc')
  ), recent_status AS MATERIALIZED (
    SELECT COALESCE(jsonb_object_agg(buyer_key, NOT has_prior), '{}'::jsonb) AS by_buyer
    FROM buyer_prior_history
  ), period_clients AS (
    SELECT pm.key, pm.days, pm.only_recent, m.buyer_key,
      (array_agg(m.client_name ORDER BY m.detail_id))[1] AS name,
      (array_agg(m.commune ORDER BY m.detail_id))[1] AS commune,
      sum(m.net)::float8 AS net, sum(m.units)::float8 AS units
    FROM periods_meta pm JOIN movements m ON m.day BETWEEN pm.p_from AND pm.p_to
    WHERE m.buyer_key IS NOT NULL
    GROUP BY pm.key, pm.days, pm.only_recent, m.buyer_key
    HAVING bool_or(m.purchase)
  ), classified_clients AS (
    SELECT pc.*, COALESCE((rs.by_buyer->>pc.buyer_key)::boolean, false) AS is_recent
    FROM period_clients pc CROSS JOIN recent_status rs
  ), filtered_clients AS (
    SELECT *, round(((net / NULLIF(days, 0)::float8) * 365.0 / 12.0)::numeric, 2)::float8 AS monthly_equivalent
    FROM classified_clients WHERE NOT only_recent OR is_recent
  ), period_totals AS MATERIALIZED (
    SELECT pm.key, COALESCE(sum(m.net), 0)::float8 AS net, COALESCE(sum(m.units), 0)::float8 AS units
    FROM periods_meta pm LEFT JOIN movements m ON m.day BETWEEN pm.p_from AND pm.p_to
    WHERE NOT pm.only_recent GROUP BY pm.key
  ), ranked_clients AS (
    SELECT fc.*, row_number() OVER (PARTITION BY fc.key ORDER BY
      CASE WHEN p_sort = 'net_desc' THEN fc.net END DESC,
      CASE WHEN p_sort = 'net_asc' THEN fc.net END ASC,
      CASE WHEN p_sort = 'units_desc' THEN fc.units END DESC,
      CASE WHEN p_sort = 'units_asc' THEN fc.units END ASC,
      CASE WHEN p_sort = 'name_asc' THEN lower(fc.name) END ASC,
      CASE WHEN p_sort = 'name_desc' THEN lower(fc.name) END DESC,
      fc.buyer_key ASC) AS row_num
    FROM filtered_clients fc
    WHERE position(lower(p_search) IN lower(fc.name)) > 0 OR position(lower(p_search) IN lower(fc.buyer_key)) > 0
  ), client_pages AS MATERIALIZED (
    SELECT key, count(*)::integer AS matched,
      COALESCE(jsonb_agg(jsonb_build_object('buyerKey', buyer_key, 'name', name,
        'commune', commune, 'net', net, 'units', units, 'isRecent', is_recent,
        'monthlyEquivalent', monthly_equivalent) ORDER BY row_num)
        FILTER (WHERE row_num > p_page::bigint * 50 AND row_num <= (p_page::bigint + 1) * 50), '[]'::jsonb) AS clients
    FROM ranked_clients GROUP BY key
  ), summaries AS (
    SELECT pm.ord, jsonb_build_object(
      'key', pm.key, 'title', pm.title, 'from', pm.p_from::text, 'to', pm.p_to::text, 'days', pm.days,
      'buyers', count(fc.buyer_key)::integer,
      'net', CASE WHEN pm.only_recent THEN COALESCE(sum(fc.net), 0)::float8 ELSE COALESCE(max(pt.net), 0) END,
      'units', CASE WHEN pm.only_recent THEN COALESCE(sum(fc.units), 0)::float8 ELSE COALESCE(max(pt.units), 0) END,
      'monthlyEquivalent', round((((CASE WHEN pm.only_recent THEN COALESCE(sum(fc.net), 0)::float8 ELSE COALESCE(max(pt.net), 0) END) / NULLIF(pm.days, 0)::float8) * 365.0 / 12.0)::numeric, 2)::float8,
      'clients', COALESCE(max(cp.clients::text)::jsonb, '[]'::jsonb),
      'matched', COALESCE(max(cp.matched), 0)) AS payload
    FROM periods_meta pm LEFT JOIN filtered_clients fc ON fc.key = pm.key
    LEFT JOIN period_totals pt ON pt.key = pm.key
    LEFT JOIN client_pages cp ON cp.key = pm.key
    GROUP BY pm.ord, pm.key, pm.title, pm.p_from, pm.p_to, pm.days, pm.only_recent
  )
  SELECT CASE WHEN p_period IS NOT NULL THEN COALESCE((SELECT jsonb_build_object('period', p_period, 'clients', clients, 'matched', matched) FROM client_pages WHERE key = p_period), jsonb_build_object('period', p_period, 'clients', '[]'::jsonb, 'matched', 0)) ELSE jsonb_build_object('communeKey', '__TOTAL__', 'commune', 'Total · Norte + Sur',
    'historyNote', 'Primera compra válida observada en el historial disponible; no implica cliente nuevo histórico. Los totales semestrales incluyen movimientos sin comprador identificable y notas de crédito sin compra en el período; las listas incluyen compradores identificados con compras.',
    'periods', (SELECT jsonb_agg(payload ORDER BY ord) FROM summaries)) END;
$$;
REVOKE ALL ON FUNCTION public.proveedores_growth_total_comparison_v1(uuid, uuid, date, date, date, date, date, text[], text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_growth_total_comparison_v1(uuid, uuid, date, date, date, date, date, text[], text, integer, text, text) TO service_role;
