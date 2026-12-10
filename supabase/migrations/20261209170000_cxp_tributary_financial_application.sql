-- CxP-10.23E / CxP-10.23E.1: aplicación prospectiva de NC/ND respaldadas por evidencia XML validada.
-- La frontera permanece desactivada hasta CxP-10.24: no hay trigger de activación ni cron nuevo.

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.tributary_financial_application_settings (
  company_id uuid PRIMARY KEY REFERENCES core.companies(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false,
  activation_cutoff_date date,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT enabled OR activation_cutoff_date IS NOT NULL)
);

INSERT INTO cuentas_por_pagar.tributary_financial_application_settings (company_id, enabled, activation_cutoff_date)
VALUES ('d1000000-0000-0000-0000-000000000001', false, NULL)
ON CONFLICT (company_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.tributary_financial_adjustment_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE RESTRICT,
  source_processing_id uuid NOT NULL UNIQUE REFERENCES cuentas_por_pagar.tributary_xml_processing(id) ON DELETE RESTRICT,
  source_bsale_document_id bigint NOT NULL,
  source_emitter_rut text NOT NULL CHECK (source_emitter_rut ~ '^[0-9]{1,8}[0-9K]$'),
  source_document_type smallint NOT NULL CHECK (source_document_type IN (56, 61)),
  source_document_folio bigint NOT NULL CHECK (source_document_folio >= 0),
  target_invoice_id uuid REFERENCES cuentas_por_pagar.invoices(id) ON DELETE RESTRICT,
  target_bsale_document_id bigint,
  target_document_type smallint CHECK (target_document_type IN (33, 34)),
  target_document_folio bigint,
  adjustment_type text NOT NULL CHECK (adjustment_type IN ('CREDIT_NOTE', 'DEBIT_NOTE')),
  adjustment_amount_clp numeric(18,2) CHECK (adjustment_amount_clp IS NULL OR adjustment_amount_clp > 0),
  application_status text NOT NULL CHECK (application_status IN (
    'APPLIED',
    'PENDING_TARGET_INVOICE',
    'SKIPPED_DISABLED',
    'SKIPPED_INVALID',
    'SKIPPED_AMBIGUOUS',
    'SKIPPED_NO_REFERENCE',
    'SKIPPED_NON_FINANCIAL',
    'SKIPPED_HISTORICAL_EXCEL',
    'BLOCKED_ACTIVE_PAYMENTS',
    'BLOCKED_PRIOR_BALANCE'
  )),
  reason text,
  attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  CHECK ((application_status = 'APPLIED') = (target_invoice_id IS NOT NULL AND applied_at IS NOT NULL)),
  CHECK (application_status <> 'APPLIED' OR (adjustment_amount_clp IS NOT NULL AND adjustment_amount_clp > 0)),
  CHECK (target_invoice_id IS NULL OR (target_bsale_document_id IS NOT NULL AND target_document_type IS NOT NULL AND target_document_folio IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS tributary_financial_application_target_idx
  ON cuentas_por_pagar.tributary_financial_adjustment_applications (company_id, target_invoice_id);
CREATE UNIQUE INDEX IF NOT EXISTS tributary_financial_application_source_applied_idx
  ON cuentas_por_pagar.tributary_financial_adjustment_applications (company_id, source_bsale_document_id)
  WHERE application_status = 'APPLIED';
CREATE UNIQUE INDEX IF NOT EXISTS tributary_financial_application_tributary_applied_idx
  ON cuentas_por_pagar.tributary_financial_adjustment_applications (
    company_id,
    source_emitter_rut,
    source_document_type,
    source_document_folio
  )
  WHERE application_status = 'APPLIED';
CREATE INDEX IF NOT EXISTS tributary_financial_application_pending_retry_idx
  ON cuentas_por_pagar.tributary_financial_adjustment_applications (company_id, last_attempt_at)
  WHERE application_status = 'PENDING_TARGET_INVOICE';

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.tributary_financial_application_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE RESTRICT,
  application_id uuid REFERENCES cuentas_por_pagar.tributary_financial_adjustment_applications(id) ON DELETE RESTRICT,
  source_processing_id uuid REFERENCES cuentas_por_pagar.tributary_xml_processing(id) ON DELETE RESTRICT,
  bsale_document_id bigint,
  incident_type text NOT NULL CHECK (incident_type IN (
    'CONTRADICTORY_XML_EVIDENCE',
    'POST_APPLICATION_XML_CHANGE',
    'POST_APPLICATION_BSALE_CHANGE',
    'POST_APPLICATION_SII_CANCELLATION'
  )),
  severity text NOT NULL DEFAULT 'HIGH' CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'DISMISSED')),
  incident_fingerprint text NOT NULL,
  reason text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, incident_fingerprint)
);

CREATE INDEX IF NOT EXISTS tributary_financial_application_incidents_open_idx
  ON cuentas_por_pagar.tributary_financial_application_incidents (company_id, status, created_at DESC);

ALTER TABLE cuentas_por_pagar.tributary_financial_application_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE cuentas_por_pagar.tributary_financial_adjustment_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE cuentas_por_pagar.tributary_financial_application_incidents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE
  cuentas_por_pagar.tributary_financial_application_settings,
  cuentas_por_pagar.tributary_financial_adjustment_applications,
  cuentas_por_pagar.tributary_financial_application_incidents
FROM anon, authenticated;
GRANT SELECT ON TABLE
  cuentas_por_pagar.tributary_financial_application_settings,
  cuentas_por_pagar.tributary_financial_adjustment_applications,
  cuentas_por_pagar.tributary_financial_application_incidents
TO authenticated;
CREATE POLICY tributary_financial_application_settings_read
  ON cuentas_por_pagar.tributary_financial_application_settings FOR SELECT TO authenticated
  USING (cuentas_por_pagar.can_access(company_id));
CREATE POLICY tributary_financial_applications_read
  ON cuentas_por_pagar.tributary_financial_adjustment_applications FOR SELECT TO authenticated
  USING (cuentas_por_pagar.can_access(company_id));
CREATE POLICY tributary_financial_application_incidents_read
  ON cuentas_por_pagar.tributary_financial_application_incidents FOR SELECT TO authenticated
  USING (cuentas_por_pagar.can_access(company_id));

CREATE OR REPLACE FUNCTION cuentas_por_pagar.apply_tributary_financial_adjustment(
  p_processing_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
  v_max_attempts CONSTANT integer := 5;
  v_settings cuentas_por_pagar.tributary_financial_application_settings%ROWTYPE;
  v_processing cuentas_por_pagar.tributary_xml_processing%ROWTYPE;
  v_existing cuentas_por_pagar.tributary_financial_adjustment_applications%ROWTYPE;
  v_applied_existing cuentas_por_pagar.tributary_financial_adjustment_applications%ROWTYPE;
  v_source integraciones.bsale_third_party_documents%ROWTYPE;
  v_target_doc integraciones.bsale_third_party_documents%ROWTYPE;
  v_target record;
  v_source_emitter_rut text;
  v_target_bsale_document_id bigint;
  v_target_issuer_rut text;
  v_invoice cuentas_por_pagar.invoices%ROWTYPE;
  v_source_sii_tokens text[];
  v_target_sii_tokens text[];
  v_has_contradiction boolean := false;
  v_dte_ref_count integer;
  v_ref_count integer;
  v_ref_code_count integer;
  v_target_count integer;
  v_bsale_mismatch_count integer;
  v_invoice_count integer;
  v_pending_invoice_count integer;
  v_rejected_invoice_count integer;
  v_active_payments integer;
  v_amount numeric(18,2);
  v_type text;
  v_reason text;
  v_application_id uuid;
  v_incident_fp text;
  v_is_excel_historical boolean := false;
  v_balance jsonb;
  v_schedule_result jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO v_processing
  FROM cuentas_por_pagar.tributary_xml_processing
  WHERE id = p_processing_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', 'Evidencia XML inexistente');
  END IF;

  -- Compartir el bloqueo transaccional de cxp_persist_tributary_xml_evidence para el documento.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_processing.company_id::text || ':' || v_processing.bsale_document_id::text, 0));

  SELECT * INTO v_processing
  FROM cuentas_por_pagar.tributary_xml_processing
  WHERE id = p_processing_id
  FOR UPDATE;

  v_source_emitter_rut := upper(regexp_replace(btrim(v_processing.emitter_rut), '[^0-9Kk]', '', 'g'));
  v_type := CASE WHEN v_processing.source_document_type = 61 THEN 'CREDIT_NOTE' ELSE 'DEBIT_NOTE' END;

  SELECT * INTO v_settings
  FROM cuentas_por_pagar.tributary_financial_application_settings
  WHERE company_id = v_processing.company_id;
  IF NOT FOUND OR NOT v_settings.enabled OR v_settings.activation_cutoff_date IS NULL THEN
    RETURN jsonb_build_object('status', 'SKIPPED_DISABLED', 'processing_id', p_processing_id);
  END IF;

  SELECT * INTO v_existing
  FROM cuentas_por_pagar.tributary_financial_adjustment_applications
  WHERE source_processing_id = p_processing_id
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.application_status <> 'PENDING_TARGET_INVOICE' THEN
      RETURN jsonb_build_object(
        'status', v_existing.application_status,
        'application_id', v_existing.id,
        'target_invoice_id', v_existing.target_invoice_id,
        'adjustment_amount_clp', v_existing.adjustment_amount_clp,
        'reason', v_existing.reason
      );
    END IF;

    IF v_existing.attempt_count >= v_max_attempts THEN
      v_reason := 'Se alcanzó el límite de reintentos esperando la factura objetivo reconocida';
      UPDATE cuentas_por_pagar.tributary_financial_adjustment_applications
      SET application_status = 'SKIPPED_INVALID',
          reason = v_reason,
          last_attempt_at = now()
      WHERE id = v_existing.id;
      RETURN jsonb_build_object(
        'status', 'SKIPPED_INVALID',
        'application_id', v_existing.id,
        'reason', v_reason
      );
    END IF;
  END IF;

  SELECT * INTO v_applied_existing
  FROM cuentas_por_pagar.tributary_financial_adjustment_applications a
  WHERE a.company_id = v_processing.company_id
    AND a.application_status = 'APPLIED'
    AND (
      a.source_bsale_document_id = v_processing.bsale_document_id
      OR (
        a.source_emitter_rut = v_source_emitter_rut
        AND a.source_document_type = v_processing.source_document_type
        AND a.source_document_folio = v_processing.source_document_folio
      )
    )
  LIMIT 1;
  IF FOUND THEN
    IF v_applied_existing.source_processing_id <> p_processing_id
       AND (v_processing.discrepancy_status <> 'NONE' OR v_processing.processing_status <> 'VALIDATED') THEN
      v_incident_fp := md5(
        'POST_APPLICATION_XML_CHANGE:' || v_applied_existing.id::text || ':' || p_processing_id::text
      );
      INSERT INTO cuentas_por_pagar.tributary_financial_application_incidents (
        company_id, application_id, source_processing_id, bsale_document_id,
        incident_type, severity, incident_fingerprint, reason, details
      ) VALUES (
        v_processing.company_id, v_applied_existing.id, p_processing_id, v_processing.bsale_document_id,
        'POST_APPLICATION_XML_CHANGE', 'HIGH', v_incident_fp,
        'Nueva evidencia XML posterior a una aplicación ya ejecutada',
        jsonb_build_object(
          'applied_processing_id', v_applied_existing.source_processing_id,
          'new_processing_id', p_processing_id,
          'new_processing_status', v_processing.processing_status,
          'new_discrepancy_status', v_processing.discrepancy_status
        )
      ) ON CONFLICT (company_id, incident_fingerprint) DO NOTHING;
    END IF;

    RETURN jsonb_build_object(
      'status', 'DUPLICATE',
      'application_id', v_applied_existing.id,
      'target_invoice_id', v_applied_existing.target_invoice_id,
      'adjustment_amount_clp', v_applied_existing.adjustment_amount_clp,
      'reason', 'La nota tributaria ya fue aplicada'
    );
  END IF;

  -- Bloquear si cualquier evidencia válida del documento presenta contradicciones.
  SELECT EXISTS (
    SELECT 1
    FROM cuentas_por_pagar.tributary_xml_processing p2
    WHERE p2.company_id = v_processing.company_id
      AND (
        p2.bsale_document_id = v_processing.bsale_document_id
        OR (
          upper(regexp_replace(btrim(p2.emitter_rut), '[^0-9Kk]', '', 'g')) = v_source_emitter_rut
          AND p2.source_document_type = v_processing.source_document_type
          AND p2.source_document_folio = v_processing.source_document_folio
        )
      )
      AND p2.processing_status IN ('VALIDATED', 'NO_REFERENCES')
      AND (
        p2.discrepancy_status <> 'NONE'
        OR EXISTS (
          SELECT 1
          FROM cuentas_por_pagar.tributary_xml_references r2
          WHERE r2.processing_id = p2.id
            AND r2.discrepancy_status <> 'NONE'
        )
        OR (
          p2.id <> v_processing.id
          AND (
            p2.processing_status <> v_processing.processing_status
            OR EXISTS (
              SELECT 1 FROM cuentas_por_pagar.tributary_xml_references r2
              WHERE r2.processing_id = p2.id
                AND NOT EXISTS (
                  SELECT 1 FROM cuentas_por_pagar.tributary_xml_references r1
                  WHERE r1.processing_id = v_processing.id
                    AND r1.reference_fingerprint = r2.reference_fingerprint
                )
            )
            OR EXISTS (
              SELECT 1 FROM cuentas_por_pagar.tributary_xml_references r1
              WHERE r1.processing_id = v_processing.id
                AND NOT EXISTS (
                  SELECT 1 FROM cuentas_por_pagar.tributary_xml_references r2
                  WHERE r2.processing_id = p2.id
                    AND r2.reference_fingerprint = r1.reference_fingerprint
                )
            )
          )
        )
      )
  ) INTO v_has_contradiction;

  IF v_processing.processing_status <> 'VALIDATED'
     OR v_processing.discrepancy_status <> 'NONE'
     OR v_processing.source_document_type NOT IN (56, 61)
     OR NOT (v_source_emitter_rut ~ '^[0-9]{1,8}[0-9K]$')
     OR v_has_contradiction THEN
    v_reason := CASE
      WHEN v_has_contradiction OR v_processing.discrepancy_status <> 'NONE'
        THEN 'La evidencia XML del documento presenta contradicciones'
      ELSE 'La evidencia no está validada o tiene identidad/tipo DTE inválido'
    END;
    IF v_has_contradiction OR v_processing.discrepancy_status <> 'NONE' THEN
      v_incident_fp := md5('CONTRADICTORY_XML_EVIDENCE:' || p_processing_id::text);
      INSERT INTO cuentas_por_pagar.tributary_financial_application_incidents (
        company_id, source_processing_id, bsale_document_id,
        incident_type, severity, incident_fingerprint, reason, details
      ) VALUES (
        v_processing.company_id, p_processing_id, v_processing.bsale_document_id,
        'CONTRADICTORY_XML_EVIDENCE', 'HIGH', v_incident_fp, v_reason,
        jsonb_build_object(
          'processing_id', p_processing_id,
          'processing_status', v_processing.processing_status,
          'discrepancy_status', v_processing.discrepancy_status
        )
      ) ON CONFLICT (company_id, incident_fingerprint) DO NOTHING;
    END IF;

    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, NULL, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = NULL,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  SELECT * INTO v_source
  FROM integraciones.bsale_third_party_documents d
  WHERE d.company_id = v_processing.company_id
    AND d.bsale_document_id = v_processing.bsale_document_id
    AND d.code_sii = v_processing.source_document_type::text
    AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_processing.source_document_folio::text
    AND d.issuer_rut_normalized = v_source_emitter_rut
  FOR SHARE;
  IF NOT FOUND OR v_source.total_amount <= 0 OR v_source.emission_date <= v_settings.activation_cutoff_date THEN
    v_reason := CASE
      WHEN NOT FOUND THEN 'Documento fuente no coincide con el espejo Bsale'
      WHEN v_source.total_amount <= 0 THEN 'Documento fuente con monto inválido'
      ELSE 'Documento fuera de la frontera prospectiva'
    END;
    v_amount := CASE WHEN FOUND AND v_source.total_amount > 0 THEN round(v_source.total_amount, 2) ELSE NULL END;
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  IF v_source.total_amount IS DISTINCT FROM v_processing.validated_total_amount_clp THEN
    v_reason := 'Importe Bsale distinto del MntTotal validado del XML';
    v_incident_fp := md5('CONTRADICTORY_XML_AMOUNT:' || p_processing_id::text || ':' || v_source.total_amount::text);
    INSERT INTO cuentas_por_pagar.tributary_financial_application_incidents (
      company_id, source_processing_id, bsale_document_id, incident_type, severity,
      incident_fingerprint, reason, details
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id,
      'CONTRADICTORY_XML_EVIDENCE', 'HIGH', v_incident_fp, v_reason,
      jsonb_build_object('validated_total_amount_clp', v_processing.validated_total_amount_clp,
                         'bsale_total_amount_clp', v_source.total_amount)
    ) ON CONFLICT (company_id, incident_fingerprint) DO NOTHING;
    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  v_amount := v_processing.validated_total_amount_clp;

  SELECT coalesce(array_agg(upper(btrim(tok))), ARRAY[]::text[])
  INTO v_source_sii_tokens
  FROM unnest(coalesce(v_source.sii_status, ARRAY[]::text[])) AS tok
  WHERE nullif(btrim(tok), '') IS NOT NULL;

  IF coalesce(v_source.canceled, 0) <> 0
     OR v_source_sii_tokens && ARRAY['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[] THEN
    v_reason := 'Documento fuente anulado, cancelado o reclamado en SII/Bsale';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  SELECT count(DISTINCT (r.referenced_document_type, r.referenced_document_folio))::integer
  INTO v_dte_ref_count
  FROM cuentas_por_pagar.tributary_xml_references r
  WHERE r.processing_id = p_processing_id
    AND r.discrepancy_status = 'NONE'
    AND r.referenced_document_type IN ('33', '34', '56', '61')
    AND r.referenced_document_folio IS NOT NULL;
  IF v_dte_ref_count > 1 THEN
    v_reason := 'La evidencia referencia más de un documento tributario';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_AMBIGUOUS', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_AMBIGUOUS',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_AMBIGUOUS', 'reason', v_reason);
  END IF;

  SELECT count(DISTINCT (r.referenced_document_type, r.referenced_document_folio))::integer
  INTO v_ref_count
  FROM cuentas_por_pagar.tributary_xml_references r
  WHERE r.processing_id = p_processing_id
    AND r.discrepancy_status = 'NONE'
    AND r.referenced_document_type IN ('33', '34')
    AND r.referenced_document_folio IS NOT NULL;
  IF v_ref_count = 0 THEN
    v_reason := 'No existe referencia tributaria fiable a una factura';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_NO_REFERENCE', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_NO_REFERENCE',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_NO_REFERENCE', 'reason', v_reason);
  END IF;
  IF v_ref_count > 1 THEN
    v_reason := 'La evidencia referencia más de una factura objetivo';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_AMBIGUOUS', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_AMBIGUOUS',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_AMBIGUOUS', 'reason', v_reason);
  END IF;

  SELECT
    r.referenced_document_type::smallint AS document_type,
    r.referenced_document_folio AS folio,
    nullif(btrim(r.reference_code), '') AS reference_code
  INTO v_target
  FROM cuentas_por_pagar.tributary_xml_references r
  WHERE r.processing_id = p_processing_id
    AND r.discrepancy_status = 'NONE'
    AND r.referenced_document_type IN ('33', '34')
    AND r.referenced_document_folio IS NOT NULL
  LIMIT 1;

  SELECT count(DISTINCT coalesce(nullif(btrim(r.reference_code), ''), '__NULL__'))::integer
  INTO v_ref_code_count
  FROM cuentas_por_pagar.tributary_xml_references r
  WHERE r.processing_id = p_processing_id
    AND r.discrepancy_status = 'NONE'
    AND r.referenced_document_type = v_target.document_type::text
    AND r.referenced_document_folio = v_target.folio;
  IF v_ref_code_count > 1 THEN
    v_reason := 'La referencia presenta códigos de referencia ambiguos o contradictorios';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_AMBIGUOUS', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_AMBIGUOUS',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_AMBIGUOUS', 'reason', v_reason);
  END IF;

  IF v_target.reference_code = '2' THEN
    v_reason := 'Corrección exclusivamente textual (CodRef=2): no aplica ajuste financiero';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_NON_FINANCIAL', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_NON_FINANCIAL',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_NON_FINANCIAL', 'reason', v_reason);
  END IF;

  IF v_target.reference_code IS NULL OR v_target.reference_code NOT IN ('1', '3') THEN
    v_reason := 'Código de referencia tributaria inválido o no financiero';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  -- Identificar la factura objetivo en Bsale por empresa, mismo RUT emisor normalizado, tipo DTE y folio.
  SELECT count(*)::integer, min(d.bsale_document_id), min(d.issuer_rut_normalized)
  INTO v_target_count, v_target_bsale_document_id, v_target_issuer_rut
  FROM integraciones.bsale_third_party_documents d
  WHERE d.company_id = v_processing.company_id
    AND d.issuer_rut_normalized = v_source_emitter_rut
    AND d.code_sii = v_target.document_type::text
    AND regexp_replace(btrim(d.document_folio), '^0+([0-9])', '\1') = v_target.folio::text;

  IF v_target_count = 0 THEN
    v_reason := 'La factura objetivo aún no existe en el espejo Bsale';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'PENDING_TARGET_INVOICE', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'PENDING_TARGET_INVOICE',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'PENDING_TARGET_INVOICE', 'reason', v_reason);
  END IF;

  IF v_target_count > 1 THEN
    v_reason := 'La factura objetivo es ambigua en el espejo Bsale';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_AMBIGUOUS', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_AMBIGUOUS',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_AMBIGUOUS', 'reason', v_reason);
  END IF;

  SELECT * INTO v_target_doc
  FROM integraciones.bsale_third_party_documents d
  WHERE d.company_id = v_processing.company_id
    AND d.bsale_document_id = v_target_bsale_document_id;

  SELECT coalesce(array_agg(upper(btrim(tok))), ARRAY[]::text[])
  INTO v_target_sii_tokens
  FROM unnest(coalesce(v_target_doc.sii_status, ARRAY[]::text[])) AS tok
  WHERE nullif(btrim(tok), '') IS NOT NULL;

  IF coalesce(v_target_doc.canceled, 0) <> 0
     OR v_target_sii_tokens && ARRAY['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[] THEN
    v_reason := 'La factura objetivo está anulada, cancelada o reclamada en SII/Bsale';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  -- Identificar la factura objetivo en CxP por empresa, RUT normalizado, tipo DTE, folio e identidad Bsale.
  SELECT count(*)::integer INTO v_bsale_mismatch_count
  FROM cuentas_por_pagar.invoices i
  WHERE i.company_id = v_processing.company_id
    AND upper(regexp_replace(btrim(i.issuer_rut), '[^0-9Kk]', '', 'g')) = v_target_issuer_rut
    AND regexp_replace(btrim(i.document_folio), '^0+([0-9])', '\1') = v_target.folio::text
    AND (
      i.document_type = v_target.document_type::text
      OR (v_target.document_type = 33 AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
    )
    AND i.source_bsale_document_id IS NOT NULL
    AND i.source_bsale_document_id <> v_target_bsale_document_id;

  IF v_bsale_mismatch_count > 0 THEN
    v_reason := 'La factura objetivo CxP posee una identidad Bsale incompatible';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  SELECT
    count(*) FILTER (WHERE i.validation_status = 'VALIDATED')::integer,
    count(*) FILTER (WHERE i.validation_status = 'PENDING')::integer,
    count(*) FILTER (WHERE i.validation_status = 'REJECTED')::integer
  INTO v_invoice_count, v_pending_invoice_count, v_rejected_invoice_count
  FROM cuentas_por_pagar.invoices i
  WHERE i.company_id = v_processing.company_id
    AND upper(regexp_replace(btrim(i.issuer_rut), '[^0-9Kk]', '', 'g')) = v_target_issuer_rut
    AND regexp_replace(btrim(i.document_folio), '^0+([0-9])', '\1') = v_target.folio::text
    AND (
      i.document_type = v_target.document_type::text
      OR (v_target.document_type = 33 AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
    )
    AND (i.source_bsale_document_id IS NULL OR i.source_bsale_document_id = v_target_bsale_document_id);

  IF v_invoice_count > 1 THEN
    v_reason := 'La factura objetivo CxP es ambigua';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'SKIPPED_AMBIGUOUS', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_AMBIGUOUS',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_AMBIGUOUS', 'reason', v_reason);
  END IF;

  IF v_invoice_count = 0 THEN
    IF v_rejected_invoice_count > 0 AND v_pending_invoice_count = 0 THEN
      v_reason := 'La factura objetivo CxP fue rechazada';
      INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
        company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
        source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
        application_status, reason
      ) VALUES (
        v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
        v_processing.source_document_type, v_processing.source_document_folio,
        v_type, v_amount, 'SKIPPED_INVALID', v_reason
      )
      ON CONFLICT (source_processing_id) DO UPDATE SET
        adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
        application_status = 'SKIPPED_INVALID',
        reason = EXCLUDED.reason,
        attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
        last_attempt_at = now()
      WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

      RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
    END IF;

    v_reason := 'La factura objetivo CxP todavía no existe o no está reconocida';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio,
      v_type, v_amount, 'PENDING_TARGET_INVOICE', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'PENDING_TARGET_INVOICE',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'PENDING_TARGET_INVOICE', 'reason', v_reason);
  END IF;

  -- CxP-10.24: orden canónico de bloqueos compartido con pagos individuales/agrupados y programaciones
  -- (bsale -> rut:folio -> inv -> fila FOR UPDATE) para serializar sin interbloqueos.
  SELECT * INTO v_invoice
  FROM cuentas_por_pagar.invoices i
  WHERE i.company_id = v_processing.company_id
    AND upper(regexp_replace(btrim(i.issuer_rut), '[^0-9Kk]', '', 'g')) = v_target_issuer_rut
    AND regexp_replace(btrim(i.document_folio), '^0+([0-9])', '\1') = v_target.folio::text
    AND (
      i.document_type = v_target.document_type::text
      OR (v_target.document_type = 33 AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
    )
    AND (i.source_bsale_document_id IS NULL OR i.source_bsale_document_id = v_target_bsale_document_id)
    AND i.validation_status = 'VALIDATED';
  PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_target_bsale_document_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_invoice.issuer_rut || ':' || v_invoice.document_folio, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_invoice.id::text, 0));

  SELECT * INTO v_invoice
  FROM cuentas_por_pagar.invoices i
  WHERE i.company_id = v_processing.company_id
    AND upper(regexp_replace(btrim(i.issuer_rut), '[^0-9Kk]', '', 'g')) = v_target_issuer_rut
    AND regexp_replace(btrim(i.document_folio), '^0+([0-9])', '\1') = v_target.folio::text
    AND (
      i.document_type = v_target.document_type::text
      OR (v_target.document_type = 33 AND i.document_type IN ('FA', 'FACTURA', 'INVOICE'))
    )
    AND (i.source_bsale_document_id IS NULL OR i.source_bsale_document_id = v_target_bsale_document_id)
    AND i.validation_status = 'VALIDATED'
  FOR UPDATE;

  -- CxP-10.24: preservar históricos Excel (importados o con evidencia de pendiente Excel, cuyo saldo ya incorpora NC).
  v_is_excel_historical := v_invoice.origin = 'HISTORICAL_IMPORT' OR EXISTS (
    SELECT 1
    FROM cuentas_por_pagar.historical_pending_excel_records hp
    WHERE hp.company_id = v_invoice.company_id
      AND hp.issuer_rut_normalized = v_target_issuer_rut
      AND regexp_replace(btrim(hp.document_folio), '^0+([0-9])', '\1') = v_target.folio::text
  );

  IF v_is_excel_historical THEN
    v_reason := 'Factura histórica de Excel: no se duplica su ajuste histórico';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, target_invoice_id, target_bsale_document_id,
      target_document_type, target_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio, v_invoice.id,
      v_target_bsale_document_id, v_target.document_type, v_target.folio,
      v_type, v_amount, 'SKIPPED_HISTORICAL_EXCEL', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      target_invoice_id = EXCLUDED.target_invoice_id,
      target_bsale_document_id = EXCLUDED.target_bsale_document_id,
      target_document_type = EXCLUDED.target_document_type,
      target_document_folio = EXCLUDED.target_document_folio,
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_HISTORICAL_EXCEL',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_HISTORICAL_EXCEL', 'reason', v_reason);
  END IF;

  IF v_type = 'CREDIT_NOTE' AND round(coalesce(v_invoice.credit_note_amount_clp, 0) + v_amount, 2) > round(coalesce(v_invoice.total_amount, 0) + coalesce(v_invoice.debit_note_amount_clp, 0), 2) THEN
    v_reason := 'La nota de crédito acumulada supera el monto neto permitido';
    INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
      company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
      source_document_type, source_document_folio, target_invoice_id, target_bsale_document_id,
      target_document_type, target_document_folio, adjustment_type, adjustment_amount_clp,
      application_status, reason
    ) VALUES (
      v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
      v_processing.source_document_type, v_processing.source_document_folio, v_invoice.id,
      v_target_bsale_document_id, v_target.document_type, v_target.folio,
      v_type, v_amount, 'SKIPPED_INVALID', v_reason
    )
    ON CONFLICT (source_processing_id) DO UPDATE SET
      target_invoice_id = EXCLUDED.target_invoice_id,
      target_bsale_document_id = EXCLUDED.target_bsale_document_id,
      target_document_type = EXCLUDED.target_document_type,
      target_document_folio = EXCLUDED.target_document_folio,
      adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
      application_status = 'SKIPPED_INVALID',
      reason = EXCLUDED.reason,
      attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
      last_attempt_at = now()
    WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE';

    RETURN jsonb_build_object('status', 'SKIPPED_INVALID', 'reason', v_reason);
  END IF;

  -- Capacidad transaccional: prepare_invoice permite exclusivamente el cambio de NC/ND sin reabrir la
  -- validación ni exigir ausencia de pagos activos (CxP-10.24).
  INSERT INTO cuentas_por_pagar.tributary_adjustment_capabilities (transaction_id, backend_pid)
  VALUES (txid_current(), pg_backend_pid())
  ON CONFLICT DO NOTHING;

  UPDATE cuentas_por_pagar.invoices
  SET credit_note_amount_clp = CASE WHEN v_type = 'CREDIT_NOTE' THEN round(coalesce(credit_note_amount_clp, 0) + v_amount, 2) ELSE credit_note_amount_clp END,
      debit_note_amount_clp = CASE WHEN v_type = 'DEBIT_NOTE' THEN round(coalesce(debit_note_amount_clp, 0) + v_amount, 2) ELSE debit_note_amount_clp END
  WHERE id = v_invoice.id AND company_id = v_invoice.company_id;

  INSERT INTO cuentas_por_pagar.tributary_financial_adjustment_applications (
    company_id, source_processing_id, source_bsale_document_id, source_emitter_rut,
    source_document_type, source_document_folio, target_invoice_id, target_bsale_document_id,
    target_document_type, target_document_folio, adjustment_type, adjustment_amount_clp,
    application_status, applied_at
  ) VALUES (
    v_processing.company_id, p_processing_id, v_processing.bsale_document_id, v_source_emitter_rut,
    v_processing.source_document_type, v_processing.source_document_folio, v_invoice.id,
    v_target_bsale_document_id, v_target.document_type, v_target.folio,
    v_type, v_amount, 'APPLIED', now()
  )
  ON CONFLICT (source_processing_id) DO UPDATE SET
    target_invoice_id = EXCLUDED.target_invoice_id,
    target_bsale_document_id = EXCLUDED.target_bsale_document_id,
    target_document_type = EXCLUDED.target_document_type,
    target_document_folio = EXCLUDED.target_document_folio,
    adjustment_amount_clp = EXCLUDED.adjustment_amount_clp,
    application_status = 'APPLIED',
    reason = NULL,
    attempt_count = cuentas_por_pagar.tributary_financial_adjustment_applications.attempt_count + 1,
    last_attempt_at = now(),
    applied_at = EXCLUDED.applied_at
  WHERE cuentas_por_pagar.tributary_financial_adjustment_applications.application_status = 'PENDING_TARGET_INVOICE'
  RETURNING id INTO v_application_id;

  -- CxP-10.24: una NC reduce programaciones que excedan el nuevo saldo; una ND nunca las aumenta.
  IF v_type = 'CREDIT_NOTE' THEN
    v_schedule_result := cuentas_por_pagar.reduce_payment_schedules_to_balance(
      v_invoice.company_id, v_invoice.id, v_application_id,
      'Reducción automática por NC tributaria folio ' || v_processing.source_document_folio::text
    );
  END IF;

  -- La capacidad cubre toda la aplicación, incluida la reducción de cuotas,
  -- y se limpia antes de devolver el resultado dentro de la misma transacción.
  DELETE FROM cuentas_por_pagar.tributary_adjustment_capabilities
  WHERE transaction_id = txid_current() AND backend_pid = pg_backend_pid();

  SELECT * INTO v_invoice
  FROM cuentas_por_pagar.invoices
  WHERE id = v_invoice.id AND company_id = v_invoice.company_id;
  v_balance := cuentas_por_pagar.compute_invoice_balance(
    v_invoice,
    (
      SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
      FROM cuentas_por_pagar.invoice_payments p
      LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
      WHERE p.company_id = v_invoice.company_id AND p.invoice_id = v_invoice.id
    )
  );

  RETURN jsonb_build_object(
    'status', 'APPLIED',
    'application_id', v_application_id,
    'target_invoice_id', v_invoice.id,
    'adjustment_type', v_type,
    'adjustment_amount_clp', v_amount,
    'current_balance', v_balance -> 'current_balance',
    'credit_balance_clp', v_balance -> 'credit_balance_clp',
    'schedules', v_schedule_result
  );
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.apply_tributary_financial_adjustment(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cuentas_por_pagar.apply_tributary_financial_adjustment(uuid) TO service_role;

CREATE OR REPLACE FUNCTION cuentas_por_pagar.trigger_tributary_financial_application()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
BEGIN
  PERFORM cuentas_por_pagar.apply_tributary_financial_adjustment(NEW.processing_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.trigger_tributary_financial_application() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cuentas_por_pagar.trigger_tributary_financial_application() TO service_role;

DROP TRIGGER IF EXISTS tributary_financial_application_after_reference
  ON cuentas_por_pagar.tributary_xml_references;
CREATE CONSTRAINT TRIGGER tributary_financial_application_after_reference
  AFTER INSERT ON cuentas_por_pagar.tributary_xml_references
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION cuentas_por_pagar.trigger_tributary_financial_application();

CREATE OR REPLACE FUNCTION cuentas_por_pagar.record_tributary_xml_post_evidence_incident()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
  v_norm_rut text := upper(regexp_replace(btrim(NEW.emitter_rut), '[^0-9Kk]', '', 'g'));
  v_app cuentas_por_pagar.tributary_financial_adjustment_applications%ROWTYPE;
  v_fp text;
BEGIN
  FOR v_app IN
    SELECT *
    FROM cuentas_por_pagar.tributary_financial_adjustment_applications a
    WHERE a.company_id = NEW.company_id
      AND a.application_status = 'APPLIED'
      AND (
        a.source_bsale_document_id = NEW.bsale_document_id
        OR (
          a.source_emitter_rut = v_norm_rut
          AND a.source_document_type = NEW.source_document_type
          AND a.source_document_folio = NEW.source_document_folio
        )
      )
  LOOP
    IF v_app.source_processing_id <> NEW.id
       OR NEW.discrepancy_status <> 'NONE'
       OR NEW.processing_status <> 'VALIDATED' THEN
      v_fp := md5(
        'POST_APPLICATION_XML_CHANGE:' || v_app.id::text || ':' || NEW.id::text || ':' ||
        NEW.processing_status || ':' || NEW.discrepancy_status
      );
      INSERT INTO cuentas_por_pagar.tributary_financial_application_incidents (
        company_id, application_id, source_processing_id, bsale_document_id,
        incident_type, severity, incident_fingerprint, reason, details
      ) VALUES (
        NEW.company_id, v_app.id, NEW.id, NEW.bsale_document_id,
        'POST_APPLICATION_XML_CHANGE', 'HIGH', v_fp,
        'Cambio o nueva evidencia XML posterior a una aplicación ya ejecutada',
        jsonb_build_object(
          'applied_processing_id', v_app.source_processing_id,
          'event_processing_id', NEW.id,
          'processing_status', NEW.processing_status,
          'discrepancy_status', NEW.discrepancy_status
        )
      ) ON CONFLICT (company_id, incident_fingerprint) DO NOTHING;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.record_tributary_xml_post_evidence_incident() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cuentas_por_pagar.record_tributary_xml_post_evidence_incident() TO service_role;

DROP TRIGGER IF EXISTS tributary_financial_incident_after_xml_processing
  ON cuentas_por_pagar.tributary_xml_processing;
CREATE TRIGGER tributary_financial_incident_after_xml_processing
  AFTER INSERT OR UPDATE ON cuentas_por_pagar.tributary_xml_processing
  FOR EACH ROW
  EXECUTE FUNCTION cuentas_por_pagar.record_tributary_xml_post_evidence_incident();

CREATE OR REPLACE FUNCTION cuentas_por_pagar.record_bsale_post_application_incident()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
  v_app cuentas_por_pagar.tributary_financial_adjustment_applications%ROWTYPE;
  v_sii_tokens text[];
  v_is_cancellation boolean := false;
  v_incident_type text;
  v_fp text;
BEGIN
  IF OLD.canceled IS NOT DISTINCT FROM NEW.canceled
     AND OLD.sii_status IS NOT DISTINCT FROM NEW.sii_status
     AND OLD.total_amount IS NOT DISTINCT FROM NEW.total_amount
     AND OLD.code_sii IS NOT DISTINCT FROM NEW.code_sii
     AND OLD.document_folio IS NOT DISTINCT FROM NEW.document_folio
     AND OLD.issuer_rut_normalized IS NOT DISTINCT FROM NEW.issuer_rut_normalized THEN
    RETURN NEW;
  END IF;

  SELECT coalesce(array_agg(upper(btrim(tok))), ARRAY[]::text[])
  INTO v_sii_tokens
  FROM unnest(coalesce(NEW.sii_status, ARRAY[]::text[])) AS tok
  WHERE nullif(btrim(tok), '') IS NOT NULL;

  v_is_cancellation := (
    coalesce(NEW.canceled, 0) <> 0
    OR v_sii_tokens && ARRAY['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO']::text[]
  );
  v_incident_type := CASE
    WHEN v_is_cancellation THEN 'POST_APPLICATION_SII_CANCELLATION'
    ELSE 'POST_APPLICATION_BSALE_CHANGE'
  END;

  FOR v_app IN
    SELECT *
    FROM cuentas_por_pagar.tributary_financial_adjustment_applications a
    WHERE a.company_id = NEW.company_id
      AND a.application_status = 'APPLIED'
      AND (
        a.source_bsale_document_id = NEW.bsale_document_id
        OR a.target_bsale_document_id = NEW.bsale_document_id
      )
  LOOP
    v_fp := md5(
      v_incident_type || ':' || v_app.id::text || ':' || NEW.bsale_document_id::text || ':' ||
      coalesce(NEW.canceled, 0)::text || ':' || array_to_string(v_sii_tokens, ',') || ':' ||
      coalesce(NEW.total_amount, 0)::text
    );
    INSERT INTO cuentas_por_pagar.tributary_financial_application_incidents (
      company_id, application_id, source_processing_id, bsale_document_id,
      incident_type, severity, incident_fingerprint, reason, details
    ) VALUES (
      NEW.company_id, v_app.id, v_app.source_processing_id, NEW.bsale_document_id,
      v_incident_type, CASE WHEN v_is_cancellation THEN 'CRITICAL' ELSE 'HIGH' END, v_fp,
      CASE
        WHEN v_is_cancellation THEN 'Anulación o reclamo SII/Bsale posterior a la aplicación financiera'
        ELSE 'Cambio de evidencia Bsale posterior a la aplicación financiera'
      END,
      jsonb_build_object(
        'role', CASE WHEN v_app.source_bsale_document_id = NEW.bsale_document_id THEN 'SOURCE_NOTE' ELSE 'TARGET_INVOICE' END,
        'old_canceled', OLD.canceled,
        'new_canceled', NEW.canceled,
        'old_sii_status', OLD.sii_status,
        'new_sii_status', NEW.sii_status,
        'old_total_amount', OLD.total_amount,
        'new_total_amount', NEW.total_amount
      )
    ) ON CONFLICT (company_id, incident_fingerprint) DO NOTHING;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.record_bsale_post_application_incident() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cuentas_por_pagar.record_bsale_post_application_incident() TO service_role;

DROP TRIGGER IF EXISTS tributary_financial_incident_after_bsale_update
  ON integraciones.bsale_third_party_documents;
CREATE TRIGGER tributary_financial_incident_after_bsale_update
  AFTER UPDATE ON integraciones.bsale_third_party_documents
  FOR EACH ROW
  EXECUTE FUNCTION cuentas_por_pagar.record_bsale_post_application_incident();

-- La función de saldo vigente incluye ambas notas y no modifica históricos ni pagos.
CREATE OR REPLACE FUNCTION cuentas_por_pagar.compute_invoice_balance(
  p_invoice cuentas_por_pagar.invoices,
  p_module_paid numeric
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
  v_module_paid numeric(18,2) := round(coalesce(p_module_paid, 0), 2);
  v_total numeric(18,2) := round(coalesce(p_invoice.total_amount, 0), 2);
  v_nc numeric(18,2) := round(coalesce(p_invoice.credit_note_amount_clp, 0), 2);
  v_nd numeric(18,2) := round(coalesce(p_invoice.debit_note_amount_clp, 0), 2);
  v_net numeric(18,2) := round(v_total - v_nc + v_nd, 2);
  v_initial numeric(18,2);
  v_prior_paid numeric(18,2);
  v_current numeric(18,2);
BEGIN
  IF p_invoice.validation_status <> 'VALIDATED' OR p_invoice.total_amount IS NULL OR p_invoice.total_amount <= 0 THEN
    RETURN jsonb_build_object('invoice_id', p_invoice.id, 'company_id', p_invoice.company_id, 'validation_status', p_invoice.validation_status, 'total_amount', p_invoice.total_amount, 'credit_note_amount_clp', v_nc, 'debit_note_amount_clp', v_nd, 'net_payable_amount', CASE WHEN p_invoice.total_amount IS NULL THEN NULL ELSE greatest(v_net, 0) END, 'initial_balance', NULL, 'prior_paid_amount', NULL, 'module_paid_amount', v_module_paid, 'total_paid_amount', NULL, 'current_balance', NULL, 'is_fully_paid', false, 'can_register_payment', false);
  END IF;
  IF v_module_paid < 0 OR v_nc < 0 OR v_nd < 0 OR v_net < 0 THEN
    RAISE EXCEPTION 'Montos de pago o notas inválidos' USING ERRCODE = 'P0001';
  END IF;
  IF p_invoice.prior_payment_status = 'NO_PRIOR_PAYMENTS' THEN
    v_initial := v_net;
  ELSIF p_invoice.prior_payment_status = 'PARTIAL_PRIOR_PAYMENTS' THEN
    v_initial := round(coalesce(p_invoice.historical_initial_balance, -1), 2);
    IF v_initial <= 0 OR v_initial >= v_net THEN RAISE EXCEPTION 'Saldo inicial histórico inválido' USING ERRCODE = 'P0001'; END IF;
  ELSIF p_invoice.prior_payment_status = 'FULLY_PAID_PRIOR' THEN
    v_initial := 0;
  ELSE
    RAISE EXCEPTION 'Estado de pagos anteriores inválido' USING ERRCODE = 'P0001';
  END IF;
  v_prior_paid := greatest(v_net - v_initial, 0);
  v_current := round(v_initial - v_module_paid, 2);
  IF v_current < 0 THEN RAISE EXCEPTION 'El saldo pendiente no puede ser negativo' USING ERRCODE = 'P0001'; END IF;
  RETURN jsonb_build_object('invoice_id', p_invoice.id, 'company_id', p_invoice.company_id, 'validation_status', p_invoice.validation_status, 'total_amount', v_total, 'credit_note_amount_clp', v_nc, 'debit_note_amount_clp', v_nd, 'net_payable_amount', v_net, 'prior_payment_status', p_invoice.prior_payment_status, 'historical_initial_balance', p_invoice.historical_initial_balance, 'historical_balance_cutoff_date', p_invoice.historical_balance_cutoff_date, 'initial_balance', v_initial, 'prior_paid_amount', v_prior_paid, 'module_paid_amount', v_module_paid, 'total_paid_amount', round(v_prior_paid + v_module_paid, 2), 'current_balance', v_current, 'is_fully_paid', v_current = 0, 'can_register_payment', v_current > 0);
END;
$$;
