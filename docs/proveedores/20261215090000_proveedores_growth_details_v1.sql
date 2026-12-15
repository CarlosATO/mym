-- Opt-in read path for growth. The caller validates the active company, supplier
-- and permissions before invoking this service-role-only function.
CREATE OR REPLACE FUNCTION public.proveedores_growth_details_v1(
  p_company_id uuid,
  p_skus text[],
  p_variant_ids integer[]
)
RETURNS TABLE (
  bsale_id integer,
  bsale_document_id integer,
  variant_code text,
  variant_id integer,
  quantity numeric,
  net_amount numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT d.bsale_id, d.bsale_document_id, d.variant_code, d.variant_id, d.quantity, d.net_amount
  FROM integraciones.bsale_document_details AS d
  WHERE d.company_id = p_company_id AND d.variant_code = ANY(p_skus)
  UNION ALL
  SELECT d.bsale_id, d.bsale_document_id, d.variant_code, d.variant_id, d.quantity, d.net_amount
  FROM integraciones.bsale_document_details AS d
  WHERE d.company_id = p_company_id AND d.variant_id = ANY(p_variant_ids)
    AND NOT COALESCE(d.variant_code = ANY(p_skus), false);
$$;

REVOKE ALL ON FUNCTION public.proveedores_growth_details_v1(uuid, text[], integer[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_growth_details_v1(uuid, text[], integer[]) TO service_role;
