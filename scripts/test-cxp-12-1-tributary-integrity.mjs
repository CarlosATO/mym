import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createSupabaseCxpTributaryReferencePersistence } from '../src/lib/integraciones/cxp-tributary-reference-persistence.ts'
import { extractTributaryReferencesFromXml } from '../src/lib/integraciones/cxp-tributary-reference-extractor.ts'

const evidenceSql = await readFile(new URL('../supabase/migrations/20261209160000_cxp_tributary_xml_reference_evidence.sql', import.meta.url), 'utf8')
const applicationSql = await readFile(new URL('../supabase/migrations/20261209170000_cxp_tributary_financial_application.sql', import.meta.url), 'utf8')
const identity = { bsaleDocumentId: 1, emitterRut: '76123456-7', receiverRut: '96654321-0', documentType: 61, folio: 7, issueDate: '2026-12-01', totalAmount: 119000 }
const xml = total => new TextEncoder().encode(`<DTE><Documento><Encabezado><IdDoc><TipoDTE>61</TipoDTE><Folio>7</Folio><FchEmis>2026-12-01</FchEmis></IdDoc><Emisor><RUTEmisor>76123456-7</RUTEmisor></Emisor><Receptor><RUTRecep>96654321-0</RUTRecep></Receptor><Totales><MntTotal>${total}</MntTotal></Totales></Encabezado></Documento></DTE>`)

test('MntTotal se extrae y la discrepancia queda explícita', () => {
  const valid = extractTributaryReferencesFromXml(xml(119000), identity)
  assert.equal(valid.status, 'no_references')
  assert.equal(valid.validatedTotalAmount, 119000)
  const mismatch = extractTributaryReferencesFromXml(xml(119001), identity)
  assert.equal(mismatch.status, 'amount_mismatch')
  assert.equal(mismatch.validation.totalAmount, false)
  assert.equal(mismatch.validatedTotalAmount, 119001)
})

test('adaptador usa RPC pública restringida y transmite el monto exacto; rechaza fallas', async () => {
  let call
  const admin = { schema: schema => ({ rpc: async (name, params) => { call = { schema, name, params }; return { data: { status: 'INSERTED', processing_id: 'id' }, error: null } } }) }
  const persistence = createSupabaseCxpTributaryReferencePersistence(admin)
  const evidence = { companyId: 'c', bsaleDocumentId: 1, emitterRut: 'r', receiverRut: 'r', sourceDocumentType: 61, sourceDocumentFolio: 7, validatedTotalAmount: 119000, xmlSha256: 'a', sourceUrlSha256: 'b', processingStatus: 'VALIDATED', validationStatus: 'ok', processingError: null, references: [], validatedAt: '2026-12-01' }
  assert.deepEqual(await persistence.persistEvidence(evidence), { status: 'INSERTED', processingId: 'id' })
  assert.equal(call.schema, 'public')
  assert.equal(call.name, 'cxp_persist_tributary_xml_evidence')
  assert.equal(call.params.p_validated_total_amount_clp, 119000)
  const failed = createSupabaseCxpTributaryReferencePersistence({ schema: () => ({ rpc: async () => ({ data: { status: 'FAILED' }, error: null }) }) })
  await assert.rejects(() => failed.persistEvidence(evidence))
  const duplicateFailed = createSupabaseCxpTributaryReferencePersistence({ schema: () => ({ rpc: async () => ({ data: { status: 'DUPLICATE', processing_id: 'id', processing_status: 'FAILED' }, error: null }) }) })
  await assert.rejects(() => duplicateFailed.persistEvidence(evidence))
  const duplicateContradiction = createSupabaseCxpTributaryReferencePersistence({ schema: () => ({ rpc: async () => ({ data: { status: 'DUPLICATE', processing_id: 'id', processing_status: 'VALIDATED', discrepancy_status: 'CONTRADICTORY' }, error: null }) }) })
  assert.equal((await duplicateContradiction.persistEvidence(evidence)).status, 'CONTRADICTORY')
})

test('SQL restringe RPC y vincula monto, idempotencia y aplicación a la evidencia', () => {
  assert.match(evidenceSql, /CREATE OR REPLACE FUNCTION public\.cxp_persist_tributary_xml_evidence/)
  assert.match(evidenceSql, /FROM PUBLIC, anon, authenticated;/)
  assert.match(evidenceSql, /TO service_role;/)
  assert.match(evidenceSql, /SET search_path = pg_catalog/)
  assert.match(evidenceSql, /validated_total_amount_clp numeric\(18,2\) NOT NULL/)
  assert.match(evidenceSql, /v_doc\.total_amount IS DISTINCT FROM p_validated_total_amount_clp/)
  assert.match(evidenceSql, /p_validation_status = 'amount_mismatch'/)
  assert.match(evidenceSql, /old_p\.validated_total_amount_clp IS DISTINCT FROM p_validated_total_amount_clp/)
  assert.match(evidenceSql, /El mismo XML no puede tener otro importe validado/)
  assert.match(applicationSql, /v_source\.total_amount IS DISTINCT FROM v_processing\.validated_total_amount_clp/)
  assert.match(applicationSql, /v_amount := v_processing\.validated_total_amount_clp/)
  assert.match(applicationSql, /CONTRADICTORY_XML_AMOUNT/)
  assert.match(applicationSql, /AFTER UPDATE ON integraciones\.bsale_third_party_documents/)
  assert.match(applicationSql, /POST_APPLICATION_BSALE_CHANGE/)
  assert.match(applicationSql, /POST_APPLICATION_XML_CHANGE/)
})
