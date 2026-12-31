-- Utilidad: espejo de listas de precios Bsale y catálogo consolidado del proveedor.
-- Aplicar individualmente con BEGIN; ... COMMIT; sin registrar en schema_migrations.

CREATE TABLE IF NOT EXISTS integraciones.bsale_price_lists (
  company_id uuid NOT NULL,
  price_list_id integer NOT NULL,
  name text NOT NULL,
  coin_id integer,
  state integer NOT NULL DEFAULT 0,
  raw_json jsonb,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, price_list_id)
);

CREATE TABLE IF NOT EXISTS integraciones.bsale_price_list_details (
  company_id uuid NOT NULL,
  price_list_id integer NOT NULL,
  variant_id integer NOT NULL,
  detail_id integer,
  variant_value numeric NOT NULL,
  variant_value_with_taxes numeric,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, price_list_id, variant_id)
);

CREATE INDEX IF NOT EXISTS idx_bsale_price_list_details_company_variant
  ON integraciones.bsale_price_list_details (company_id, variant_id);

CREATE INDEX IF NOT EXISTS idx_bsale_price_list_details_company_list
  ON integraciones.bsale_price_list_details (company_id, price_list_id);

ALTER TABLE integraciones.bsale_price_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE integraciones.bsale_price_list_details ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE integraciones.bsale_price_lists FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE integraciones.bsale_price_list_details FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE integraciones.bsale_price_lists TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE integraciones.bsale_price_list_details TO service_role;

CREATE OR REPLACE FUNCTION public.proveedores_utility_catalog_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_price_list_id integer DEFAULT 4,
  p_office_id integer DEFAULT 1
)
RETURNS TABLE (
  product_id uuid,
  sku text,
  description text,
  variant_id integer,
  stock_total numeric,
  stock_reserved numeric,
  stock_synced_at timestamptz,
  last_purchase_cost numeric,
  last_purchase_date date,
  avg_warehouse_cost numeric,
  avg_cost_synced_at timestamptz,
  sale_price_net numeric,
  sale_price_with_taxes numeric,
  sale_price_synced_at timestamptz,
  sale_price_source text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
  WITH supplier_ids AS (
    SELECT s.id AS id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.id = p_supplier_id
    UNION
    SELECT s.id AS id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku
    FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids si ON si.id = m.supplier_id
    WHERE m.company_id = p_company_id
      AND m.is_active = true
      AND NULLIF(btrim(m.sku), '') IS NOT NULL
  ),
  supplier_products AS (
    SELECT DISTINCT ON (btrim(p.sku))
      p.id AS product_id,
      btrim(p.sku)::text AS sku,
      COALESCE(NULLIF(btrim(p.description), ''), btrim(p.sku))::text AS description,
      p.bsale_variant_id::integer AS variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = btrim(p.sku)
    WHERE p.company_id = p_company_id
      AND p.is_active = true
      -- Registro de prueba confirmado (SKU 11 "Prueba 2", sin espejo Bsale ni movimientos)
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
    ORDER BY btrim(p.sku), p.bsale_variant_id NULLS LAST, p.id
  ),
  price_list_prices AS (
    SELECT
      d.variant_id,
      d.variant_value,
      d.variant_value_with_taxes,
      d.synced_at
    FROM integraciones.bsale_price_list_details d
    WHERE d.company_id = p_company_id
      AND d.price_list_id = p_price_list_id
  ),
  last_invoice AS (
    SELECT DISTINCT ON (dd.variant_id)
      dd.variant_id,
      dd.net_unit_value,
      dd.total_unit_value,
      dd.synced_at
    FROM integraciones.bsale_document_details dd
    JOIN integraciones.bsale_documents doc
      ON doc.company_id = dd.company_id
     AND doc.bsale_id = dd.bsale_document_id
    WHERE dd.company_id = p_company_id
      AND doc.state = 0
      AND doc.document_type_id = 5
      AND dd.variant_id IS NOT NULL
    ORDER BY dd.variant_id, doc.emission_date DESC NULLS LAST, doc.bsale_id DESC, dd.bsale_id DESC
  )
  SELECT
    sp.product_id,
    sp.sku,
    sp.description,
    sp.variant_id,
    sc.quantity AS stock_total,
    sc.quantity_reserved AS stock_reserved,
    sc.synced_at AS stock_synced_at,
    lp.last_purchase_cost,
    lp.last_purchase_date::date AS last_purchase_date,
    vc.average_cost AS avg_warehouse_cost,
    vc.synced_at AS avg_cost_synced_at,
    COALESCE(pl.variant_value, li.net_unit_value) AS sale_price_net,
    CASE
      WHEN pl.variant_id IS NOT NULL THEN pl.variant_value_with_taxes
      ELSE li.total_unit_value
    END AS sale_price_with_taxes,
    CASE
      WHEN pl.variant_id IS NOT NULL THEN pl.synced_at
      ELSE li.synced_at
    END AS sale_price_synced_at,
    CASE
      WHEN pl.variant_id IS NOT NULL THEN 'PRICE_LIST'
      WHEN li.variant_id IS NOT NULL THEN 'LAST_INVOICE'
      ELSE NULL
    END AS sale_price_source
  FROM supplier_products sp
  LEFT JOIN integraciones.bsale_stock_current sc
    ON sc.company_id = p_company_id
   AND sc.variant_id = sp.variant_id
   AND sc.office_id = p_office_id
  LEFT JOIN integraciones.vw_bsale_variant_last_purchase_cost lp
    ON lp.company_id = p_company_id
   AND lp.bsale_variant_id = sp.variant_id
  LEFT JOIN integraciones.bsale_variant_costs vc
    ON vc.company_id = p_company_id
   AND vc.variant_id = sp.variant_id
  LEFT JOIN price_list_prices pl
    ON pl.variant_id = sp.variant_id
  LEFT JOIN last_invoice li
    ON li.variant_id = sp.variant_id
  ORDER BY sp.sku;
$function$;

REVOKE ALL ON FUNCTION public.proveedores_utility_catalog_v1(uuid, uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_utility_catalog_v1(uuid, uuid, integer, integer)
  TO service_role;
