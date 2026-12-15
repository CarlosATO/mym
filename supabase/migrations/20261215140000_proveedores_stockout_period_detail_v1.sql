-- Detalle de lectura bajo demanda. No aplicar sin autorización.
CREATE FUNCTION public.proveedores_stockout_period_detail_v1(
  p_company_id uuid, p_supplier_id uuid, p_from date, p_to date, p_sku text DEFAULT NULL
)
RETURNS TABLE (
  sku text, description text, start_date date, end_date date,
  observed_days integer, evidence_levels text[], last_evidence_date date,
  stock_available numeric, stock_synced_at timestamptz,
  snapshots_from date, coverage_to date, observed_days_count integer, unknown_days_count integer
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH supplier_ids AS (
    SELECT s.id FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id AND s.id = p_supplier_id
    UNION
    SELECT s.id FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
      AND EXISTS (SELECT 1 FROM adquisiciones.suppliers root WHERE root.company_id = p_company_id AND root.id = p_supplier_id)
  ), products AS (
    SELECT DISTINCT p.sku, p.bsale_variant_id AS variant_id,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS description
    FROM adquisiciones.products p
    WHERE p.company_id = p_company_id
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
      AND p.bsale_variant_id IS NOT NULL
      AND (p_sku IS NULL OR p.sku = p_sku)
      AND EXISTS (SELECT 1 FROM adquisiciones.product_supplier_mappings m
        JOIN supplier_ids s ON s.id = m.supplier_id
        WHERE m.company_id = p_company_id AND m.is_active = true AND btrim(m.sku) = p.sku)
  ), variant_map AS (
    SELECT DISTINCT ON (variant_id) variant_id, sku, description
    FROM products ORDER BY variant_id, sku COLLATE "C" DESC, description
  ), intervals AS (
    SELECT vm.sku, vm.description, i.evidence_level, i.end_date AS evidence_end,
      GREATEST(i.start_date, p_from) AS starts,
      LEAST(i.end_date, p_to) AS ends
    FROM variant_map vm
    JOIN integraciones.bsale_stock_break_intervals_12m i
      ON i.company_id = p_company_id AND i.variant_id = vm.variant_id
    WHERE p_from <= p_to AND p_to - p_from <= 365
      AND i.start_date <= p_to AND i.end_date >= p_from
  ), aggregated AS (
    SELECT i.sku, min(i.description) AS description, min(i.starts) AS starts,
      max(i.ends) AS ends, max(i.evidence_end) AS last_evidence_date,
      array_agg(DISTINCT i.evidence_level ORDER BY i.evidence_level) AS levels,
      range_agg(daterange(i.starts, i.ends, '[]')) FILTER (WHERE i.evidence_level = 'OBSERVED') AS observed_ranges
    FROM intervals i GROUP BY i.sku
  ), stock AS (
    SELECT vm.sku,
      CASE WHEN count(c.variant_id) = count(*) AND NOT bool_or(c.quantity_available IS NULL)
        THEN sum(c.quantity_available)::numeric ELSE NULL END AS available,
      CASE WHEN count(c.variant_id) = count(*) THEN min(c.synced_at) ELSE NULL END AS synced_at
    FROM variant_map vm JOIN aggregated a ON a.sku = vm.sku
    LEFT JOIN integraciones.bsale_stock_current c
      ON c.company_id = p_company_id AND c.variant_id = vm.variant_id AND c.office_id = 1
    GROUP BY vm.sku
  ), coverage AS (
    SELECT vm.sku, min(c.snapshots_from) AS snapshots_from, max(c.coverage_to) AS coverage_to,
      CASE WHEN count(*) = 1 THEN max(c.observed_days_count) ELSE NULL END AS observed_days_count,
      CASE WHEN count(*) = 1 THEN max(c.unknown_days_count) ELSE NULL END AS unknown_days_count
    FROM variant_map vm JOIN aggregated a ON a.sku = vm.sku
    LEFT JOIN integraciones.bsale_stock_break_coverage_12m c
      ON c.company_id = p_company_id AND c.variant_id = vm.variant_id AND c.office_id = 1
    GROUP BY vm.sku
  )
  SELECT a.sku, a.description, a.starts, a.ends,
    COALESCE((SELECT sum(upper(r) - lower(r))::integer FROM unnest(a.observed_ranges) r), 0),
    a.levels, a.last_evidence_date, s.available, s.synced_at,
    c.snapshots_from, c.coverage_to, c.observed_days_count, c.unknown_days_count
  FROM aggregated a LEFT JOIN stock s ON s.sku = a.sku LEFT JOIN coverage c ON c.sku = a.sku
  ORDER BY a.sku;
$$;
REVOKE ALL ON FUNCTION public.proveedores_stockout_period_detail_v1(uuid, uuid, date, date, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_stockout_period_detail_v1(uuid, uuid, date, date, text) TO service_role;
