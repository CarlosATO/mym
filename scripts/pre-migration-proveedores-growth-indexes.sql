-- Ejecutar FUERA de transacción (p. ej. psql) antes de habilitar PROVEEDORES_GROWTH_SQL=1.
-- Evita bloqueos de escritura (SHARE lock) sobre tablas compartidas con la sincronización Bsale.
SET lock_timeout = '3s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bsale_detail_variant_id
  ON integraciones.bsale_document_details(company_id, variant_id)
  WHERE variant_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bsale_docs_company_client_active
  ON integraciones.bsale_documents(company_id, client_id, emission_date)
  WHERE state = 0 AND document_type_id IN (1, 2, 5);
