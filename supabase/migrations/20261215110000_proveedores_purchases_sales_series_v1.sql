-- PROV-04.1: Serie mensual consolidada de compras netas, ventas netas sin IVA y COGS/utilidad para Proveedores.
-- Seguridad: STABLE, SECURITY INVOKER, SET search_path = '', ejecución exclusiva para service_role.
-- Nota: No ejecutar migración remota sin autorización explícita.

CREATE OR REPLACE FUNCTION public.proveedores_purchases_sales_series_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_from date,
  p_to date,
  p_supplier_rut text DEFAULT NULL,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS TABLE (
  month_key text,
  purchases_net numeric,
  purchases_doc_count integer,
  purchases_source_covered boolean,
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
      -- Excluir registro de prueba confirmado (SKU 11 'Prueba 2') de forma consistente
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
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
      d.bsale_document_id,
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
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    JOIN integraciones.bsale_document_costs bc
      ON bc.company_id = p_company_id
      AND bc.bsale_document_id = ed.bsale_id
      AND bc.status IN ('OBSERVED', 'ZERO_WITH_EVIDENCE')
    JOIN integraciones.bsale_document_cost_details cd
      ON cd.company_id = p_company_id
      AND cd.bsale_document_id = ed.bsale_id
      AND cd.bsale_variant_id = ANY(vl.variant_ids)
    WHERE ed.document_type_id IN (1, 5)
    GROUP BY ed.month_key
  ),
  nc_supplier_share AS (
    SELECT
      ed.bsale_id,
      ed.month_key,
      SUM(COALESCE(md.net_amount, 0)::numeric) AS supplier_nc_net,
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
          THEN COALESCE(cnr.reversal_cogs, 0)::numeric * LEAST(1, GREATEST(0, ns.supplier_nc_net / ns.total_nc_net))
          ELSE 0
        END
      ) AS nc_reversal_cogs
    FROM nc_supplier_share ns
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
  ),
  dedup_purchases AS (
    SELECT DISTINCT ON (
      btrim(t.code_sii::text),
      regexp_replace(btrim(t.document_folio::text), '^0+(?=\d)', '')
    )
      to_char(t.emission_date, 'YYYY-MM') AS month_key,
      ROUND((COALESCE(t.net_amount, 0)::numeric + COALESCE(t.exempt_amount, 0)::numeric) * 100) *
        CASE WHEN btrim(t.code_sii::text) = '61' THEN -1 ELSE 1 END AS signed_cents
    FROM integraciones.bsale_third_party_documents t
    WHERE p_supplier_rut IS NOT NULL
      AND p_company_id = 'd1000000-0000-0000-0000-000000000001'::uuid
      AND t.company_id = p_company_id
      AND t.issuer_rut_normalized = p_supplier_rut
      AND btrim(t.code_sii::text) IN ('33', '34', '61')
      AND COALESCE(t.canceled, 0) = 0
      AND t.emission_date >= GREATEST(p_from, '2026-01-01'::date)
      AND t.emission_date <= p_to
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(COALESCE(t.sii_status, ARRAY[]::text[])) AS st
        WHERE upper(btrim(st)) IN ('RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO')
      )
    ORDER BY
      btrim(t.code_sii::text),
      regexp_replace(btrim(t.document_folio::text), '^0+(?=\d)', ''),
      t.bsale_document_id DESC
  ),
  purchases_by_month AS (
    SELECT
      dp.month_key,
      ROUND(SUM(dp.signed_cents) / 100.0, 2) AS purchases_net,
      COUNT(*)::integer AS purchases_doc_count
    FROM dedup_purchases dp
    GROUP BY dp.month_key
  ),
  company_purchase_coverage AS (
    SELECT DISTINCT to_char(t.emission_date, 'YYYY-MM') AS month_key
    FROM integraciones.bsale_third_party_documents t
    WHERE p_company_id = 'd1000000-0000-0000-0000-000000000001'::uuid
      AND t.company_id = p_company_id
      AND t.emission_date >= GREATEST(p_from, '2026-01-01'::date)
      AND t.emission_date <= p_to
  )
  SELECT
    ms.month_key,
    pbm.purchases_net,
    COALESCE(pbm.purchases_doc_count, 0) AS purchases_doc_count,
    (cpc.month_key IS NOT NULL) AS purchases_source_covered,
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
  LEFT JOIN purchases_by_month pbm ON pbm.month_key = ms.month_key
  LEFT JOIN company_purchase_coverage cpc ON cpc.month_key = ms.month_key
  LEFT JOIN sales_by_month sbm ON sbm.month_key = ms.month_key
  LEFT JOIN gross_doc_counts gdc ON gdc.month_key = ms.month_key
  LEFT JOIN gross_cogs_by_month gcbm ON gcbm.month_key = ms.month_key
  LEFT JOIN nc_cogs_by_month ncbm ON ncbm.month_key = ms.month_key
  ORDER BY ms.month_key;
$$;

REVOKE ALL ON FUNCTION public.proveedores_purchases_sales_series_v1(uuid, uuid, date, date, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_purchases_sales_series_v1(uuid, uuid, date, date, text, text[]) TO service_role;
