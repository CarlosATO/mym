-- PROV-04.3: Ranking consolidado de productos por proveedor y serie individual por SKU (Compras y stock).
-- Seguridad: STABLE, SECURITY INVOKER, SET search_path = '', ejecución exclusiva para service_role.
-- Nota: No aplicar migración remota sin autorización explícita.

CREATE OR REPLACE FUNCTION public.proveedores_product_ranking_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_from date,
  p_to date,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS TABLE (
  sku text,
  description text,
  variant_id integer,
  units_sold numeric,
  units_uncertain boolean,
  sales_net numeric,
  cogs_net numeric,
  profit_net numeric,
  margin_pct numeric,
  cogs_complete boolean,
  stock_available numeric,
  stockout_days integer
)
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
  supplier_products AS (
    SELECT
      p.sku,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS description,
      p.bsale_variant_id AS variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id
      -- Excluir registro de prueba confirmado (SKU 11 'Prueba 2', sin espejo Bsale ni movimientos)
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
  ),
  sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus FROM supplier_skus
  ),
  variant_map AS (
    SELECT DISTINCT ON (p.variant_id)
      p.variant_id,
      p.sku
    FROM supplier_products p
    WHERE p.variant_id IS NOT NULL
    ORDER BY p.variant_id, p.sku DESC
  ),
  variant_list AS (
    SELECT COALESCE(array_agg(variant_id), ARRAY[]::integer[]) AS variant_ids FROM variant_map
  ),
  matched_details AS (
    SELECT
      d.bsale_document_id,
      sp.sku,
      sp.variant_id,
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
      d.bsale_document_id,
      vm.sku,
      vm.variant_id,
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
      doc.client_id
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
  eligible_docs AS (
    SELECT
      doc.bsale_id,
      doc.document_type_id,
      dr.reference_code
    FROM period_docs doc
    LEFT JOIN doc_refs dr
      ON doc.document_type_id = 2
      AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (
      SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val
    ) rut
    WHERE NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  sales_by_sku AS (
    SELECT
      md.sku,
      ROUND(
        SUM(
          COALESCE(md.net_amount, 0)::numeric *
          CASE WHEN ed.document_type_id IN (1, 5) THEN 1 ELSE -1 END
        ),
        2
      ) AS sales_net,
      SUM(
        COALESCE(md.quantity, 0)::numeric *
        CASE
          WHEN ed.document_type_id IN (1, 5) THEN 1
          WHEN btrim(COALESCE(ed.reference_code, '')) = '1' THEN -1
          ELSE 0
        END
      ) AS units_sold,
      bool_or(
        ed.document_type_id = 2
        AND btrim(COALESCE(ed.reference_code, '')) NOT IN ('1', '2', '3')
      ) AS units_uncertain,
      COUNT(*) AS movement_count,
      COUNT(DISTINCT ed.bsale_id) FILTER (WHERE ed.document_type_id IN (1, 5)) AS gross_doc_count,
      COUNT(DISTINCT ed.bsale_id) FILTER (WHERE ed.document_type_id = 2) AS nc_doc_count
    FROM matched_details md
    JOIN eligible_docs ed ON ed.bsale_id = md.bsale_document_id
    GROUP BY md.sku
  ),
  gross_cogs_by_variant AS (
    SELECT
      cd.bsale_variant_id AS variant_id,
      SUM(COALESCE(cd.total_cost, 0)::numeric) AS gross_cogs_net,
      COUNT(DISTINCT ed.bsale_id) AS cogs_doc_count
    FROM (SELECT DISTINCT bsale_id FROM eligible_docs WHERE document_type_id IN (1, 5)) ed
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    JOIN integraciones.bsale_document_costs bc
      ON bc.company_id = p_company_id
      AND bc.bsale_document_id = ed.bsale_id
      AND bc.status IN ('OBSERVED', 'ZERO_WITH_EVIDENCE')
    JOIN integraciones.bsale_document_cost_details cd
      ON cd.company_id = p_company_id
      AND cd.bsale_document_id = ed.bsale_id
      AND cd.bsale_variant_id = ANY(vl.variant_ids)
    GROUP BY cd.bsale_variant_id
  ),
  nc_sku_share AS (
    SELECT
      md.sku,
      ed.bsale_id,
      SUM(COALESCE(md.net_amount, 0)::numeric) AS sku_nc_net,
      (
        SELECT NULLIF(SUM(COALESCE(all_d.net_amount, 0)::numeric), 0)
        FROM integraciones.bsale_document_details all_d
        WHERE all_d.company_id = p_company_id
          AND all_d.bsale_document_id = ed.bsale_id
      ) AS total_nc_net
    FROM eligible_docs ed
    JOIN matched_details md ON md.bsale_document_id = ed.bsale_id
    WHERE ed.document_type_id = 2
    GROUP BY md.sku, ed.bsale_id
  ),
  nc_cogs_by_sku AS (
    SELECT
      ns.sku,
      COUNT(cnr.bsale_credit_note_id) AS nc_cogs_resolved_count,
      SUM(
        CASE
          WHEN cnr.bsale_credit_note_id IS NOT NULL AND ns.total_nc_net IS NOT NULL
          THEN COALESCE(cnr.reversal_cogs, 0)::numeric * LEAST(1, GREATEST(0, ns.sku_nc_net / ns.total_nc_net))
          ELSE 0
        END
      ) AS nc_reversal_cogs
    FROM nc_sku_share ns
    LEFT JOIN integraciones.bsale_credit_note_cogs_resolutions cnr
      ON cnr.company_id = p_company_id
      AND cnr.bsale_credit_note_id = ns.bsale_id
      AND cnr.resolution_status IN (
        'RESOLVED_PHYSICAL_RETURN',
        'RESOLVED_PRICE_ADJUSTMENT',
        'RESOLVED_NO_STOCK_REENTRY',
        'RESOLVED_MIXED'
      )
    GROUP BY ns.sku
  ),
  stock_by_variant AS (
    -- Stock centralizado exclusivamente de oficina 1 (Casa Matriz)
    SELECT
      c.variant_id,
      CASE
        WHEN bool_or(c.quantity_available IS NULL) THEN NULL
        ELSE SUM(c.quantity_available)::numeric
      END AS stock_available
    FROM integraciones.bsale_stock_current c
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    WHERE c.company_id = p_company_id
      AND c.office_id = 1
      AND c.variant_id = ANY(vl.variant_ids)
    GROUP BY c.variant_id
  ),
  coverage_by_variant AS (
    -- Cobertura de quiebres de oficina 1 correspondiente al período consultado [p_from, p_to]
    SELECT
      cov.variant_id,
      SUM(cov.observed_days_count) AS observed_days_count
    FROM integraciones.bsale_stock_break_coverage_12m cov
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    WHERE cov.company_id = p_company_id
      AND cov.office_id = 1
      AND cov.variant_id = ANY(vl.variant_ids)
      AND cov.observed_days_count > 0
      AND cov.coverage_to >= p_from
      AND COALESCE(cov.snapshots_from, cov.coverage_to) <= p_to
    GROUP BY cov.variant_id
  ),
  stockout_by_variant AS (
    SELECT
      i.variant_id,
      SUM(
        GREATEST(
          0,
          (LEAST(i.end_date, p_to) - GREATEST(i.start_date, p_from)) + 1
        )
      )::integer AS stockout_days
    FROM integraciones.bsale_stock_break_intervals_12m i
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    WHERE i.company_id = p_company_id
      AND i.variant_id = ANY(vl.variant_ids)
      AND i.evidence_level = 'OBSERVED'
      AND i.start_date <= p_to
      AND i.end_date >= p_from
    GROUP BY i.variant_id
  )
  SELECT
    sp.sku,
    sp.description,
    sp.variant_id,
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 THEN sbs.units_sold ELSE NULL END AS units_sold,
    COALESCE(sbs.units_uncertain, false) AS units_uncertain,
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 THEN sbs.sales_net ELSE NULL END AS sales_net,
    CASE
      WHEN COALESCE(gcbv.cogs_doc_count, 0) > 0 OR COALESCE(ncbs.nc_cogs_resolved_count, 0) > 0
      THEN ROUND(COALESCE(gcbv.gross_cogs_net, 0) - COALESCE(ncbs.nc_reversal_cogs, 0), 2)
      ELSE NULL
    END AS cogs_net,
    CASE
      WHEN COALESCE(sbs.movement_count, 0) > 0
       AND (COALESCE(gcbv.cogs_doc_count, 0) > 0 OR COALESCE(ncbs.nc_cogs_resolved_count, 0) > 0)
      THEN ROUND(sbs.sales_net - (COALESCE(gcbv.gross_cogs_net, 0) - COALESCE(ncbs.nc_reversal_cogs, 0)), 2)
      ELSE NULL
    END AS profit_net,
    CASE
      WHEN COALESCE(sbs.movement_count, 0) > 0
       AND (COALESCE(gcbv.cogs_doc_count, 0) > 0 OR COALESCE(ncbs.nc_cogs_resolved_count, 0) > 0)
       AND sbs.sales_net > 0
      THEN ROUND(((sbs.sales_net - (COALESCE(gcbv.gross_cogs_net, 0) - COALESCE(ncbs.nc_reversal_cogs, 0))) / sbs.sales_net) * 100, 1)
      ELSE NULL
    END AS margin_pct,
    (
      COALESCE(sbs.gross_doc_count, 0) <= COALESCE(gcbv.cogs_doc_count, 0)
      AND COALESCE(sbs.nc_doc_count, 0) <= COALESCE(ncbs.nc_cogs_resolved_count, 0)
    ) AS cogs_complete,
    sbv.stock_available,
    CASE
      WHEN COALESCE(sov.stockout_days, 0) > 0 THEN sov.stockout_days
      WHEN COALESCE(cov.observed_days_count, 0) > 0 THEN 0
      ELSE NULL
    END AS stockout_days
  FROM supplier_products sp
  LEFT JOIN sales_by_sku sbs ON sbs.sku = sp.sku
  LEFT JOIN gross_cogs_by_variant gcbv ON gcbv.variant_id = sp.variant_id
  LEFT JOIN nc_cogs_by_sku ncbs ON ncbs.sku = sp.sku
  LEFT JOIN stock_by_variant sbv ON sbv.variant_id = sp.variant_id
  LEFT JOIN coverage_by_variant cov ON cov.variant_id = sp.variant_id
  LEFT JOIN stockout_by_variant sov ON sov.variant_id = sp.variant_id
  ORDER BY
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 THEN sbs.sales_net ELSE NULL END DESC NULLS LAST,
    sp.sku ASC;
$$;

REVOKE ALL ON FUNCTION public.proveedores_product_ranking_v1(uuid, uuid, date, date, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_product_ranking_v1(uuid, uuid, date, date, text[]) TO service_role;

-- Serie mensual individual por SKU (bajo demanda) con validación de pertenencia al proveedor y NC COGS
CREATE OR REPLACE FUNCTION public.proveedores_sku_series_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_sku text,
  p_from date,
  p_to date,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS TABLE (
  month_key text,
  sales_net numeric,
  sales_movement_count integer,
  cogs_net numeric,
  gross_doc_count integer,
  cogs_doc_count integer,
  nc_doc_count integer,
  nc_cogs_resolved_count integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH month_series AS (
    SELECT to_char(gs::date, 'YYYY-MM') AS month_key
    FROM generate_series(
      date_trunc('month', p_from)::date,
      date_trunc('month', p_to)::date,
      interval '1 month'
    ) AS gs
  ),
  supplier_ids AS (
    SELECT p_supplier_id AS id
    UNION
    SELECT s.id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  target_product AS (
    SELECT
      p.sku,
      p.bsale_variant_id AS variant_id
    FROM adquisiciones.products p
    JOIN adquisiciones.product_supplier_mappings m
      ON m.company_id = p_company_id
     AND m.sku = p.sku
     AND m.is_active = true
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE p.company_id = p_company_id
      AND p.sku = btrim(p_sku)
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
    LIMIT 1
  ),
  matched_details AS (
    SELECT
      d.bsale_document_id,
      d.net_amount
    FROM integraciones.bsale_document_details d
    JOIN target_product tp ON d.variant_code = tp.sku
    WHERE d.company_id = p_company_id
    UNION ALL
    SELECT
      d.bsale_document_id,
      d.net_amount
    FROM integraciones.bsale_document_details d
    JOIN target_product tp ON tp.variant_id IS NOT NULL AND d.variant_id = tp.variant_id
    WHERE d.company_id = p_company_id
      AND COALESCE(d.variant_code, '') <> tp.sku
  ),
  period_docs AS (
    SELECT DISTINCT
      doc.bsale_id,
      doc.document_type_id,
      doc.emission_date,
      doc.client_id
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
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc
      ON ref_doc.company_id = p_company_id
      AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id
      AND r.bsale_document_id IN (SELECT bsale_id FROM period_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ),
  eligible_docs AS (
    SELECT
      doc.bsale_id,
      doc.document_type_id,
      to_char(doc.emission_date, 'YYYY-MM') AS month_key
    FROM period_docs doc
    LEFT JOIN doc_refs dr
      ON doc.document_type_id = 2
      AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c
      ON c.company_id = p_company_id
      AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (
      SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val
    ) rut
    WHERE NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  sales_by_month AS (
    SELECT
      ed.month_key,
      ROUND(
        SUM(
          COALESCE(md.net_amount, 0)::numeric *
          CASE WHEN ed.document_type_id IN (1, 5) THEN 1 ELSE -1 END
        ),
        2
      ) AS sales_net,
      COUNT(*)::integer AS sales_movement_count
    FROM matched_details md
    JOIN eligible_docs ed ON ed.bsale_id = md.bsale_document_id
    GROUP BY ed.month_key
  ),
  gross_doc_counts AS (
    SELECT month_key, COUNT(*)::integer AS gross_doc_count
    FROM eligible_docs
    WHERE document_type_id IN (1, 5)
    GROUP BY month_key
  ),
  gross_cogs_by_month AS (
    SELECT
      ed.month_key,
      SUM(COALESCE(cd.total_cost, 0)::numeric) AS gross_cogs_net,
      COUNT(DISTINCT ed.bsale_id)::integer AS cogs_doc_count
    FROM eligible_docs ed
    JOIN target_product tp ON tp.variant_id IS NOT NULL
    JOIN integraciones.bsale_document_costs bc
      ON bc.company_id = p_company_id
      AND bc.bsale_document_id = ed.bsale_id
      AND bc.status IN ('OBSERVED', 'ZERO_WITH_EVIDENCE')
    JOIN integraciones.bsale_document_cost_details cd
      ON cd.company_id = p_company_id
      AND cd.bsale_document_id = ed.bsale_id
      AND cd.bsale_variant_id = tp.variant_id
    WHERE ed.document_type_id IN (1, 5)
    GROUP BY ed.month_key
  ),
  nc_sku_share AS (
    SELECT
      ed.bsale_id,
      ed.month_key,
      SUM(COALESCE(md.net_amount, 0)::numeric) AS sku_nc_net,
      (
        SELECT NULLIF(SUM(COALESCE(all_d.net_amount, 0)::numeric), 0)
        FROM integraciones.bsale_document_details all_d
        WHERE all_d.company_id = p_company_id
          AND all_d.bsale_document_id = ed.bsale_id
      ) AS total_nc_net
    FROM eligible_docs ed
    JOIN matched_details md ON md.bsale_document_id = ed.bsale_id
    WHERE ed.document_type_id = 2
    GROUP BY ed.bsale_id, ed.month_key
  ),
  nc_cogs_by_month AS (
    SELECT
      ns.month_key,
      COUNT(*)::integer AS nc_doc_count,
      COUNT(cnr.bsale_credit_note_id)::integer AS nc_cogs_resolved_count,
      SUM(
        CASE
          WHEN cnr.bsale_credit_note_id IS NOT NULL AND ns.total_nc_net IS NOT NULL
          THEN COALESCE(cnr.reversal_cogs, 0)::numeric * LEAST(1, GREATEST(0, ns.sku_nc_net / ns.total_nc_net))
          ELSE 0
        END
      ) AS nc_reversal_cogs
    FROM nc_sku_share ns
    LEFT JOIN integraciones.bsale_credit_note_cogs_resolutions cnr
      ON cnr.company_id = p_company_id
      AND cnr.bsale_credit_note_id = ns.bsale_id
      AND cnr.resolution_status IN (
        'RESOLVED_PHYSICAL_RETURN',
        'RESOLVED_PRICE_ADJUSTMENT',
        'RESOLVED_NO_STOCK_REENTRY',
        'RESOLVED_MIXED'
      )
    GROUP BY ns.month_key
  )
  SELECT
    ms.month_key,
    sbm.sales_net,
    COALESCE(sbm.sales_movement_count, 0) AS sales_movement_count,
    CASE
      WHEN COALESCE(gcbm.cogs_doc_count, 0) > 0 OR COALESCE(ncbm.nc_cogs_resolved_count, 0) > 0
      THEN ROUND(COALESCE(gcbm.gross_cogs_net, 0) - COALESCE(ncbm.nc_reversal_cogs, 0), 2)
      ELSE NULL
    END AS cogs_net,
    COALESCE(gdc.gross_doc_count, 0) AS gross_doc_count,
    COALESCE(gcbm.cogs_doc_count, 0) AS cogs_doc_count,
    COALESCE(ncbm.nc_doc_count, 0) AS nc_doc_count,
    COALESCE(ncbm.nc_cogs_resolved_count, 0) AS nc_cogs_resolved_count
  FROM month_series ms
  LEFT JOIN sales_by_month sbm ON sbm.month_key = ms.month_key
  LEFT JOIN gross_doc_counts gdc ON gdc.month_key = ms.month_key
  LEFT JOIN gross_cogs_by_month gcbm ON gcbm.month_key = ms.month_key
  LEFT JOIN nc_cogs_by_month ncbm ON ncbm.month_key = ms.month_key
  ORDER BY ms.month_key;
$$;

REVOKE ALL ON FUNCTION public.proveedores_sku_series_v1(uuid, uuid, text, date, date, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_sku_series_v1(uuid, uuid, text, date, date, text[]) TO service_role;
