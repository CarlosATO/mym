CREATE OR REPLACE FUNCTION public.cxp_third_party_adjustment_links()
RETURNS TABLE (
 id uuid, company_id uuid, adjustment_document_id uuid,
 adjustment_bsale_document_id bigint, adjustment_code_sii text, adjustment_folio text,
 adjustment_emission_date date, adjustment_issuer_rut_normalized text,
 target_document_id uuid, target_bsale_document_id bigint, target_document_type text,
 target_document_folio text, evidence_status text, source_row integer, source_file text,
 source_observation text, adjustment_amount_clp numeric, allocation_amount_clp numeric
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
 v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
BEGIN
 IF auth.uid() IS NULL OR cuentas_por_pagar.can_access(v_caylo_company_id) IS DISTINCT FROM TRUE THEN
  RAISE EXCEPTION 'Acceso denegado a vínculos NC/ND de Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
 END IF;
 RETURN QUERY
 SELECT l.id,l.company_id,l.adjustment_document_id,adj.bsale_document_id,adj.code_sii,
 adj.document_folio,adj.emission_date,adj.issuer_rut_normalized,l.target_document_id,
 tgt.bsale_document_id,l.target_document_type,l.target_document_folio,l.evidence_status,
 l.source_row,l.source_file,l.source_observation,l.adjustment_amount_clp,l.allocation_amount_clp
 FROM cuentas_por_pagar.third_party_adjustment_links l
 INNER JOIN integraciones.bsale_third_party_documents adj ON adj.id=l.adjustment_document_id AND adj.company_id=l.company_id
 LEFT JOIN integraciones.bsale_third_party_documents tgt ON tgt.id=l.target_document_id AND tgt.company_id=l.company_id
 WHERE l.company_id=v_caylo_company_id AND (l.target_document_id IS NULL OR tgt.id IS NOT NULL)
 ORDER BY adj.emission_date DESC NULLS LAST,adj.document_folio ASC,l.created_at ASC;
END;
$$;
REVOKE ALL ON FUNCTION public.cxp_third_party_adjustment_links() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_third_party_adjustment_links() TO authenticated;