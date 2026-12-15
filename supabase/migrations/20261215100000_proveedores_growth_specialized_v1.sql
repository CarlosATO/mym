-- PROV-PERF-03: Consultas especializadas para el módulo Proveedores (crecimiento territorial).
-- Nota operacional: los índices concurrentes sobre tablas compartidas de integraciones se crean
-- fuera de transacción mediante scripts/pre-migration-proveedores-growth-indexes.sql.
-- Todas las funciones son SECURITY INVOKER, SET search_path = '' y restringidas exclusivamente a service_role.

-- 1. Funciones auxiliares puras (IMMUTABLE) equivalentes a territorial-sales.ts y growth-territory.ts.
CREATE OR REPLACE FUNCTION public.proveedores_norm_key(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT btrim(
    regexp_replace(
      upper(
        translate(
          COALESCE(p_value, ''),
          'áéíóúüñÁÉÍÓÚÜÑàèìòùâêîôûäëïöÿãõçÀÈÌÒÙÂÊÎÔÛÄËÏÖÃÕÇ',
          'aeiouunAEIOUUNaeiouaeiouaeioyaocAEIOUAEIOUAEIOAOC'
        )
      ),
      '\s+',
      ' ',
      'g'
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.proveedores_canonical_rut(p_value text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_text text;
  v_cleaned text;
  v_rut text;
BEGIN
  v_text := NULLIF(btrim(regexp_replace(COALESCE(p_value, ''), '\s+', ' ', 'g')), '');
  IF v_text IS NULL THEN
    RETURN NULL;
  END IF;
  v_cleaned := upper(regexp_replace(v_text, '[^0-9kK]', '', 'g'));
  IF length(v_cleaned) < 2 THEN
    v_rut := upper(v_text);
  ELSE
    v_rut := left(v_cleaned, length(v_cleaned) - 1) || '-' || right(v_cleaned, 1);
  END IF;
  RETURN regexp_replace(v_rut, '^0+(?=\d)', '');
END;
$$;

CREATE OR REPLACE FUNCTION public.proveedores_classify_commune(p_raw_commune text)
RETURNS TABLE (
  zone text,
  commune_key text,
  commune_name text
)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_clean text;
  v_raw_key text;
  v_key text;
  v_display text;
  v_zone text;
BEGIN
  v_clean := NULLIF(btrim(regexp_replace(COALESCE(p_raw_commune, ''), '\s+', ' ', 'g')), '');
  v_raw_key := public.proveedores_norm_key(v_clean);

  IF v_clean IS NULL OR v_raw_key IN (
    '', 'SIN COMUNA', 'DESCONOCIDA', 'DESCONOCIDO',
    'NO INFORMADA', 'NO INFORMADO', 'N/A', 'S/I', 'SIN INFORMACION'
  ) THEN
    zone := 'SIN_CLASIFICAR';
    commune_key := 'SIN_COMUNA';
    commune_name := 'Sin comuna informada';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_raw_key = 'GRANERO' THEN
    v_clean := 'Graneros';
  END IF;

  IF v_raw_key = 'LOS ANEGELES' THEN
    v_key := 'LOS ANGELES';
    v_display := 'Los Ángeles';
  ELSIF v_raw_key = 'SAN FERNADO' THEN
    v_key := 'SAN FERNANDO';
    v_display := 'San Fernando';
  ELSE
    v_key := v_raw_key;
    v_display := v_clean;
  END IF;

  v_zone := CASE
    WHEN v_key IN (
      'TALCA', 'BULNES', 'CAUQUENES', 'CHANCO', 'CHILLAN', 'COLBUN',
      'CONSTITUCION', 'CORONEL', 'LINARES', 'LONGAVI', 'LOS ANGELES',
      'LOS ANEGELES', 'MAULE', 'MULCHEN', 'PARRAL', 'PINTO', 'QUILLON',
      'SAN CARLOS', 'SAN CLEMENTE', 'SAN JAVIER', 'VILLA ALEGRE', 'YERBAS BUENAS'
    ) THEN 'SUR'
    WHEN v_key IN (
      'BUCALEMU', 'CHIMBARONGO', 'CURICO', 'DONIHUE', 'GRANEROS', 'GRANERO',
      'HUALANE', 'MACHALI', 'MARCHIHUE', 'MARCHIGUE', 'MOLINA', 'PAREDONES',
      'PERALILLO', 'PEUMO', 'PICHILEMU', 'RANCAGUA', 'RENGO', 'REQUINOA',
      'ROMERAL', 'SAGRADA FAMILIA', 'SAN FERNANDO', 'SAN FERNADO', 'SAN RAFAEL',
      'SAN VICENTE', 'SAN VICENTE DE TAGUA TAGUA', 'SANTA CRUZ', 'TENO'
    ) THEN 'NORTE'
    WHEN v_key IN ('PUENTE ALTO', 'SAN BERNARDO', 'SANTIAGO') THEN 'GERENCIA'
    ELSE 'SIN_CLASIFICAR'
  END;

  zone := v_zone;
  commune_key := v_key;
  commune_name := v_display;
  RETURN NEXT;
END;
$$;

-- 2. Operación 1: Resumen general del proveedor (NORTE, SUR, AMBOS).
CREATE OR REPLACE FUNCTION public.proveedores_growth_overview_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_from date,
  p_to date,
  p_recent_from date,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH supplier_ids AS (
    SELECT p_supplier_id AS id
    UNION
    SELECT s.id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku
    FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE m.company_id = p_company_id
      AND m.is_active = true
      AND m.sku IS NOT NULL
      AND btrim(m.sku) <> ''
  ),
  sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus
    FROM supplier_skus
  ),
  supplier_products AS (
    SELECT
      p.sku,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS product_name,
      p.bsale_variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id
  ),
  variant_map AS (
    SELECT DISTINCT ON (p.bsale_variant_id)
      p.bsale_variant_id AS variant_id,
      p.sku,
      p.product_name
    FROM supplier_products p
    WHERE p.bsale_variant_id IS NOT NULL
    ORDER BY p.bsale_variant_id, p.sku DESC
  ),
  variant_list AS (
    SELECT COALESCE(array_agg(variant_id), ARRAY[]::integer[]) AS variant_ids
    FROM variant_map
  ),
  matched_details AS (
    SELECT
      d.bsale_id,
      d.bsale_document_id,
      sp.sku,
      sp.product_name,
      d.quantity,
      d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    JOIN supplier_products sp ON sp.sku = d.variant_code
    WHERE d.company_id = p_company_id
      AND cardinality(sl.skus) > 0
      AND d.variant_code = ANY(sl.skus)
    UNION ALL
    SELECT
      d.bsale_id,
      d.bsale_document_id,
      vm.sku,
      vm.product_name,
      d.quantity,
      d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    CROSS JOIN variant_list vl
    JOIN variant_map vm ON vm.variant_id = d.variant_id
    WHERE d.company_id = p_company_id
      AND cardinality(vl.variant_ids) > 0
      AND d.variant_id = ANY(vl.variant_ids)
      AND NOT COALESCE(d.variant_code = ANY(sl.skus), false)
  ),
  period_docs AS (
    SELECT DISTINCT
      doc.bsale_id,
      doc.document_type_id,
      doc.emission_date,
      doc.client_id,
      doc.raw_json
    FROM integraciones.bsale_documents doc
    JOIN matched_details md ON md.bsale_document_id = doc.bsale_id
    WHERE doc.company_id = p_company_id
      AND doc.state = 0
      AND doc.document_type_id IN (1, 2, 5)
      AND doc.emission_date >= p_from
      AND doc.emission_date <= p_to
  ),
  doc_refs AS (
    SELECT DISTINCT ON (r.bsale_document_id)
      r.bsale_document_id,
      r.reference_code,
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc
      ON ref_doc.company_id = p_company_id
      AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id
      AND r.bsale_document_id IN (SELECT bsale_id FROM period_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ),
  period_movements AS (
    SELECT
      doc.emission_date AS date,
      cls.zone,
      cls.commune_key,
      cls.commune_name AS commune,
      COALESCE(
        rut.val,
        CASE WHEN doc.client_id IS NOT NULL THEN 'client:' || doc.client_id::text ELSE NULL END
      ) AS buyer_key,
      md.sku,
      md.product_name,
      COALESCE(md.net_amount, 0)::numeric * eff.amount_sign AS net,
      COALESCE(md.quantity, 0)::numeric * eff.units_sign AS units,
      eff.units_uncertain AS commercial_units_uncertain,
      (eff.units_sign = 1 AND (COALESCE(md.net_amount, 0)::numeric * eff.amount_sign) > 0) AS purchase
    FROM matched_details md
    JOIN period_docs doc ON doc.bsale_id = md.bsale_document_id
    LEFT JOIN doc_refs dr
      ON doc.document_type_id = 2
      AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (
      SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val
    ) rut
    CROSS JOIN LATERAL (
      SELECT * FROM public.proveedores_classify_commune(
        COALESCE(NULLIF(c.commune, ''), NULLIF(c.district, ''), doc.raw_json->>'municipality')
      )
    ) cls
    CROSS JOIN LATERAL (
      SELECT
        CASE WHEN doc.document_type_id IN (1, 5) THEN 1 ELSE -1 END AS amount_sign,
        CASE
          WHEN doc.document_type_id IN (1, 5) THEN 1
          WHEN btrim(COALESCE(dr.reference_code, '')) = '1' THEN -1
          ELSE 0
        END AS units_sign,
        (doc.document_type_id = 2 AND btrim(COALESCE(dr.reference_code, '')) NOT IN ('1', '2', '3')) AS units_uncertain
    ) eff
    WHERE NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  relevant_buyers AS (
    SELECT DISTINCT buyer_key
    FROM period_movements
    WHERE purchase = true
      AND buyer_key IS NOT NULL
      AND zone IN ('NORTE', 'SUR')
  ),
  relevant_buyer_clients AS (
    SELECT DISTINCT
      rb.buyer_key,
      c.bsale_client_id
    FROM relevant_buyers rb
    JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND rb.buyer_key NOT LIKE 'client:%'
      AND public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) = rb.buyer_key
    UNION
    SELECT
      rb.buyer_key,
      substring(rb.buyer_key FROM 8)::bigint AS bsale_client_id
    FROM relevant_buyers rb
    WHERE rb.buyer_key LIKE 'client:%'
  ),
  buyer_prior_history AS (
    SELECT
      rb.buyer_key,
      EXISTS (
        SELECT 1
        FROM relevant_buyer_clients rbc
        JOIN integraciones.bsale_documents doc
          ON doc.company_id = p_company_id
          AND doc.client_id = rbc.bsale_client_id
          AND doc.state = 0
          AND doc.document_type_id IN (1, 5)
          AND doc.emission_date < p_recent_from
        JOIN matched_details md
          ON md.bsale_document_id = doc.bsale_id
          AND COALESCE(md.net_amount, 0) > 0
        WHERE rbc.buyer_key = rb.buyer_key
      ) AS has_prior
    FROM relevant_buyers rb
  ),
  month_series AS (
    SELECT
      to_char(gs::date, 'YYYY-MM') AS month,
      GREATEST(p_from, gs::date)::text AS m_from,
      LEAST(p_to, (gs::date + interval '1 month - 1 day')::date)::text AS m_to,
      (p_from > gs::date OR p_to < (gs::date + interval '1 month - 1 day')::date) AS partial
    FROM generate_series(
      date_trunc('month', p_from)::date,
      date_trunc('month', p_to)::date,
      interval '1 month'
    ) gs
  ),
  zone_list(zone_name) AS (
    VALUES ('NORTE'), ('SUR'), ('AMBOS')
  ),
  zone_movements AS (
    SELECT
      zl.zone_name,
      pm.*
    FROM zone_list zl
    JOIN period_movements pm ON (
      (zl.zone_name = 'AMBOS' AND pm.zone IN ('NORTE', 'SUR'))
      OR (zl.zone_name <> 'AMBOS' AND pm.zone = zl.zone_name)
    )
  ),
  zone_products AS (
    SELECT
      s.zone_name,
      jsonb_agg(
        jsonb_build_object(
          'sku', s.sku,
          'name', s.name,
          'units', s.units,
          'net', s.net
        )
        ORDER BY s.sku
      ) AS products
    FROM (
      SELECT
        zone_name,
        sku,
        MAX(product_name) AS name,
        SUM(units)::float8 AS units,
        SUM(net)::float8 AS net
      FROM zone_movements
      GROUP BY zone_name, sku
    ) s
    GROUP BY s.zone_name
  ),
  zone_months AS (
    SELECT
      zl.zone_name,
      jsonb_agg(
        jsonb_build_object(
          'month', ms.month,
          'net', m_agg.net,
          'partial', ms.partial,
          'from', ms.m_from,
          'to', ms.m_to
        )
        ORDER BY ms.month
      ) AS months
    FROM zone_list zl
    CROSS JOIN month_series ms
    LEFT JOIN (
      SELECT
        zone_name,
        to_char(date, 'YYYY-MM') AS month,
        SUM(net)::float8 AS net
      FROM zone_movements
      GROUP BY zone_name, to_char(date, 'YYYY-MM')
    ) m_agg ON m_agg.zone_name = zl.zone_name AND m_agg.month = ms.month
    GROUP BY zl.zone_name
  ),
  zone_selected_buyers AS (
    SELECT DISTINCT ON (zm.zone_name, zm.buyer_key)
      zm.zone_name,
      zm.buyer_key,
      zm.commune_key,
      zm.commune,
      NOT COALESCE(bph.has_prior, false) AS is_recent
    FROM zone_movements zm
    LEFT JOIN buyer_prior_history bph ON bph.buyer_key = zm.buyer_key
    WHERE zm.purchase = true
      AND zm.buyer_key IS NOT NULL
    ORDER BY zm.zone_name, zm.buyer_key, zm.date ASC, zm.commune_key ASC
  ),
  zone_communes AS (
    SELECT
      c.zone_name,
      jsonb_agg(
        jsonb_build_object(
          'key', c.commune_key,
          'name', c.commune,
          'buyers', c.buyers,
          'recent', c.recent
        )
        ORDER BY c.commune ASC
      ) AS communes,
      SUM(c.buyers)::integer AS total_buyers,
      SUM(c.recent)::integer AS total_recent
    FROM (
      SELECT
        zone_name,
        commune_key,
        MAX(commune) AS commune,
        COUNT(*)::integer AS buyers,
        COUNT(*) FILTER (WHERE is_recent)::integer AS recent
      FROM zone_selected_buyers
      GROUP BY zone_name, commune_key
    ) c
    GROUP BY c.zone_name
  ),
  zone_totals AS (
    SELECT
      zl.zone_name,
      COALESCE(SUM(zm.net), 0)::float8 AS net,
      COALESCE(SUM(zm.units), 0)::float8 AS units,
      COUNT(DISTINCT zm.sku) FILTER (WHERE zm.purchase)::integer AS skus,
      COALESCE(
        array_agg(DISTINCT zm.sku ORDER BY zm.sku) FILTER (WHERE zm.purchase),
        ARRAY[]::text[]
      ) AS sku_codes,
      COUNT(*) FILTER (WHERE zm.commercial_units_uncertain)::integer AS uncertain_lines
    FROM zone_list zl
    LEFT JOIN zone_movements zm ON zm.zone_name = zl.zone_name
    GROUP BY zl.zone_name
  )
  SELECT jsonb_object_agg(
    zl.zone_name,
    jsonb_build_object(
      'products', COALESCE(zp.products, '[]'::jsonb),
      'months', COALESCE(zmo.months, '[]'::jsonb),
      'net', zt.net,
      'units', zt.units,
      'skus', zt.skus,
      'skuCodes', to_jsonb(zt.sku_codes),
      'buyers', COALESCE(zc.total_buyers, 0),
      'recent', COALESCE(zc.total_recent, 0),
      'recentFrom', p_recent_from::text,
      'uncertainCreditNoteLines', zt.uncertain_lines,
      'communes', COALESCE(zc.communes, '[]'::jsonb)
    )
  )
  FROM zone_list zl
  JOIN zone_totals zt ON zt.zone_name = zl.zone_name
  LEFT JOIN zone_products zp ON zp.zone_name = zl.zone_name
  LEFT JOIN zone_months zmo ON zmo.zone_name = zl.zone_name
  LEFT JOIN zone_communes zc ON zc.zone_name = zl.zone_name;
$$;

-- 3. Operación 2: Ranking y evolución por comuna (preserva clasificación histórica global).
CREATE OR REPLACE FUNCTION public.proveedores_growth_commune_analysis_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_from date,
  p_to date,
  p_recent_from date,
  p_commune_key text,
  p_zone text DEFAULT 'AMBOS',
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH supplier_ids AS (
    SELECT p_supplier_id AS id
    UNION
    SELECT s.id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku
    FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE m.company_id = p_company_id
      AND m.is_active = true
      AND m.sku IS NOT NULL
      AND btrim(m.sku) <> ''
  ),
  sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus
    FROM supplier_skus
  ),
  supplier_products AS (
    SELECT
      p.sku,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS product_name,
      p.bsale_variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id
  ),
  variant_map AS (
    SELECT DISTINCT ON (p.bsale_variant_id)
      p.bsale_variant_id AS variant_id,
      p.sku,
      p.product_name
    FROM supplier_products p
    WHERE p.bsale_variant_id IS NOT NULL
    ORDER BY p.bsale_variant_id, p.sku DESC
  ),
  variant_list AS (
    SELECT COALESCE(array_agg(variant_id), ARRAY[]::integer[]) AS variant_ids
    FROM variant_map
  ),
  matched_details AS (
    SELECT
      d.bsale_id,
      d.bsale_document_id,
      sp.sku,
      sp.product_name,
      d.quantity,
      d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    JOIN supplier_products sp ON sp.sku = d.variant_code
    WHERE d.company_id = p_company_id
      AND cardinality(sl.skus) > 0
      AND d.variant_code = ANY(sl.skus)
    UNION ALL
    SELECT
      d.bsale_id,
      d.bsale_document_id,
      vm.sku,
      vm.product_name,
      d.quantity,
      d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    CROSS JOIN variant_list vl
    JOIN variant_map vm ON vm.variant_id = d.variant_id
    WHERE d.company_id = p_company_id
      AND cardinality(vl.variant_ids) > 0
      AND d.variant_id = ANY(vl.variant_ids)
      AND NOT COALESCE(d.variant_code = ANY(sl.skus), false)
  ),
  period_docs AS (
    SELECT DISTINCT
      doc.bsale_id,
      doc.document_type_id,
      doc.emission_date,
      doc.client_id,
      doc.raw_json
    FROM integraciones.bsale_documents doc
    JOIN matched_details md ON md.bsale_document_id = doc.bsale_id
    WHERE doc.company_id = p_company_id
      AND doc.state = 0
      AND doc.document_type_id IN (1, 2, 5)
      AND doc.emission_date >= p_from
      AND doc.emission_date <= p_to
  ),
  doc_refs AS (
    SELECT DISTINCT ON (r.bsale_document_id)
      r.bsale_document_id,
      r.reference_code,
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc
      ON ref_doc.company_id = p_company_id
      AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id
      AND r.bsale_document_id IN (SELECT bsale_id FROM period_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ),
  period_movements AS (
    SELECT
      doc.emission_date AS date,
      cls.zone,
      cls.commune_key,
      cls.commune_name AS commune,
      COALESCE(
        rut.val,
        CASE WHEN doc.client_id IS NOT NULL THEN 'client:' || doc.client_id::text ELSE NULL END
      ) AS buyer_key,
      md.sku,
      md.product_name,
      COALESCE(md.net_amount, 0)::numeric * eff.amount_sign AS net,
      COALESCE(md.quantity, 0)::numeric * eff.units_sign AS units,
      eff.units_uncertain AS commercial_units_uncertain,
      (eff.units_sign = 1 AND (COALESCE(md.net_amount, 0)::numeric * eff.amount_sign) > 0) AS purchase
    FROM matched_details md
    JOIN period_docs doc ON doc.bsale_id = md.bsale_document_id
    LEFT JOIN doc_refs dr
      ON doc.document_type_id = 2
      AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (
      SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val
    ) rut
    CROSS JOIN LATERAL (
      SELECT * FROM public.proveedores_classify_commune(
        COALESCE(NULLIF(c.commune, ''), NULLIF(c.district, ''), doc.raw_json->>'municipality')
      )
    ) cls
    CROSS JOIN LATERAL (
      SELECT
        CASE WHEN doc.document_type_id IN (1, 5) THEN 1 ELSE -1 END AS amount_sign,
        CASE
          WHEN doc.document_type_id IN (1, 5) THEN 1
          WHEN btrim(COALESCE(dr.reference_code, '')) = '1' THEN -1
          ELSE 0
        END AS units_sign,
        (doc.document_type_id = 2 AND btrim(COALESCE(dr.reference_code, '')) NOT IN ('1', '2', '3')) AS units_uncertain
    ) eff
    WHERE cls.commune_key = p_commune_key
      AND (
        (p_zone = 'AMBOS' AND cls.zone IN ('NORTE', 'SUR'))
        OR (p_zone <> 'AMBOS' AND cls.zone = p_zone)
      )
      AND NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  relevant_buyers AS (
    SELECT DISTINCT buyer_key
    FROM period_movements
    WHERE purchase = true
      AND buyer_key IS NOT NULL
  ),
  relevant_buyer_clients AS (
    SELECT DISTINCT
      rb.buyer_key,
      c.bsale_client_id
    FROM relevant_buyers rb
    JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND rb.buyer_key NOT LIKE 'client:%'
      AND public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) = rb.buyer_key
    UNION
    SELECT
      rb.buyer_key,
      substring(rb.buyer_key FROM 8)::bigint AS bsale_client_id
    FROM relevant_buyers rb
    WHERE rb.buyer_key LIKE 'client:%'
  ),
  buyer_prior_history AS (
    SELECT
      rb.buyer_key,
      EXISTS (
        SELECT 1
        FROM relevant_buyer_clients rbc
        JOIN integraciones.bsale_documents doc
          ON doc.company_id = p_company_id
          AND doc.client_id = rbc.bsale_client_id
          AND doc.state = 0
          AND doc.document_type_id IN (1, 5)
          AND doc.emission_date < p_recent_from
        JOIN matched_details md
          ON md.bsale_document_id = doc.bsale_id
          AND COALESCE(md.net_amount, 0) > 0
        WHERE rbc.buyer_key = rb.buyer_key
      ) AS has_prior
    FROM relevant_buyers rb
  ),
  month_series AS (
    SELECT
      to_char(gs::date, 'YYYY-MM') AS month,
      GREATEST(p_from, gs::date)::text AS m_from,
      LEAST(p_to, (gs::date + interval '1 month - 1 day')::date)::text AS m_to,
      (p_from > gs::date OR p_to < (gs::date + interval '1 month - 1 day')::date) AS partial
    FROM generate_series(
      date_trunc('month', p_from)::date,
      date_trunc('month', p_to)::date,
      interval '1 month'
    ) gs
  ),
  products_agg AS (
    SELECT jsonb_agg(
      jsonb_build_object(
        'sku', s.sku,
        'name', s.name,
        'units', s.units,
        'net', s.net
      )
      ORDER BY s.sku
    ) AS products
    FROM (
      SELECT
        sku,
        MAX(product_name) AS name,
        SUM(units)::float8 AS units,
        SUM(net)::float8 AS net
      FROM period_movements
      GROUP BY sku
    ) s
  ),
  months_agg AS (
    SELECT jsonb_agg(
      jsonb_build_object(
        'month', ms.month,
        'net', m_agg.net,
        'partial', ms.partial,
        'from', ms.m_from,
        'to', ms.m_to
      )
      ORDER BY ms.month
    ) AS months
    FROM month_series ms
    LEFT JOIN (
      SELECT
        to_char(date, 'YYYY-MM') AS month,
        SUM(net)::float8 AS net
      FROM period_movements
      GROUP BY to_char(date, 'YYYY-MM')
    ) m_agg ON m_agg.month = ms.month
  ),
  selected_buyers AS (
    SELECT DISTINCT ON (pm.buyer_key)
      pm.buyer_key,
      pm.commune_key,
      pm.commune,
      NOT COALESCE(bph.has_prior, false) AS is_recent
    FROM period_movements pm
    LEFT JOIN buyer_prior_history bph ON bph.buyer_key = pm.buyer_key
    WHERE pm.purchase = true
      AND pm.buyer_key IS NOT NULL
    ORDER BY pm.buyer_key, pm.date ASC, pm.commune_key ASC
  ),
  communes_agg AS (
    SELECT
      jsonb_agg(
        jsonb_build_object(
          'key', c.commune_key,
          'name', c.commune,
          'buyers', c.buyers,
          'recent', c.recent
        )
        ORDER BY c.commune ASC
      ) AS communes,
      SUM(c.buyers)::integer AS total_buyers,
      SUM(c.recent)::integer AS total_recent
    FROM (
      SELECT
        commune_key,
        MAX(commune) AS commune,
        COUNT(*)::integer AS buyers,
        COUNT(*) FILTER (WHERE is_recent)::integer AS recent
      FROM selected_buyers
      GROUP BY commune_key
    ) c
  ),
  totals_agg AS (
    SELECT
      COALESCE(SUM(net), 0)::float8 AS net,
      COALESCE(SUM(units), 0)::float8 AS units,
      COUNT(DISTINCT sku) FILTER (WHERE purchase)::integer AS skus,
      COALESCE(
        array_agg(DISTINCT sku ORDER BY sku) FILTER (WHERE purchase),
        ARRAY[]::text[]
      ) AS sku_codes,
      COUNT(*) FILTER (WHERE commercial_units_uncertain)::integer AS uncertain_lines
    FROM period_movements
  )
  SELECT jsonb_build_object(
    'products', COALESCE(pa.products, '[]'::jsonb),
    'months', COALESCE(ma.months, '[]'::jsonb),
    'net', ta.net,
    'units', ta.units,
    'skus', ta.skus,
    'skuCodes', to_jsonb(ta.sku_codes),
    'buyers', COALESCE(ca.total_buyers, 0),
    'recent', COALESCE(ca.total_recent, 0),
    'recentFrom', p_recent_from::text,
    'uncertainCreditNoteLines', ta.uncertain_lines,
    'communes', COALESCE(ca.communes, '[]'::jsonb)
  )
  FROM totals_agg ta
  CROSS JOIN products_agg pa
  CROSS JOIN months_agg ma
  CROSS JOIN communes_agg ca;
$$;

-- 4. Operación 3: Comparación semestral por comuna (preserva clasificación histórica global).
CREATE OR REPLACE FUNCTION public.proveedores_growth_comparison_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_first_from date,
  p_first_to date,
  p_second_from date,
  p_second_to date,
  p_recent_from date,
  p_commune_key text,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH supplier_ids AS (
    SELECT p_supplier_id AS id
    UNION
    SELECT s.id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku
    FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE m.company_id = p_company_id
      AND m.is_active = true
      AND m.sku IS NOT NULL
      AND btrim(m.sku) <> ''
  ),
  sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus
    FROM supplier_skus
  ),
  supplier_products AS (
    SELECT
      p.sku,
      p.bsale_variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id
  ),
  variant_map AS (
    SELECT DISTINCT ON (p.bsale_variant_id)
      p.bsale_variant_id AS variant_id,
      p.sku
    FROM supplier_products p
    WHERE p.bsale_variant_id IS NOT NULL
    ORDER BY p.bsale_variant_id, p.sku DESC
  ),
  variant_list AS (
    SELECT COALESCE(array_agg(variant_id), ARRAY[]::integer[]) AS variant_ids
    FROM variant_map
  ),
  matched_details AS (
    SELECT
      d.bsale_id,
      d.bsale_document_id,
      d.quantity,
      d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    WHERE d.company_id = p_company_id
      AND cardinality(sl.skus) > 0
      AND d.variant_code = ANY(sl.skus)
    UNION ALL
    SELECT
      d.bsale_id,
      d.bsale_document_id,
      d.quantity,
      d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    CROSS JOIN variant_list vl
    WHERE d.company_id = p_company_id
      AND cardinality(vl.variant_ids) > 0
      AND d.variant_id = ANY(vl.variant_ids)
      AND NOT COALESCE(d.variant_code = ANY(sl.skus), false)
  ),
  period_docs AS (
    SELECT DISTINCT
      doc.bsale_id,
      doc.document_type_id,
      doc.emission_date,
      doc.client_id,
      doc.raw_json
    FROM integraciones.bsale_documents doc
    JOIN matched_details md ON md.bsale_document_id = doc.bsale_id
    WHERE doc.company_id = p_company_id
      AND doc.state = 0
      AND doc.document_type_id IN (1, 2, 5)
      AND doc.emission_date >= p_first_from
      AND doc.emission_date <= p_second_to
  ),
  doc_refs AS (
    SELECT DISTINCT ON (r.bsale_document_id)
      r.bsale_document_id,
      r.reference_code,
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc
      ON ref_doc.company_id = p_company_id
      AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id
      AND r.bsale_document_id IN (SELECT bsale_id FROM period_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ),
  commune_movements AS (
    SELECT
      md.bsale_id AS detail_bsale_id,
      doc.emission_date AS date,
      cls.commune_key,
      cls.commune_name AS commune,
      COALESCE(
        rut.val,
        CASE WHEN doc.client_id IS NOT NULL THEN 'client:' || doc.client_id::text ELSE NULL END
      ) AS buyer_key,
      COALESCE(
        NULLIF(btrim(c.business_name), ''),
        NULLIF(btrim(c.company), ''),
        NULLIF(btrim(concat_ws(' ', NULLIF(btrim(c.first_name), ''), NULLIF(btrim(c.last_name), ''))), ''),
        rut.val,
        CASE WHEN doc.client_id IS NOT NULL THEN 'Cliente ' || doc.client_id::text ELSE 'Cliente sin identificación' END
      ) AS client_name,
      COALESCE(md.net_amount, 0)::numeric * eff.amount_sign AS net,
      COALESCE(md.quantity, 0)::numeric * eff.units_sign AS units,
      (eff.units_sign = 1 AND (COALESCE(md.net_amount, 0)::numeric * eff.amount_sign) > 0) AS purchase
    FROM matched_details md
    JOIN period_docs doc ON doc.bsale_id = md.bsale_document_id
    LEFT JOIN doc_refs dr
      ON doc.document_type_id = 2
      AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (
      SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val
    ) rut
    CROSS JOIN LATERAL (
      SELECT * FROM public.proveedores_classify_commune(
        COALESCE(NULLIF(c.commune, ''), NULLIF(c.district, ''), doc.raw_json->>'municipality')
      )
    ) cls
    CROSS JOIN LATERAL (
      SELECT
        CASE WHEN doc.document_type_id IN (1, 5) THEN 1 ELSE -1 END AS amount_sign,
        CASE
          WHEN doc.document_type_id IN (1, 5) THEN 1
          WHEN btrim(COALESCE(dr.reference_code, '')) = '1' THEN -1
          ELSE 0
        END AS units_sign
    ) eff
    WHERE cls.commune_key = p_commune_key
      AND NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  commune_info AS (
    SELECT commune AS commune_name
    FROM commune_movements
    ORDER BY detail_bsale_id ASC
    LIMIT 1
  ),
  relevant_buyers AS (
    SELECT DISTINCT buyer_key
    FROM commune_movements
    WHERE purchase = true
      AND buyer_key IS NOT NULL
  ),
  relevant_buyer_clients AS (
    SELECT DISTINCT
      rb.buyer_key,
      c.bsale_client_id
    FROM relevant_buyers rb
    JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND rb.buyer_key NOT LIKE 'client:%'
      AND public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) = rb.buyer_key
    UNION
    SELECT
      rb.buyer_key,
      substring(rb.buyer_key FROM 8)::bigint AS bsale_client_id
    FROM relevant_buyers rb
    WHERE rb.buyer_key LIKE 'client:%'
  ),
  buyer_prior_history AS (
    SELECT
      rb.buyer_key,
      EXISTS (
        SELECT 1
        FROM relevant_buyer_clients rbc
        JOIN integraciones.bsale_documents doc
          ON doc.company_id = p_company_id
          AND doc.client_id = rbc.bsale_client_id
          AND doc.state = 0
          AND doc.document_type_id IN (1, 5)
          AND doc.emission_date < p_recent_from
        JOIN matched_details md
          ON md.bsale_document_id = doc.bsale_id
          AND COALESCE(md.net_amount, 0) > 0
        WHERE rbc.buyer_key = rb.buyer_key
      ) AS has_prior
    FROM relevant_buyers rb
  ),
  periods_meta(key, title, p_from, p_to, days, only_recent, ord) AS (
    VALUES
      ('firstSemester', 'Primer semestre', p_first_from, p_first_to, (p_first_to - p_first_from + 1), false, 1),
      ('secondSemester', 'Segundo semestre', p_second_from, p_second_to, (p_second_to - p_second_from + 1), false, 2),
      ('recent', 'Compradores incorporados · últimos 3 meses', p_recent_from, p_second_to, (p_second_to - p_recent_from + 1), true, 3)
  ),
  period_buyers AS (
    SELECT DISTINCT
      pm.key,
      cm.buyer_key
    FROM periods_meta pm
    JOIN commune_movements cm
      ON cm.date >= pm.p_from
      AND cm.date <= pm.p_to
      AND cm.purchase = true
      AND cm.buyer_key IS NOT NULL
  ),
  period_clients AS (
    SELECT
      pm.key,
      pm.days,
      pm.only_recent,
      cm.buyer_key,
      (array_agg(cm.client_name ORDER BY cm.detail_bsale_id ASC))[1] AS name,
      (array_agg(cm.commune ORDER BY cm.detail_bsale_id ASC))[1] AS commune,
      SUM(cm.net)::float8 AS net,
      SUM(cm.units)::float8 AS units,
      NOT COALESCE(bph.has_prior, false) AS is_recent
    FROM periods_meta pm
    JOIN period_buyers pb ON pb.key = pm.key
    JOIN commune_movements cm
      ON cm.date >= pm.p_from
      AND cm.date <= pm.p_to
      AND cm.buyer_key = pb.buyer_key
    LEFT JOIN buyer_prior_history bph ON bph.buyer_key = cm.buyer_key
    GROUP BY pm.key, pm.days, pm.only_recent, cm.buyer_key, bph.has_prior
  ),
  filtered_clients AS (
    SELECT
      *,
      round(((net / days::float8) * 365.0 / 12.0)::numeric, 2)::float8 AS monthly_equivalent
    FROM period_clients
    WHERE NOT only_recent OR is_recent = true
  ),
  period_summaries AS (
    SELECT
      pm.ord,
      jsonb_build_object(
        'key', pm.key,
        'title', pm.title,
        'from', pm.p_from::text,
        'to', pm.p_to::text,
        'days', pm.days,
        'buyers', COALESCE(COUNT(fc.buyer_key), 0)::integer,
        'net', COALESCE(SUM(fc.net), 0)::float8,
        'units', COALESCE(SUM(fc.units), 0)::float8,
        'monthlyEquivalent', round(((COALESCE(SUM(fc.net), 0)::float8 / pm.days::float8) * 365.0 / 12.0)::numeric, 2)::float8,
        'clients', COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'buyerKey', fc.buyer_key,
              'name', fc.name,
              'commune', fc.commune,
              'net', fc.net,
              'units', fc.units,
              'isRecent', fc.is_recent,
              'monthlyEquivalent', fc.monthly_equivalent
            )
            ORDER BY fc.net DESC, fc.name ASC
          ) FILTER (WHERE fc.buyer_key IS NOT NULL),
          '[]'::jsonb
        )
      ) AS payload
    FROM periods_meta pm
    LEFT JOIN filtered_clients fc ON fc.key = pm.key
    GROUP BY pm.ord, pm.key, pm.title, pm.p_from, pm.p_to, pm.days
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM commune_info) THEN NULL
    ELSE jsonb_build_object(
      'communeKey', p_commune_key,
      'commune', (SELECT commune_name FROM commune_info),
      'historyNote', 'Primera compra válida observada en el historial disponible; no implica cliente nuevo histórico.',
      'periods', (SELECT jsonb_agg(payload ORDER BY ord) FROM period_summaries)
    )
  END;
$$;

-- 5. Operación 4: Detalle individual del cliente (totales de 12 meses; semestres completos y últimos 3 meses como subconjunto del segundo semestre).
CREATE OR REPLACE FUNCTION public.proveedores_growth_customer_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_first_from date,
  p_to date,
  p_second_from date,
  p_recent_from date,
  p_customer_key text,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH supplier_ids AS (
    SELECT p_supplier_id AS id
    UNION
    SELECT s.id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku
    FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE m.company_id = p_company_id
      AND m.is_active = true
      AND m.sku IS NOT NULL
      AND btrim(m.sku) <> ''
  ),
  sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus
    FROM supplier_skus
  ),
  supplier_products AS (
    SELECT
      p.sku,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS product_name,
      p.bsale_variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id
  ),
  variant_map AS (
    SELECT DISTINCT ON (p.bsale_variant_id)
      p.bsale_variant_id AS variant_id,
      p.sku,
      p.product_name
    FROM supplier_products p
    WHERE p.bsale_variant_id IS NOT NULL
    ORDER BY p.bsale_variant_id, p.sku DESC
  ),
  variant_list AS (
    SELECT COALESCE(array_agg(variant_id), ARRAY[]::integer[]) AS variant_ids
    FROM variant_map
  ),
  target_clients AS (
    SELECT
      c.bsale_client_id,
      public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS rut,
      c.business_name,
      c.company,
      c.first_name,
      c.last_name,
      c.commune,
      c.district
    FROM integraciones.bsale_clients c
    WHERE c.company_id = p_company_id
      AND (
        (p_customer_key LIKE 'client:%' AND c.bsale_client_id = substring(p_customer_key FROM 8)::bigint)
        OR (
          p_customer_key NOT LIKE 'client:%'
          AND public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) = p_customer_key
        )
      )
  ),
  candidate_docs AS (
    SELECT
      doc.bsale_id,
      doc.document_type_id,
      doc.emission_date,
      doc.client_id,
      doc.raw_json,
      tc.rut,
      tc.business_name,
      tc.company,
      tc.first_name,
      tc.last_name,
      tc.commune,
      tc.district
    FROM integraciones.bsale_documents doc
    LEFT JOIN target_clients tc ON tc.bsale_client_id = doc.client_id
    WHERE doc.company_id = p_company_id
      AND doc.state = 0
      AND doc.document_type_id IN (1, 2, 5)
      AND doc.emission_date >= p_first_from
      AND doc.emission_date <= p_to
      AND (
        doc.client_id IN (SELECT bsale_client_id FROM target_clients)
        OR (p_customer_key LIKE 'client:%' AND doc.client_id = substring(p_customer_key FROM 8)::bigint)
      )
      AND COALESCE(
        tc.rut,
        CASE WHEN doc.client_id IS NOT NULL THEN 'client:' || doc.client_id::text ELSE NULL END
      ) = p_customer_key
      AND NOT (tc.rut IS NOT NULL AND tc.rut = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  doc_refs AS (
    SELECT DISTINCT ON (r.bsale_document_id)
      r.bsale_document_id,
      r.reference_code,
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc
      ON ref_doc.company_id = p_company_id
      AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id
      AND r.bsale_document_id IN (SELECT bsale_id FROM candidate_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ),
  customer_rows AS (
    SELECT
      d.bsale_id AS detail_bsale_id,
      doc.emission_date AS date,
      COALESCE(sp_code.sku, vm.sku) AS sku,
      COALESCE(sp_code.product_name, vm.product_name) AS product_name,
      COALESCE(
        NULLIF(btrim(doc.business_name), ''),
        NULLIF(btrim(doc.company), ''),
        NULLIF(btrim(concat_ws(' ', NULLIF(btrim(doc.first_name), ''), NULLIF(btrim(doc.last_name), ''))), ''),
        doc.rut,
        CASE WHEN doc.client_id IS NOT NULL THEN 'Cliente ' || doc.client_id::text ELSE 'Cliente sin identificación' END
      ) AS client_name,
      cls.commune_name AS commune,
      COALESCE(d.net_amount, 0)::numeric * eff.amount_sign AS net,
      COALESCE(d.quantity, 0)::numeric * eff.units_sign AS units,
      (eff.units_sign = 1 AND (COALESCE(d.net_amount, 0)::numeric * eff.amount_sign) > 0) AS purchase
    FROM candidate_docs doc
    JOIN integraciones.bsale_document_details d
      ON d.company_id = p_company_id
      AND d.bsale_document_id = doc.bsale_id
    LEFT JOIN supplier_products sp_code
      ON sp_code.sku = NULLIF(btrim(d.variant_code), '')
    LEFT JOIN variant_map vm
      ON sp_code.sku IS NULL AND vm.variant_id = d.variant_id
    LEFT JOIN doc_refs dr
      ON doc.document_type_id = 2
      AND dr.bsale_document_id = doc.bsale_id
    CROSS JOIN LATERAL (
      SELECT * FROM public.proveedores_classify_commune(
        COALESCE(NULLIF(doc.commune, ''), NULLIF(doc.district, ''), doc.raw_json->>'municipality')
      )
    ) cls
    CROSS JOIN LATERAL (
      SELECT
        CASE WHEN doc.document_type_id IN (1, 5) THEN 1 ELSE -1 END AS amount_sign,
        CASE
          WHEN doc.document_type_id IN (1, 5) THEN 1
          WHEN btrim(COALESCE(dr.reference_code, '')) = '1' THEN -1
          ELSE 0
        END AS units_sign
    ) eff
    WHERE COALESCE(sp_code.sku, vm.sku) IS NOT NULL
      AND NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
  ),
  has_prior_purchase AS (
    SELECT EXISTS (
      SELECT 1
      FROM integraciones.bsale_documents doc
      CROSS JOIN sku_list sl
      CROSS JOIN variant_list vl
      JOIN integraciones.bsale_document_details d
        ON d.company_id = p_company_id
        AND d.bsale_document_id = doc.bsale_id
      WHERE doc.company_id = p_company_id
        AND doc.state = 0
        AND doc.document_type_id IN (1, 5)
        AND doc.emission_date < p_recent_from
        AND NOT (p_customer_key = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
        AND (
          doc.client_id IN (SELECT tc.bsale_client_id FROM target_clients tc)
          OR (p_customer_key LIKE 'client:%' AND doc.client_id = substring(p_customer_key FROM 8)::bigint)
        )
        AND COALESCE(d.net_amount, 0) > 0
        AND (
          (cardinality(sl.skus) > 0 AND d.variant_code = ANY(sl.skus))
          OR (cardinality(vl.variant_ids) > 0 AND d.variant_id = ANY(vl.variant_ids))
        )
    ) AS has_prior
  ),
  header_info AS (
    SELECT
      (array_agg(client_name ORDER BY detail_bsale_id ASC))[1] AS name,
      (array_agg(commune ORDER BY detail_bsale_id ASC))[1] AS commune,
      BOOL_OR(purchase AND date >= p_recent_from) AS bought_recent,
      COALESCE(SUM(units), 0)::float8 AS total_units,
      COALESCE(SUM(net), 0)::float8 AS total_net,
      COUNT(*) AS row_count
    FROM customer_rows
  ),
  products_agg AS (
    SELECT
      sku,
      MAX(product_name) AS name,
      COALESCE(SUM(units) FILTER (WHERE date >= p_first_from AND date < p_second_from), 0)::float8 AS p0_units,
      COALESCE(SUM(net) FILTER (WHERE date >= p_first_from AND date < p_second_from), 0)::float8 AS p0_net,
      COALESCE(SUM(units) FILTER (WHERE date >= p_second_from AND date <= p_to), 0)::float8 AS p1_units,
      COALESCE(SUM(net) FILTER (WHERE date >= p_second_from AND date <= p_to), 0)::float8 AS p1_net,
      COALESCE(SUM(units) FILTER (WHERE date >= p_recent_from AND date <= p_to), 0)::float8 AS p2_units,
      COALESCE(SUM(net) FILTER (WHERE date >= p_recent_from AND date <= p_to), 0)::float8 AS p2_net,
      COALESCE(SUM(units), 0)::float8 AS units,
      COALESCE(SUM(net), 0)::float8 AS net
    FROM customer_rows
    GROUP BY sku
  )
  SELECT CASE
    WHEN hi.row_count = 0 THEN NULL
    ELSE jsonb_build_object(
      'buyerKey', p_customer_key,
      'name', hi.name,
      'commune', hi.commune,
      'recent', (COALESCE(hi.bought_recent, false) AND NOT hpp.has_prior),
      'units', hi.total_units,
      'net', hi.total_net,
      'skuCount', (SELECT COUNT(*)::integer FROM products_agg),
      'products', COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'sku', pa.sku,
              'name', pa.name,
              'periods', jsonb_build_array(
                jsonb_build_object('units', pa.p0_units, 'net', pa.p0_net),
                jsonb_build_object('units', pa.p1_units, 'net', pa.p1_net),
                jsonb_build_object('units', pa.p2_units, 'net', pa.p2_net)
              ),
              'units', pa.units,
              'net', pa.net
            )
            ORDER BY pa.net DESC, pa.sku ASC
          )
          FROM products_agg pa
        ),
        '[]'::jsonb
      )
    )
  END
  FROM header_info hi
  CROSS JOIN has_prior_purchase hpp;
$$;

-- 6. Permisos estrictos: solo service_role.
REVOKE ALL ON FUNCTION public.proveedores_norm_key(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_norm_key(text) TO service_role;

REVOKE ALL ON FUNCTION public.proveedores_canonical_rut(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_canonical_rut(text) TO service_role;

REVOKE ALL ON FUNCTION public.proveedores_classify_commune(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_classify_commune(text) TO service_role;

REVOKE ALL ON FUNCTION public.proveedores_growth_overview_v1(uuid, uuid, date, date, date, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_growth_overview_v1(uuid, uuid, date, date, date, text[]) TO service_role;

REVOKE ALL ON FUNCTION public.proveedores_growth_commune_analysis_v1(uuid, uuid, date, date, date, text, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_growth_commune_analysis_v1(uuid, uuid, date, date, date, text, text, text[]) TO service_role;

REVOKE ALL ON FUNCTION public.proveedores_growth_comparison_v1(uuid, uuid, date, date, date, date, date, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_growth_comparison_v1(uuid, uuid, date, date, date, date, date, text, text[]) TO service_role;

REVOKE ALL ON FUNCTION public.proveedores_growth_customer_v1(uuid, uuid, date, date, date, date, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_growth_customer_v1(uuid, uuid, date, date, date, date, text, text[]) TO service_role;
