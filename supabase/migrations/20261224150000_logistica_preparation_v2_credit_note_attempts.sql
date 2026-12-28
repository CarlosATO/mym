-- Preparación de Pedidos V2 · intentos idempotentes de Nota de Crédito total.
-- No modifica tablas existentes ni emite documentos.
BEGIN;

CREATE TABLE logistica.sales_order_credit_note_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES core.companies(id),
  card_id uuid NOT NULL REFERENCES logistica.sales_order_preparation_cards(id),
  invoice_attempt_id uuid NOT NULL REFERENCES logistica.sales_order_invoice_attempts(id),
  invoice_bsale_id bigint NOT NULL CHECK (invoice_bsale_id > 0),
  fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN (
    'SUBMITTING', 'UNKNOWN', 'CONFIRMED',
    'RECONCILIATION_REQUIRED', 'FAILED_RETRYABLE'
  )),
  bsale_return_id bigint,
  bsale_credit_note_id bigint,
  bsale_credit_note_number text,
  payload_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error text,
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  confirmed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sales_order_credit_note_attempts_card_idx
  ON logistica.sales_order_credit_note_attempts(company_id, card_id, created_at DESC);

CREATE UNIQUE INDEX sales_order_credit_note_attempts_active_key
  ON logistica.sales_order_credit_note_attempts(company_id, invoice_bsale_id)
  WHERE status IN ('SUBMITTING', 'UNKNOWN', 'RECONCILIATION_REQUIRED', 'CONFIRMED');

ALTER TABLE logistica.sales_order_credit_note_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE logistica.sales_order_credit_note_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE logistica.sales_order_credit_note_attempts TO service_role;

CREATE POLICY sales_order_credit_note_attempts_service
  ON logistica.sales_order_credit_note_attempts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMENT ON TABLE logistica.sales_order_credit_note_attempts IS
  'Intentos idempotentes de Nota de Crédito total desde Preparación V2. Un solo intento activo por factura.';

COMMIT;
