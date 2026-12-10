import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const migration = await readFile(new URL('../supabase/migrations/20261209160000_cxp_tributary_xml_reference_evidence.sql', import.meta.url), 'utf8')

test('valida la identidad contra el espejo Bsale antes de persistir', () => {
  assert.match(migration, /FROM integraciones\.bsale_third_party_documents d/)
  assert.match(migration, /d\.company_id = p_company_id/)
  assert.match(migration, /d\.bsale_document_id = p_bsale_document_id/)
  assert.match(migration, /v_doc\.issuer_rut_normalized IS DISTINCT FROM/)
  assert.match(migration, /v_doc\.code_sii IS DISTINCT FROM p_source_document_type::text/)
  assert.match(migration, /v_doc\.document_folio IS DISTINCT FROM p_source_document_folio::text/)
})

test('usa JSON canónico para fingerprints y conserva los nulos', () => {
  assert.equal(migration.includes('concat_ws'), false)
  assert.match(migration, /md5\(jsonb_build_object\(/)
  assert.match(migration, /'lineNumber', current_r->'lineNumber'/)
  assert.match(migration, /'reason', v_reference->'reason'/)
})

test('separa fallas de procesamiento y no inserta referencias de fallas', () => {
  assert.match(migration, /'status', 'FAILED'/)
  assert.match(migration, /v_candidate_valid boolean := coalesce\(p_processing_status IN \('VALIDATED', 'NO_REFERENCES'\), false\)/)
  assert.match(migration, /IF v_candidate_valid THEN[\s\S]*INSERT INTO cuentas_por_pagar\.tributary_xml_references/)
  assert.match(migration, /WHEN NOT v_candidate_valid THEN 'FAILED'/)
})

test('las solicitudes duplicadas devuelven el estado persistido', () => {
  assert.match(migration, /'processing_status', v_processing_status/)
  assert.match(migration, /'discrepancy_status', v_existing_discrepancy_status/)
  assert.match(migration, /v_contradictory := v_candidate_valid AND \([\s\S]*?OR EXISTS/)
})
