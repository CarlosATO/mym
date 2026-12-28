\set ON_ERROR_STOP on
-- Prueba focalizada LOG-NC-02: ejecutar únicamente en una base PostgreSQL desechable y vacía.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;

CREATE SCHEMA integraciones;
CREATE SCHEMA logistica;

CREATE TABLE integraciones.bsale_documents (
  company_id uuid NOT NULL,
  bsale_id bigint NOT NULL,
  number int,
  document_type_id int,
  state int,
  total_amount numeric(14,2),
  raw_json jsonb,
  UNIQUE (company_id, bsale_id)
);

CREATE TABLE integraciones.bsale_document_references (
  company_id uuid NOT NULL,
  bsale_document_id bigint NOT NULL,
  referenced_document_id bigint,
  referenced_document_number text,
  referenced_document_type_id bigint,
  referenced_document_type text,
  reference_code text
);
CREATE INDEX idx_bsale_doc_ref_doc_id ON integraciones.bsale_document_references(company_id, bsale_document_id);
CREATE INDEX idx_bsale_doc_ref_num ON integraciones.bsale_document_references(company_id, referenced_document_number);

CREATE TABLE integraciones.bsale_document_details (
  company_id uuid NOT NULL,
  bsale_id bigint NOT NULL,
  bsale_document_id bigint NOT NULL,
  variant_id int,
  quantity numeric(14,3),
  net_amount numeric(14,2),
  total_amount numeric(14,2),
  UNIQUE (company_id, bsale_id)
);
CREATE INDEX idx_bsale_detail_doc ON integraciones.bsale_document_details(company_id, bsale_document_id);

CREATE TABLE integraciones.bsale_credit_note_returns (
  company_id uuid NOT NULL,
  bsale_credit_note_id bigint NOT NULL,
  bsale_return_id bigint NOT NULL,
  referenced_document_id bigint,
  return_date timestamptz,
  motive text,
  return_type integer,
  amount numeric(14,2),
  price_adjustment boolean,
  edit_texts boolean,
  raw_json jsonb,
  UNIQUE (company_id, bsale_return_id),
  UNIQUE (company_id, bsale_credit_note_id, bsale_return_id)
);
CREATE INDEX idx_bsale_credit_note_returns_credit_note
  ON integraciones.bsale_credit_note_returns(company_id, bsale_credit_note_id);
CREATE INDEX idx_bsale_credit_note_returns_referenced_document
  ON integraciones.bsale_credit_note_returns(company_id, referenced_document_id);

CREATE TABLE integraciones.bsale_credit_note_return_details (
  company_id uuid NOT NULL,
  bsale_return_id bigint NOT NULL,
  bsale_return_detail_id bigint NOT NULL,
  bsale_document_detail_id bigint,
  bsale_variant_id bigint,
  quantity numeric(14,3),
  quantity_dev_stock numeric(14,3),
  raw_json jsonb,
  UNIQUE (company_id, bsale_return_id, bsale_return_detail_id)
);
CREATE INDEX idx_bsale_credit_note_return_details_return
  ON integraciones.bsale_credit_note_return_details(company_id, bsale_return_id);
CREATE INDEX idx_bsale_credit_note_return_details_document_detail
  ON integraciones.bsale_credit_note_return_details(company_id, bsale_document_detail_id);

-- Replicar permisos reales de producción: authenticated puede leer documentos/detalles/referencias,
-- pero NO bsale_credit_note_returns ni bsale_credit_note_return_details.
GRANT USAGE ON SCHEMA integraciones, logistica TO authenticated, service_role;
GRANT SELECT ON integraciones.bsale_documents, integraciones.bsale_document_references, integraciones.bsale_document_details TO authenticated;
REVOKE ALL ON integraciones.bsale_credit_note_returns FROM PUBLIC, anon, authenticated;
REVOKE ALL ON integraciones.bsale_credit_note_return_details FROM PUBLIC, anon, authenticated;

CREATE TABLE logistica.attempts (
  company_id uuid,
  bsale_invoice_id bigint,
  confirmed_at timestamptz,
  created_at timestamptz
);
GRANT SELECT ON logistica.attempts TO authenticated;

CREATE VIEW logistica.vw_sales_order_preparation_board WITH (security_invoker=true) AS
SELECT eligible.bsale_id
FROM (VALUES ('00000000-0000-0000-0000-000000000001'::uuid)) c(company_id)
LEFT JOIN LATERAL (
  SELECT d.bsale_id
  FROM logistica.attempts a
  JOIN integraciones.bsale_documents d
    ON d.company_id = a.company_id
   AND d.bsale_id = a.bsale_invoice_id
  WHERE a.company_id = c.company_id
  ORDER BY a.confirmed_at DESC NULLS LAST, a.created_at DESC
  LIMIT 1
) eligible ON true
WHERE eligible.bsale_id IS NOT NULL;
GRANT SELECT ON logistica.vw_sales_order_preparation_board TO authenticated;

CREATE FUNCTION logistica.get_route_invoice_draft_rows(p_company_id uuid, p_ids bigint[]) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE result bigint;
BEGIN
  SELECT count(*) INTO result
  FROM integraciones.bsale_documents d
  WHERE d.company_id = p_company_id
    AND d.bsale_id = ANY(p_ids)
    AND coalesce(d.raw_json->>'cancellationStatus', '0') = '0';
  RETURN result;
END $$;

CREATE FUNCTION logistica.get_route_invoice_selection_candidates(p_company_id uuid) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE result bigint;
BEGIN
  SELECT count(*) INTO result
  FROM integraciones.bsale_documents d
  WHERE d.company_id = p_company_id
    AND d.document_type_id = 5
    AND coalesce(d.raw_json->>'cancellationStatus', '0') = '0';
  RETURN result;
END $$;

-- Aplicar migración base y luego migración LOG-NC-02.
\ir ../supabase/migrations/20261114120000_logistica_full_credit_note_route_eligibility.sql
\ir ../supabase/migrations/20261216170000_logistica_nc_02_external_credit_note_return_cancellation.sql

-- Datos de prueba:
-- 1) Rama 1 (referencia documental): Factura 24758 (bsale_id 92551) + NC 4456 (bsale_id 93369)
-- 2) Caso real LOG-NC-02 (sin referencia documental, devolución física total):
--    NV 5875 -> Factura 25597 (bsale_id 95875) + NC 4519 (bsale_id 96519) + Devolución 5378
-- 3) Factura vigente de control: Factura 25598 (bsale_id 95876)
INSERT INTO integraciones.bsale_documents VALUES
  ('00000000-0000-0000-0000-000000000001', 92551, 24758, 5, 0, 5598.00, '{}'),
  ('00000000-0000-0000-0000-000000000001', 93369, 4456, 2, 0, 5598.00, '{}'),
  ('00000000-0000-0000-0000-000000000001', 95875, 25597, 5, 0, 11900.00, '{}'),
  ('00000000-0000-0000-0000-000000000001', 96519, 4519, 2, 0, 11900.00, '{}'),
  ('00000000-0000-0000-0000-000000000001', 95876, 25598, 5, 0, 11900.00, '{}');

INSERT INTO logistica.attempts VALUES
  ('00000000-0000-0000-0000-000000000001', 95875, now(), now());

INSERT INTO integraciones.bsale_document_references VALUES
  ('00000000-0000-0000-0000-000000000001', 93369, NULL, '24758', 33, NULL, '1');

INSERT INTO integraciones.bsale_document_details VALUES
  ('00000000-0000-0000-0000-000000000001', 1001, 92551, 1, 1.000, 2000.00, 2380.00),
  ('00000000-0000-0000-0000-000000000001', 1002, 92551, 2, 1.000, 2704.00, 3218.00),
  ('00000000-0000-0000-0000-000000000001', 2001, 93369, 1, 1.000, 2000.00, 2380.00),
  ('00000000-0000-0000-0000-000000000001', 2002, 93369, 2, 1.000, 2704.00, 3218.00),
  -- Factura 25597 (95875) y NC 4519 (96519): 2 líneas
  ('00000000-0000-0000-0000-000000000001', 3001, 95875, 10, 2.000, 5000.00, 5950.00),
  ('00000000-0000-0000-0000-000000000001', 3002, 95875, 20, 1.000, 5000.00, 5950.00),
  ('00000000-0000-0000-0000-000000000001', 4001, 96519, 10, 2.000, 5000.00, 5950.00),
  ('00000000-0000-0000-0000-000000000001', 4002, 96519, 20, 1.000, 5000.00, 5950.00),
  -- Factura control 25598 (95876)
  ('00000000-0000-0000-0000-000000000001', 5001, 95876, 10, 2.000, 5000.00, 5950.00),
  ('00000000-0000-0000-0000-000000000001', 5002, 95876, 20, 1.000, 5000.00, 5950.00);

INSERT INTO integraciones.bsale_credit_note_returns VALUES
  ('00000000-0000-0000-0000-000000000001', 96519, 5378, 95875, now(), 'ANULACION EXTERNA', 2, 11900.00, false, false, '{}');

INSERT INTO integraciones.bsale_credit_note_return_details VALUES
  ('00000000-0000-0000-0000-000000000001', 5378, 7001, 3001, 10, 2.000, 2.000, '{}'),
  ('00000000-0000-0000-0000-000000000001', 5378, 7002, 3002, NULL, 1.000, 1.000, '{}');

DO $$
DECLARE
  c uuid := '00000000-0000-0000-0000-000000000001';
BEGIN
  -- 1. Preservación Rama 1
  IF NOT logistica.invoice_fully_cancelled_by_credit_note(c, 92551) THEN
    RAISE EXCEPTION 'Rama 1 (referencia documental) dejó de detectarse';
  END IF;

  -- 2. Caso real LOG-NC-02 (devolución física total sin referencia documental)
  IF NOT logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Caso real NV 5875 / Factura 25597 / NC 4519 / Dev 5378 no detectado';
  END IF;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95876) THEN
    RAISE EXCEPTION 'Factura control 25598 marcada erróneamente como anulada';
  END IF;
  IF EXISTS (SELECT 1 FROM logistica.vw_sales_order_preparation_board) THEN
    RAISE EXCEPTION 'Preparación de Pedidos sigue mostrando factura 25597 anulada externamente';
  END IF;
  IF logistica.get_route_invoice_draft_rows(c, ARRAY[92551, 95875, 95876]::bigint[]) <> 1
     OR logistica.get_route_invoice_selection_candidates(c) <> 1 THEN
    RAISE EXCEPTION 'Guías de Rutas no excluyó correctamente las facturas anuladas';
  END IF;

  -- 3. Devoluciones parciales (no deben excluir)
  -- 3a. Cantidad devuelta menor a la facturada
  UPDATE integraciones.bsale_credit_note_return_details
  SET quantity = 1.000, quantity_dev_stock = 1.000
  WHERE bsale_return_id = 5378 AND bsale_return_detail_id = 7001;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Devolución parcial por quantity fue tratada como total';
  END IF;

  -- 3b. quantity igual pero quantity_dev_stock parcial
  UPDATE integraciones.bsale_credit_note_return_details
  SET quantity = 2.000, quantity_dev_stock = 1.000
  WHERE bsale_return_id = 5378 AND bsale_return_detail_id = 7001;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Devolución parcial por quantity_dev_stock fue tratada como total';
  END IF;

  -- 3c. quantity_dev_stock = 0 (sin reingreso físico)
  UPDATE integraciones.bsale_credit_note_return_details
  SET quantity = 2.000, quantity_dev_stock = 0.000
  WHERE bsale_return_id = 5378 AND bsale_return_detail_id = 7001;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Devolución sin reingreso físico a stock fue tratada como total';
  END IF;

  -- Restaurar detalle 7001
  UPDATE integraciones.bsale_credit_note_return_details
  SET quantity = 2.000, quantity_dev_stock = 2.000
  WHERE bsale_return_id = 5378 AND bsale_return_detail_id = 7001;

  -- 3d. Falta una línea de la factura en la devolución
  DELETE FROM integraciones.bsale_credit_note_return_details
  WHERE bsale_return_id = 5378 AND bsale_return_detail_id = 7002;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Devolución con línea faltante fue tratada como total';
  END IF;
  INSERT INTO integraciones.bsale_credit_note_return_details VALUES
    (c, 5378, 7002, 3002, NULL, 1.000, 1.000, '{}');

  -- 4. Casos ambiguos / contradictorios / inválidos
  -- 4a. price_adjustment = true
  UPDATE integraciones.bsale_credit_note_returns SET price_adjustment = true WHERE bsale_return_id = 5378;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'price_adjustment=true fue tratado como devolución física total';
  END IF;
  UPDATE integraciones.bsale_credit_note_returns SET price_adjustment = false WHERE bsale_return_id = 5378;

  -- 4b. edit_texts = true
  UPDATE integraciones.bsale_credit_note_returns SET edit_texts = true WHERE bsale_return_id = 5378;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'edit_texts=true fue tratado como devolución física total';
  END IF;
  UPDATE integraciones.bsale_credit_note_returns SET edit_texts = false WHERE bsale_return_id = 5378;

  -- 4c. Monto distinto en return
  UPDATE integraciones.bsale_credit_note_returns SET amount = 10000.00 WHERE bsale_return_id = 5378;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Devolución con monto distinto fue tratada como total';
  END IF;
  UPDATE integraciones.bsale_credit_note_returns SET amount = 11900.00 WHERE bsale_return_id = 5378;

  -- 4d. NC anulada (state = 1 y cancellationStatus = '1')
  UPDATE integraciones.bsale_documents SET state = 1 WHERE bsale_id = 96519;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'NC con state=1 fue aceptada';
  END IF;
  UPDATE integraciones.bsale_documents SET state = 0, raw_json = '{"cancellationStatus":"1"}'::jsonb WHERE bsale_id = 96519;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'NC con cancellationStatus=1 fue aceptada';
  END IF;
  UPDATE integraciones.bsale_documents SET raw_json = '{}'::jsonb WHERE bsale_id = 96519;

  -- 4e. Variante contradictoria en detalle de devolución
  UPDATE integraciones.bsale_credit_note_return_details SET bsale_variant_id = 999 WHERE bsale_return_detail_id = 7001;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Detalle con variante contradictoria fue aceptado';
  END IF;
  UPDATE integraciones.bsale_credit_note_return_details SET bsale_variant_id = 10 WHERE bsale_return_detail_id = 7001;

  -- 4f. Detalle de devolución apunta a línea de otra factura
  UPDATE integraciones.bsale_credit_note_return_details SET bsale_document_detail_id = 5001 WHERE bsale_return_detail_id = 7001;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Detalle apuntando a otra factura fue aceptado';
  END IF;
  UPDATE integraciones.bsale_credit_note_return_details SET bsale_document_detail_id = 3001 WHERE bsale_return_detail_id = 7001;

  -- 4g. Múltiples devoluciones para la misma NC
  INSERT INTO integraciones.bsale_credit_note_returns VALUES
    (c, 96519, 5379, 95876, now(), 'OTRA', 2, 11900.00, false, false, '{}');
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'NC con múltiples devoluciones fue aceptada';
  END IF;
  DELETE FROM integraciones.bsale_credit_note_returns WHERE bsale_return_id = 5379;

  -- 4h. Múltiples devoluciones referenciando a la misma factura
  INSERT INTO integraciones.bsale_documents VALUES (c, 96520, 4520, 2, 0, 11900.00, '{}');
  INSERT INTO integraciones.bsale_credit_note_returns VALUES
    (c, 96520, 5380, 95875, now(), 'CONFLICTO', 2, 11900.00, false, false, '{}');
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Factura con múltiples devoluciones fue aceptada';
  END IF;
  DELETE FROM integraciones.bsale_credit_note_returns WHERE bsale_return_id = 5380;
  DELETE FROM integraciones.bsale_documents WHERE bsale_id = 96520;

  -- 4i. Referencia documental activa contradictoria sobre la factura
  INSERT INTO integraciones.bsale_documents VALUES (c, 96521, 4521, 2, 0, 500.00, '{}');
  INSERT INTO integraciones.bsale_document_references VALUES (c, 96521, 95875, '25597', 33, NULL, '3');
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Factura con referencia documental activa contradictoria fue aceptada en Rama 2';
  END IF;
  DELETE FROM integraciones.bsale_document_references WHERE bsale_document_id = 96521;
  DELETE FROM integraciones.bsale_documents WHERE bsale_id = 96521;

  -- 4j. Folio duplicado en factura
  INSERT INTO integraciones.bsale_documents VALUES (c, 99998, 25597, 5, 0, 11900.00, '{}');
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'Factura con folio duplicado fue aceptada';
  END IF;
  DELETE FROM integraciones.bsale_documents WHERE bsale_id = 99998;

  -- 4k. Detalle de NC distinto al de la factura
  UPDATE integraciones.bsale_document_details SET quantity = 1.000 WHERE bsale_id = 4001;
  IF logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'NC con detalle distinto al de la factura fue aceptada';
  END IF;
  UPDATE integraciones.bsale_document_details SET quantity = 2.000 WHERE bsale_id = 4001;
END $$;

-- 5. Validar permisos con rol authenticated (sin acceso directo a tablas de returns).
BEGIN;
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  c uuid := '00000000-0000-0000-0000-000000000001';
BEGIN
  IF NOT logistica.invoice_fully_cancelled_by_credit_note(c, 95875) THEN
    RAISE EXCEPTION 'authenticated no pudo validar anulación externa';
  END IF;
  IF EXISTS (SELECT 1 FROM logistica.vw_sales_order_preparation_board) THEN
    RAISE EXCEPTION 'authenticated vio factura anulada en tablero';
  END IF;
END $$;
ROLLBACK;

-- 6. Validar rendimiento con 5,000 facturas adicionales.
INSERT INTO integraciones.bsale_documents (company_id, bsale_id, number, document_type_id, state, total_amount, raw_json)
SELECT
  '00000000-0000-0000-0000-000000000001'::uuid,
  200000 + g,
  30000 + g,
  5,
  0,
  10000.00,
  '{}'::jsonb
FROM generate_series(1, 5000) AS g;

ANALYZE integraciones.bsale_documents;
ANALYZE integraciones.bsale_document_references;
ANALYZE integraciones.bsale_document_details;
ANALYZE integraciones.bsale_credit_note_returns;
ANALYZE integraciones.bsale_credit_note_return_details;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*)
FROM integraciones.bsale_documents d
WHERE d.company_id = '00000000-0000-0000-0000-000000000001'::uuid
  AND d.document_type_id = 5
  AND NOT logistica.invoice_fully_cancelled_by_credit_note(d.company_id, d.bsale_id);
