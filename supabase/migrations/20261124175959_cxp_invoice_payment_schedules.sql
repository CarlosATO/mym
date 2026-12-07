
CREATE TABLE cuentas_por_pagar.invoice_payment_schedules (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
 bsale_document_id bigint NOT NULL,
 scheduled_payment_date date NOT NULL,
 status text NOT NULL DEFAULT 'ACTIVE',
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_by uuid NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 cancelled_by uuid NULL,
 cancelled_at timestamptz NULL,
 CONSTRAINT invoice_payment_schedules_company_bsale_unique UNIQUE (company_id, bsale_document_id),
 CONSTRAINT invoice_payment_schedules_status_chk CHECK (status IN ('ACTIVE','CANCELLED')),
 CONSTRAINT invoice_payment_schedules_bsale_id_chk CHECK (bsale_document_id > 0)
);
CREATE INDEX invoice_payment_schedules_company_status_date_idx ON cuentas_por_pagar.invoice_payment_schedules(company_id,status,scheduled_payment_date);
ALTER TABLE cuentas_por_pagar.invoice_payment_schedules ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.invoice_payment_schedules FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE cuentas_por_pagar.invoice_payment_schedules TO authenticated;
CREATE POLICY invoice_payment_schedules_read ON cuentas_por_pagar.invoice_payment_schedules FOR SELECT TO authenticated USING (cuentas_por_pagar.can_access(company_id));
COMMENT ON TABLE cuentas_por_pagar.invoice_payment_schedules IS 'Compromisos de fecha programada de pago por factura Bsale en Cuentas por Pagar. No registra pagos ni altera saldos.';
CREATE OR REPLACE FUNCTION public.cxp_payment_schedules()
RETURNS TABLE(id uuid,company_id uuid,bsale_document_id bigint,scheduled_payment_date date,status text,created_by uuid,created_at timestamptz,updated_by uuid,updated_at timestamptz,cancelled_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $$
DECLARE v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
BEGIN
 IF auth.uid() IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id),false) THEN
  RAISE EXCEPTION 'Acceso denegado a programación de pagos de Cuentas por Pagar Caylo.' USING ERRCODE='42501';
 END IF;
 RETURN QUERY SELECT s.id,s.company_id,s.bsale_document_id,s.scheduled_payment_date,s.status,s.created_by,s.created_at,s.updated_by,s.updated_at,s.cancelled_at FROM cuentas_por_pagar.invoice_payment_schedules s WHERE s.company_id=v_caylo_company_id ORDER BY s.scheduled_payment_date,s.bsale_document_id;
END;
$$;
REVOKE ALL ON FUNCTION public.cxp_payment_schedules() FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.cxp_payment_schedules() TO authenticated;

CREATE OR REPLACE FUNCTION public.cxp_upsert_payment_schedules(p_bsale_document_ids bigint[],p_scheduled_payment_date date)
RETURNS TABLE(id uuid,company_id uuid,bsale_document_id bigint,scheduled_payment_date date,status text,created_at timestamptz,updated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $$
DECLARE
 v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
 v_historical_cutoff constant date := date '2026-11-20';
 v_batch_imported_at timestamptz;
 v_actor uuid := auth.uid();
 v_doc_ids bigint[];
 v_bsale_id bigint;
 v_doc record;
 v_folio text;
 v_inv cuentas_por_pagar.invoices%ROWTYPE;
 v_inv_count integer;
 v_module_paid numeric(18,2);
 v_balance jsonb;
 v_is_hist_paid boolean;
 v_is_hist_pending boolean;
BEGIN
 IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id),false) THEN
  RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE='42501';
 END IF;
 IF p_scheduled_payment_date IS NULL OR NOT isfinite(p_scheduled_payment_date) THEN
  RAISE EXCEPTION 'Debe indicar una fecha de pago programada válida.' USING ERRCODE='22023';
 END IF;
 IF coalesce(cardinality(p_bsale_document_ids),0)=0 OR EXISTS(SELECT 1 FROM unnest(p_bsale_document_ids) AS x WHERE x IS NULL OR x<=0) THEN
  RAISE EXCEPTION 'Debe seleccionar al menos una factura válida para programar.' USING ERRCODE='22023';
 END IF;
 SELECT array_agg(DISTINCT x ORDER BY x) INTO v_doc_ids FROM unnest(p_bsale_document_ids) AS x;
 SELECT coalesce(max(b.imported_at),'2026-11-23T20:20:11Z'::timestamptz) INTO v_batch_imported_at FROM cuentas_por_pagar.historical_pending_excel_batches b WHERE b.company_id=v_caylo_company_id;
 FOREACH v_bsale_id IN ARRAY v_doc_ids LOOP
  SELECT d.id,d.bsale_document_id,d.code_sii,d.document_number,d.document_folio,d.issuer_rut_normalized,d.emission_date,d.first_seen_at,d.total_amount,coalesce(d.canceled,0) AS canceled_code INTO v_doc
  FROM integraciones.bsale_third_party_documents d WHERE d.company_id=v_caylo_company_id AND d.bsale_document_id=v_bsale_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Factura Bsale #% no existe en Caylo.',v_bsale_id USING ERRCODE='P0002'; END IF;
  v_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio,''),v_doc.document_number::text)),'^0+([0-9])','\1');
  IF v_doc.canceled_code<>0 THEN RAISE EXCEPTION 'La factura FA % está anulada en SII y no puede programarse.',v_folio USING ERRCODE='P0001'; END IF;
  IF v_doc.code_sii IS NULL OR v_doc.code_sii NOT IN ('33','34') THEN RAISE EXCEPTION 'El documento % (SII %) no corresponde a una factura programable.',v_folio,v_doc.code_sii USING ERRCODE='P0001'; END IF;
  SELECT EXISTS(SELECT 1 FROM public.cxp_historical_paid_excel_sii_matches() hp WHERE hp.sii_document_id=v_bsale_id AND hp.sii_match_status='EXACT' AND hp.sii_matches=1 AND hp.declared_payment_status='FULLY_PAID_PRIOR' AND hp.declared_pending_balance_clp=0)
    OR EXISTS(SELECT 1 FROM cuentas_por_pagar.historical_paid_excel_records hp WHERE hp.company_id=v_caylo_company_id AND hp.issuer_rut_normalized=v_doc.issuer_rut_normalized AND hp.document_folio=v_folio)
  INTO v_is_hist_paid;
  IF v_is_hist_paid THEN RAISE EXCEPTION 'La factura FA % figura pagada históricamente y no puede programarse.',v_folio USING ERRCODE='P0001'; END IF;
  SELECT count(*)::integer INTO v_inv_count FROM cuentas_por_pagar.invoices i WHERE i.company_id=v_caylo_company_id AND i.issuer_rut=v_doc.issuer_rut_normalized AND i.document_folio=v_folio AND i.document_type IN ('FA','FACTURA','INVOICE','33','34');
  IF v_inv_count>1 THEN RAISE EXCEPTION 'Identidad documental ambigua para FA % en Cuentas por Pagar.',v_folio USING ERRCODE='P0001'; END IF;
  IF v_inv_count=1 THEN
   SELECT i.* INTO v_inv FROM cuentas_por_pagar.invoices i WHERE i.company_id=v_caylo_company_id AND i.issuer_rut=v_doc.issuer_rut_normalized AND i.document_folio=v_folio AND i.document_type IN ('FA','FACTURA','INVOICE','33','34') LIMIT 1 FOR UPDATE;
   IF v_inv.validation_status='VALIDATED' THEN
    SELECT coalesce(sum(p.amount) FILTER(WHERE r.id IS NULL),0)::numeric(18,2) INTO v_module_paid FROM cuentas_por_pagar.invoice_payments p LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r ON r.company_id=p.company_id AND r.payment_id=p.id WHERE p.company_id=v_caylo_company_id AND p.invoice_id=v_inv.id;
    v_balance:=cuentas_por_pagar.compute_invoice_balance(v_inv,v_module_paid);
    IF coalesce((v_balance->>'is_fully_paid')::boolean,false) OR coalesce((v_balance->>'current_balance')::numeric,0)<=0 OR NOT coalesce((v_balance->>'can_register_payment')::boolean,false) THEN
     RAISE EXCEPTION 'La factura FA % ya se encuentra pagada o sin saldo pendiente.',v_folio USING ERRCODE='P0001';
    END IF;
    CONTINUE;
   END IF;
  END IF;
  SELECT EXISTS(SELECT 1 FROM public.cxp_historical_pending_excel_sii_matches() hp WHERE hp.sii_document_id=v_bsale_id AND hp.sii_match_status='EXACT' AND hp.sii_matches=1 AND hp.declared_payment_status='HISTORICAL_PENDING_EXCEL' AND hp.pending_balance_clp>0) INTO v_is_hist_pending;
  IF NOT v_is_hist_pending AND NOT coalesce(v_doc.total_amount>0 AND (v_doc.emission_date>v_historical_cutoff OR v_doc.first_seen_at>v_batch_imported_at),false) THEN
   RAISE EXCEPTION 'La factura FA % no tiene habilitada la operación de pago.',v_folio USING ERRCODE='P0001';
  END IF;
 END LOOP;
 RETURN QUERY INSERT INTO cuentas_por_pagar.invoice_payment_schedules AS ips(company_id,bsale_document_id,scheduled_payment_date,status,created_by,updated_by)
 SELECT v_caylo_company_id,x,p_scheduled_payment_date,'ACTIVE',v_actor,v_actor FROM unnest(v_doc_ids) AS x
 ON CONFLICT ON CONSTRAINT invoice_payment_schedules_company_bsale_unique DO UPDATE SET scheduled_payment_date=EXCLUDED.scheduled_payment_date,status='ACTIVE',updated_by=v_actor,updated_at=now(),cancelled_by=NULL,cancelled_at=NULL
 RETURNING ips.id,ips.company_id,ips.bsale_document_id,ips.scheduled_payment_date,ips.status,ips.created_at,ips.updated_at;
END;
$$;
REVOKE ALL ON FUNCTION public.cxp_upsert_payment_schedules(bigint[],date) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.cxp_upsert_payment_schedules(bigint[],date) TO authenticated;
CREATE OR REPLACE FUNCTION public.cxp_cancel_payment_schedules(p_bsale_document_ids bigint[])
RETURNS TABLE(id uuid,bsale_document_id bigint,status text,cancelled_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $$
DECLARE v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'; v_actor uuid:=auth.uid(); v_target_bsale_id bigint;
BEGIN
 IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id),false) THEN RAISE EXCEPTION 'No autorizado para cancelar programaciones de pago en Caylo.' USING ERRCODE='42501'; END IF;
 IF coalesce(cardinality(p_bsale_document_ids),0)<>1 OR EXISTS(SELECT 1 FROM unnest(p_bsale_document_ids) AS x WHERE x IS NULL OR x<=0) THEN
  RAISE EXCEPTION 'La cancelación de programación de pago debe realizarse sobre exactamente una factura por operación.' USING ERRCODE='22023';
 END IF;
 SELECT x INTO v_target_bsale_id FROM unnest(p_bsale_document_ids) AS x;
 RETURN QUERY UPDATE cuentas_por_pagar.invoice_payment_schedules AS s SET status='CANCELLED',cancelled_by=v_actor,cancelled_at=now(),updated_by=v_actor,updated_at=now()
 WHERE s.company_id=v_caylo_company_id AND s.bsale_document_id=v_target_bsale_id AND s.status='ACTIVE' RETURNING s.id,s.bsale_document_id,s.status,s.cancelled_at;
END;
$$;
REVOKE ALL ON FUNCTION public.cxp_cancel_payment_schedules(bigint[]) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.cxp_cancel_payment_schedules(bigint[]) TO authenticated;
