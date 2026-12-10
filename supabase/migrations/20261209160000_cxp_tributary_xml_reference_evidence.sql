-- CxP-10.23D: evidencia documental XML aislada de referencias tributarias.
-- No se relaciona con bsale_document_references ni con third_party_adjustment_links.
CREATE TABLE cuentas_por_pagar.tributary_xml_processing (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE RESTRICT,
  bsale_document_id bigint NOT NULL,
  emitter_rut text NOT NULL,
  receiver_rut text NOT NULL,
  source_document_type smallint NOT NULL CHECK (source_document_type IN (56, 61)),
  source_document_folio bigint NOT NULL CHECK (source_document_folio >= 0),
  validated_total_amount_clp numeric(18,2) NOT NULL CHECK (validated_total_amount_clp > 0),
  xml_sha256 text NOT NULL CHECK (xml_sha256 ~ '^[0-9a-f]{64}$'),
  source_url_sha256 text NOT NULL CHECK (source_url_sha256 ~ '^[0-9a-f]{64}$'),
  processing_status text NOT NULL CHECK (processing_status IN ('VALIDATED', 'NO_REFERENCES', 'FAILED', 'PENDING')),
  validation_status text NOT NULL,
  processing_error text,
  discrepancy_status text NOT NULL DEFAULT 'NONE' CHECK (discrepancy_status IN ('NONE', 'CONTRADICTORY')),
  validated_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, bsale_document_id, xml_sha256)
);

CREATE TABLE cuentas_por_pagar.tributary_xml_references (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  processing_id uuid NOT NULL REFERENCES cuentas_por_pagar.tributary_xml_processing(id) ON DELETE RESTRICT,
  line_number integer,
  referenced_document_type text,
  referenced_document_folio bigint,
  referenced_date date,
  reference_code text,
  reference_reason text,
  reference_fingerprint text NOT NULL,
  discrepancy_status text NOT NULL DEFAULT 'NONE' CHECK (discrepancy_status IN ('NONE', 'CONTRADICTORY')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (processing_id, reference_fingerprint)
);

CREATE INDEX tributary_xml_processing_document_idx
  ON cuentas_por_pagar.tributary_xml_processing (company_id, bsale_document_id, validated_at DESC);
CREATE INDEX tributary_xml_references_processing_idx
  ON cuentas_por_pagar.tributary_xml_references (processing_id);

ALTER TABLE cuentas_por_pagar.tributary_xml_processing ENABLE ROW LEVEL SECURITY;
ALTER TABLE cuentas_por_pagar.tributary_xml_references ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.tributary_xml_processing, cuentas_por_pagar.tributary_xml_references FROM anon, authenticated;
GRANT SELECT ON TABLE cuentas_por_pagar.tributary_xml_processing, cuentas_por_pagar.tributary_xml_references TO authenticated;
CREATE POLICY tributary_xml_processing_read ON cuentas_por_pagar.tributary_xml_processing
  FOR SELECT TO authenticated USING (cuentas_por_pagar.can_access(company_id));
CREATE POLICY tributary_xml_references_read ON cuentas_por_pagar.tributary_xml_references
  FOR SELECT TO authenticated USING (
    EXISTS (
      SELECT 1 FROM cuentas_por_pagar.tributary_xml_processing p
      WHERE p.id = processing_id AND cuentas_por_pagar.can_access(p.company_id)
    )
  );

CREATE OR REPLACE FUNCTION public.cxp_persist_tributary_xml_evidence(
  p_company_id uuid,
  p_bsale_document_id bigint,
  p_emitter_rut text,
  p_receiver_rut text,
  p_source_document_type smallint,
  p_source_document_folio bigint,
  p_validated_total_amount_clp numeric,
  p_xml_sha256 text,
  p_source_url_sha256 text,
  p_processing_status text,
  p_validation_status text,
  p_processing_error text,
  p_references jsonb,
  p_validated_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_doc integraciones.bsale_third_party_documents%ROWTYPE;
  v_processing_id uuid;
  v_contradictory boolean := false;
  v_candidate_valid boolean := coalesce(p_processing_status IN ('VALIDATED', 'NO_REFERENCES'), false);
  v_processing_status text := CASE
    WHEN p_processing_status IN ('VALIDATED', 'NO_REFERENCES', 'FAILED', 'PENDING') THEN p_processing_status
    ELSE 'FAILED'
  END;
  v_processing_error text := CASE
    WHEN p_processing_status IN ('VALIDATED', 'NO_REFERENCES', 'FAILED', 'PENDING') THEN p_processing_error
    ELSE coalesce(p_processing_error, 'Estado de procesamiento no soportado')
  END;
  v_existing_discrepancy_status text;
  v_reference jsonb;
  v_fingerprint text;
BEGIN
  IF p_validated_total_amount_clp IS NULL OR p_validated_total_amount_clp <= 0
     OR p_validated_total_amount_clp <> round(p_validated_total_amount_clp, 2)
     OR p_validated_total_amount_clp = 'NaN'::numeric THEN
    RAISE EXCEPTION 'Importe XML validado inválido' USING ERRCODE = '22023';
  END IF;
  -- Serialize evidence for one document so concurrent hashes see the same history.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_company_id::text || ':' || p_bsale_document_id::text, 0));

  SELECT * INTO v_doc
  FROM integraciones.bsale_third_party_documents d
  WHERE d.company_id = p_company_id
    AND d.bsale_document_id = p_bsale_document_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'status', 'FAILED',
      'processing_status', 'FAILED',
      'discrepancy_status', 'NONE',
      'processing_error', 'El documento Bsale no existe en el espejo local'
    );
  END IF;

  IF v_doc.issuer_rut_normalized IS DISTINCT FROM upper(regexp_replace(btrim(p_emitter_rut), '[^0-9Kk]', '', 'g'))
     OR v_doc.code_sii IS DISTINCT FROM p_source_document_type::text
     OR v_doc.document_folio IS DISTINCT FROM p_source_document_folio::text THEN
    RETURN jsonb_build_object(
      'status', 'FAILED',
      'processing_status', 'FAILED',
      'discrepancy_status', 'NONE',
      'processing_error', 'La identidad tributaria no coincide con el espejo Bsale'
    );
  END IF;

  SELECT id INTO v_processing_id
  FROM cuentas_por_pagar.tributary_xml_processing p
  WHERE company_id = p_company_id AND bsale_document_id = p_bsale_document_id AND xml_sha256 = p_xml_sha256;
  IF v_processing_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_xml_processing p
      WHERE p.id = v_processing_id AND p.validated_total_amount_clp IS DISTINCT FROM p_validated_total_amount_clp) THEN
      RAISE EXCEPTION 'El mismo XML no puede tener otro importe validado' USING ERRCODE = '22023';
    END IF;
    SELECT processing_status, discrepancy_status, processing_error
      INTO v_processing_status, v_existing_discrepancy_status, v_processing_error
    FROM cuentas_por_pagar.tributary_xml_processing
    WHERE id = v_processing_id;
    RETURN jsonb_build_object(
      'status', 'DUPLICATE',
      'processing_id', v_processing_id,
      'processing_status', v_processing_status,
      'discrepancy_status', v_existing_discrepancy_status,
      'processing_error', v_processing_error
    );
  END IF;

  v_contradictory := v_candidate_valid AND (p_validation_status = 'amount_mismatch' OR v_doc.total_amount IS DISTINCT FROM p_validated_total_amount_clp OR EXISTS (
    SELECT 1
    FROM cuentas_por_pagar.tributary_xml_processing old_p
    WHERE old_p.company_id = p_company_id
      AND old_p.bsale_document_id = p_bsale_document_id
      AND old_p.xml_sha256 <> p_xml_sha256
      AND old_p.processing_status IN ('VALIDATED', 'NO_REFERENCES')
      AND (
        old_p.processing_status <> p_processing_status
         OR old_p.validated_total_amount_clp IS DISTINCT FROM p_validated_total_amount_clp
         OR EXISTS (
           SELECT 1 FROM cuentas_por_pagar.tributary_xml_references old_r
           WHERE old_r.processing_id = old_p.id
             AND NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements(COALESCE(p_references, '[]'::jsonb)) current_r
               WHERE md5(jsonb_build_object(
                 'lineNumber', current_r->'lineNumber',
                 'documentType', current_r->'documentType',
                 'folio', current_r->'folio',
                 'issueDate', current_r->'issueDate',
                 'code', current_r->'code',
                 'reason', current_r->'reason'
               )::text) = old_r.reference_fingerprint
             )
         )
        OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(p_references, '[]'::jsonb)) current_r
           WHERE NOT EXISTS (
             SELECT 1 FROM cuentas_por_pagar.tributary_xml_references old_r
             WHERE old_r.processing_id = old_p.id
               AND old_r.reference_fingerprint = md5(jsonb_build_object(
                 'lineNumber', current_r->'lineNumber',
                 'documentType', current_r->'documentType',
                 'folio', current_r->'folio',
                 'issueDate', current_r->'issueDate',
                 'code', current_r->'code',
                 'reason', current_r->'reason'
               )::text)
           )
         )
      )
  ));

  INSERT INTO cuentas_por_pagar.tributary_xml_processing (
    company_id, bsale_document_id, emitter_rut, receiver_rut, source_document_type,
    source_document_folio, validated_total_amount_clp, xml_sha256, source_url_sha256, processing_status,
    validation_status, processing_error, discrepancy_status, validated_at
  ) VALUES (
    p_company_id, p_bsale_document_id, p_emitter_rut, p_receiver_rut, p_source_document_type,
    p_source_document_folio, p_validated_total_amount_clp, p_xml_sha256, p_source_url_sha256, v_processing_status,
    p_validation_status, v_processing_error,
    CASE WHEN v_contradictory THEN 'CONTRADICTORY' ELSE 'NONE' END,
    p_validated_at
  ) ON CONFLICT (company_id, bsale_document_id, xml_sha256) DO NOTHING
  RETURNING id INTO v_processing_id;

  IF v_processing_id IS NULL THEN
    SELECT id INTO v_processing_id
    FROM cuentas_por_pagar.tributary_xml_processing
    WHERE company_id = p_company_id AND bsale_document_id = p_bsale_document_id AND xml_sha256 = p_xml_sha256;
    SELECT processing_status, discrepancy_status, processing_error
      INTO v_processing_status, v_existing_discrepancy_status, v_processing_error
    FROM cuentas_por_pagar.tributary_xml_processing
    WHERE id = v_processing_id;
    RETURN jsonb_build_object(
      'status', 'DUPLICATE',
      'processing_id', v_processing_id,
      'processing_status', v_processing_status,
      'discrepancy_status', v_existing_discrepancy_status,
      'processing_error', v_processing_error
    );
  END IF;

  IF v_candidate_valid THEN
    FOR v_reference IN SELECT * FROM jsonb_array_elements(COALESCE(p_references, '[]'::jsonb)) LOOP
      v_fingerprint := md5(jsonb_build_object(
        'lineNumber', v_reference->'lineNumber',
        'documentType', v_reference->'documentType',
        'folio', v_reference->'folio',
        'issueDate', v_reference->'issueDate',
        'code', v_reference->'code',
        'reason', v_reference->'reason'
      )::text);
      INSERT INTO cuentas_por_pagar.tributary_xml_references (
        processing_id, line_number, referenced_document_type, referenced_document_folio,
        referenced_date, reference_code, reference_reason, reference_fingerprint, discrepancy_status
      ) VALUES (
        v_processing_id,
        NULLIF(v_reference->>'lineNumber', '')::integer,
        NULLIF(v_reference->>'documentType', ''),
        NULLIF(v_reference->>'folio', '')::bigint,
        NULLIF(v_reference->>'issueDate', '')::date,
        NULLIF(v_reference->>'code', ''),
        NULLIF(v_reference->>'reason', ''),
        v_fingerprint,
        CASE WHEN v_contradictory THEN 'CONTRADICTORY' ELSE 'NONE' END
      );
    END LOOP;
  END IF;
  RETURN jsonb_build_object(
    'status', CASE
      WHEN NOT v_candidate_valid THEN 'FAILED'
      WHEN v_contradictory THEN 'CONTRADICTORY'
      ELSE 'INSERTED'
    END,
    'processing_id', v_processing_id,
    'processing_status', v_processing_status,
    'discrepancy_status', CASE WHEN v_contradictory THEN 'CONTRADICTORY' ELSE 'NONE' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_persist_tributary_xml_evidence(uuid, bigint, text, text, smallint, bigint, numeric, text, text, text, text, text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cxp_persist_tributary_xml_evidence(uuid, bigint, text, text, smallint, bigint, numeric, text, text, text, text, text, jsonb, timestamptz) TO service_role;
