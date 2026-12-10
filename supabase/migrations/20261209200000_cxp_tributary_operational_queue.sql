-- CxP-12.2: barrido acotado dentro del trabajo Bsale existente. No crea cron.
CREATE TABLE cuentas_por_pagar.tributary_xml_work (
  company_id uuid NOT NULL REFERENCES core.companies(id),
  bsale_document_id bigint NOT NULL,
  source_fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('PROCESSING', 'DONE', 'FAILED')),
  attempts integer NOT NULL CHECK (attempts BETWEEN 1 AND 5),
  lease_id uuid,
  lease_until timestamptz,
  next_attempt_at timestamptz,
  last_result text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, bsale_document_id)
);
ALTER TABLE cuentas_por_pagar.tributary_xml_work ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON cuentas_por_pagar.tributary_xml_work FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.cxp_claim_tributary_xml_work(p_company_id uuid, p_limit integer DEFAULT 5)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_cutoff date;
  v_receiver text;
  v_row record;
  v_lease uuid;
  v_items jsonb := '[]'::jsonb;
BEGIN
  SELECT s.activation_cutoff_date, c.rut INTO v_cutoff, v_receiver
  FROM cuentas_por_pagar.tributary_financial_application_settings s
  JOIN core.companies c ON c.id = s.company_id
  WHERE s.company_id = p_company_id AND s.enabled AND s.activation_cutoff_date IS NOT NULL;
  IF NOT FOUND OR p_company_id <> 'd1000000-0000-0000-0000-000000000001'::uuid
     OR v_receiver IS NULL OR upper(regexp_replace(v_receiver, '[^0-9Kk]', '', 'g')) !~ '^[0-9]{7,8}[0-9K]$' THEN
    RETURN '[]'::jsonb;
  END IF;

  FOR v_row IN
    SELECT d.*, md5(concat_ws('|', d.code_sii, d.document_folio, d.issuer_rut_normalized,
      d.emission_date, d.total_amount, d.canceled, d.sii_status::text, (d.url_xml IS NOT NULL))) AS fingerprint
    FROM integraciones.bsale_third_party_documents d
    LEFT JOIN cuentas_por_pagar.tributary_xml_work w
      ON w.company_id = d.company_id AND w.bsale_document_id = d.bsale_document_id
    WHERE d.company_id = p_company_id AND d.code_sii IN ('56', '61')
      AND d.emission_date > v_cutoff AND d.total_amount > 0 AND coalesce(d.canceled, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(d.sii_status, ARRAY[]::text[])) tok
        WHERE upper(btrim(tok)) = ANY(ARRAY['RCD','RFP','RFT','RFX','ANU','REC','RECHAZADO','ANULADO']::text[]))
      AND d.document_folio ~ '^[0-9]+$' AND d.issuer_rut_normalized ~ '^[0-9]{7,8}[0-9K]$'
      AND (w.lease_until IS NULL OR w.lease_until < now())
      AND (w.bsale_document_id IS NULL OR w.source_fingerprint <> md5(concat_ws('|', d.code_sii, d.document_folio, d.issuer_rut_normalized,
        d.emission_date, d.total_amount, d.canceled, d.sii_status::text, (d.url_xml IS NOT NULL)))
        OR (w.status = 'PROCESSING' AND w.attempts < 5)
        OR (w.status = 'FAILED' AND w.attempts < 5 AND w.next_attempt_at <= now())
        OR (w.status = 'DONE' AND w.next_attempt_at <= now()))
    ORDER BY d.emission_date, d.bsale_document_id
    LIMIT greatest(0, least(coalesce(p_limit, 5), 5))
    FOR UPDATE OF d SKIP LOCKED
  LOOP
    v_lease := gen_random_uuid();
    INSERT INTO cuentas_por_pagar.tributary_xml_work AS w
      (company_id, bsale_document_id, source_fingerprint, status, attempts, lease_id, lease_until)
    VALUES (p_company_id, v_row.bsale_document_id, v_row.fingerprint, 'PROCESSING', 1, v_lease, now() + interval '5 minutes')
    ON CONFLICT (company_id, bsale_document_id) DO UPDATE SET
      source_fingerprint = EXCLUDED.source_fingerprint, status = 'PROCESSING',
      attempts = CASE WHEN w.source_fingerprint <> EXCLUDED.source_fingerprint OR w.status = 'DONE' THEN 1 ELSE least(w.attempts + 1, 5) END,
      lease_id = EXCLUDED.lease_id, lease_until = EXCLUDED.lease_until, updated_at = now();
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'leaseId', v_lease, 'companyId', p_company_id, 'bsaleDocumentId', v_row.bsale_document_id,
      'codeSii', v_row.code_sii, 'folio', v_row.document_folio::bigint,
      'emitterRut', v_row.issuer_rut_normalized, 'receiverRut', v_receiver,
      'issueDate', v_row.emission_date, 'totalAmount', v_row.total_amount, 'urlXml', v_row.url_xml));
  END LOOP;
  RETURN v_items;
END; $$;

CREATE OR REPLACE FUNCTION public.cxp_finish_tributary_xml_work(p_company_id uuid, p_bsale_document_id bigint, p_lease_id uuid, p_success boolean, p_result text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE cuentas_por_pagar.tributary_xml_work
  SET status = CASE WHEN p_success THEN 'DONE' ELSE 'FAILED' END,
      next_attempt_at = now() + CASE WHEN p_success THEN interval '7 days' ELSE interval '1 hour' END,
      lease_id = NULL, lease_until = NULL, last_result = left(p_result, 80), updated_at = now()
  WHERE company_id = p_company_id AND bsale_document_id = p_bsale_document_id
    AND status = 'PROCESSING' AND lease_id = p_lease_id;
  RETURN FOUND;
END; $$;

CREATE OR REPLACE FUNCTION public.cxp_retry_tributary_pending(p_company_id uuid, p_limit integer DEFAULT 10)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_row record; v_result jsonb; v_attempted integer := 0; v_failed integer := 0;
BEGIN
  IF p_company_id <> 'd1000000-0000-0000-0000-000000000001'::uuid OR NOT EXISTS (
    SELECT 1 FROM cuentas_por_pagar.tributary_financial_application_settings s
    WHERE s.company_id = p_company_id AND s.enabled AND s.activation_cutoff_date IS NOT NULL
  ) THEN RETURN jsonb_build_object('attempted', 0, 'failed', 0); END IF;
  FOR v_row IN
    SELECT a.source_processing_id
    FROM cuentas_por_pagar.tributary_financial_adjustment_applications a
    WHERE a.company_id = p_company_id AND a.application_status = 'PENDING_TARGET_INVOICE' AND a.attempt_count < 5
      AND EXISTS (
        SELECT 1 FROM cuentas_por_pagar.tributary_xml_references r
        JOIN integraciones.bsale_third_party_documents d ON d.company_id = a.company_id
          AND d.issuer_rut_normalized = a.source_emitter_rut AND d.code_sii = r.referenced_document_type
          AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = r.referenced_document_folio::text
        JOIN cuentas_por_pagar.invoices i ON i.company_id = a.company_id
          AND i.issuer_rut = a.source_emitter_rut
          AND regexp_replace(btrim(i.document_folio), '^0+([0-9])', '\1') = r.referenced_document_folio::text
          AND (i.document_type = r.referenced_document_type OR (r.referenced_document_type = '33' AND i.document_type IN ('FA','FACTURA','INVOICE')))
          AND i.validation_status = 'VALIDATED'
        WHERE r.processing_id = a.source_processing_id AND r.referenced_document_type IN ('33','34')
      )
    ORDER BY a.last_attempt_at, a.id LIMIT greatest(0, least(coalesce(p_limit, 10), 10))
  LOOP
    BEGIN
      v_result := cuentas_por_pagar.apply_tributary_financial_adjustment(v_row.source_processing_id);
      v_attempted := v_attempted + 1;
      -- Algunas salidas tempranas (p. ej. importe contradictorio) no actualizan
      -- una fila pendiente ya existente; no repetirlas indefinidamente.
      IF v_result->>'status' NOT IN ('PENDING_TARGET_INVOICE', 'APPLIED', 'SKIPPED_DISABLED') THEN
        UPDATE cuentas_por_pagar.tributary_financial_adjustment_applications
        SET application_status = 'SKIPPED_INVALID', last_attempt_at = now(),
            reason = coalesce(v_result->>'reason', 'Reintento finalizado sin aplicación')
        WHERE source_processing_id = v_row.source_processing_id AND application_status = 'PENDING_TARGET_INVOICE';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      UPDATE cuentas_por_pagar.tributary_financial_adjustment_applications
      SET attempt_count = least(attempt_count + 1, 5), last_attempt_at = now(),
          reason = 'Error técnico al reintentar; requiere revisión'
      WHERE source_processing_id = v_row.source_processing_id AND application_status = 'PENDING_TARGET_INVOICE';
    END;
  END LOOP;
  RETURN jsonb_build_object('attempted', v_attempted, 'failed', v_failed);
END; $$;

REVOKE ALL ON FUNCTION public.cxp_claim_tributary_xml_work(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cxp_finish_tributary_xml_work(uuid, bigint, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cxp_retry_tributary_pending(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cxp_claim_tributary_xml_work(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.cxp_finish_tributary_xml_work(uuid, bigint, uuid, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cxp_retry_tributary_pending(uuid, integer) TO service_role;
