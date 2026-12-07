CREATE TABLE cuentas_por_pagar.third_party_adjustment_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE RESTRICT,
  adjustment_document_id uuid NOT NULL REFERENCES integraciones.bsale_third_party_documents(id) ON DELETE RESTRICT,
  target_document_id uuid REFERENCES integraciones.bsale_third_party_documents(id) ON DELETE RESTRICT,
  target_document_type text NOT NULL,
  target_document_folio text NOT NULL DEFAULT '',
  evidence_status text NOT NULL CHECK (evidence_status IN (
    'CROSSCHECKED_EXCEL_BSALE',
    'PENDING_TARGET_NOT_SYNCED',
    'PENDING_REFERENCE',
    'PENDING_SOURCE_NOT_IN_EXCEL'
  )),
  source_row integer,
  source_file text NOT NULL,
  source_file_sha256 text NOT NULL CHECK (source_file_sha256 ~ '^[0-9a-f]{64}$'),
  source_observation text,
  adjustment_amount_clp numeric(18,2) NOT NULL CHECK (adjustment_amount_clp >= 0),
  allocation_amount_clp numeric(18,2) CHECK (allocation_amount_clp >= 0 AND allocation_amount_clp <= adjustment_amount_clp),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT third_party_adjustment_links_unique UNIQUE (company_id, adjustment_document_id, target_document_type, target_document_folio),
  CONSTRAINT third_party_adjustment_links_status_chk CHECK (
    (evidence_status = 'CROSSCHECKED_EXCEL_BSALE' AND target_document_id IS NOT NULL)
    OR
    (evidence_status <> 'CROSSCHECKED_EXCEL_BSALE' AND target_document_id IS NULL)
  ),
  CONSTRAINT third_party_adjustment_links_target_chk CHECK (
    (target_document_type = 'UNKNOWN' AND target_document_folio = '')
    OR
    (target_document_type <> 'UNKNOWN' AND target_document_folio ~ '^[0-9]+$')
  ),
  CONSTRAINT third_party_adjustment_links_source_chk CHECK (
    (evidence_status = 'PENDING_SOURCE_NOT_IN_EXCEL' AND source_row IS NULL)
    OR
    (evidence_status <> 'PENDING_SOURCE_NOT_IN_EXCEL' AND source_row >= 2)
  )
);
CREATE INDEX third_party_adjustment_links_adjustment_idx
  ON cuentas_por_pagar.third_party_adjustment_links (company_id, adjustment_document_id);
CREATE INDEX third_party_adjustment_links_target_idx
  ON cuentas_por_pagar.third_party_adjustment_links (company_id, target_document_id)
  WHERE target_document_id IS NOT NULL;
ALTER TABLE cuentas_por_pagar.third_party_adjustment_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.third_party_adjustment_links FROM anon, authenticated;
GRANT SELECT ON TABLE cuentas_por_pagar.third_party_adjustment_links TO authenticated;
CREATE POLICY third_party_adjustment_links_read
  ON cuentas_por_pagar.third_party_adjustment_links
  FOR SELECT TO authenticated
  USING (cuentas_por_pagar.can_access(company_id));
COMMENT ON TABLE cuentas_por_pagar.third_party_adjustment_links IS
  'Evidencia de asociaciones documentales CxP cotejadas con Excel y Bsale; no modifica saldos ni registra pagos. No usar como asiento contable sin conciliacion financiera separada.';
