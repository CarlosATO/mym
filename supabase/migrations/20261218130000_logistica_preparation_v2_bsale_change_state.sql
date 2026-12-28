-- ============================================================================
-- Preparación de Pedidos V2 · estado liviano de cambios Bsale
--
-- Migración aditiva y aislada de la versión actual. Guarda por tarjeta:
-- - baseline_snapshot: última foto comercial/operativa aceptada o absorbida.
-- - has_bsale_change + bsale_change_diff: banderita roja y diff exacto para
--   tarjetas desde En preparación hasta antes de Facturado.
--
-- En Pendientes (y Facturado/Cerrado) el estado se elimina: los cambios del
-- espejo Bsale se absorben en silencio y sin banderita.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS logistica.sales_order_preparation_v2_bsale_state (
  card_id uuid PRIMARY KEY REFERENCES logistica.sales_order_preparation_cards(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE RESTRICT,
  baseline_snapshot jsonb NOT NULL,
  has_bsale_change boolean NOT NULL DEFAULT false,
  bsale_change_diff jsonb,
  last_status text,
  flagged_at timestamptz,
  last_checked_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sales_order_preparation_v2_bsale_state_flagged
  ON logistica.sales_order_preparation_v2_bsale_state(company_id, has_bsale_change)
  WHERE has_bsale_change = true;

ALTER TABLE logistica.sales_order_preparation_v2_bsale_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sales_order_preparation_v2_bsale_state_service
  ON logistica.sales_order_preparation_v2_bsale_state;
CREATE POLICY sales_order_preparation_v2_bsale_state_service
  ON logistica.sales_order_preparation_v2_bsale_state
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE logistica.sales_order_preparation_v2_bsale_state FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE logistica.sales_order_preparation_v2_bsale_state TO service_role;

DROP TRIGGER IF EXISTS trg_sales_order_preparation_v2_bsale_state_updated_at
  ON logistica.sales_order_preparation_v2_bsale_state;
CREATE TRIGGER trg_sales_order_preparation_v2_bsale_state_updated_at
  BEFORE UPDATE ON logistica.sales_order_preparation_v2_bsale_state
  FOR EACH ROW
  EXECUTE FUNCTION portal.set_updated_at();

-- Al entrar a Pendientes / Facturado / Cancelada se descarta el baseline V2:
-- el próximo ingreso a una etapa con seguimiento vuelve a fotografiar el
-- estado vigente sin arrastrar cambios absorbidos en silencio.
CREATE OR REPLACE FUNCTION logistica.reset_sales_order_preparation_v2_bsale_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, logistica
AS $function$
BEGIN
  IF NEW.status NOT IN ('IN_PREPARATION', 'IN_AUDIT', 'AUDITED', 'READY_TO_INVOICE') THEN
    DELETE FROM logistica.sales_order_preparation_v2_bsale_state
    WHERE card_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION logistica.reset_sales_order_preparation_v2_bsale_state() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reset_sales_order_preparation_v2_bsale_state
  ON logistica.sales_order_preparation_cards;
CREATE TRIGGER trg_reset_sales_order_preparation_v2_bsale_state
  AFTER UPDATE OF status ON logistica.sales_order_preparation_cards
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION logistica.reset_sales_order_preparation_v2_bsale_state();

COMMENT ON TABLE logistica.sales_order_preparation_v2_bsale_state IS
  'V2: baseline y banderita/diff de cambios Bsale por tarjeta. Pendientes y Facturado no conservan estado.';

COMMIT;
