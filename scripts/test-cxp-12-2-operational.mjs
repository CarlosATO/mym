import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runCxpTributaryOperationalJob } from '../src/lib/integraciones/cxp-tributary-operational-job.ts'
import { processCxpTributaryDocument } from '../src/lib/integraciones/cxp-tributary-reference-sync.ts'
import { createSupabaseCxpTributaryReferencePersistence } from '../src/lib/integraciones/cxp-tributary-reference-persistence.ts'

const companyId = 'd1000000-0000-0000-0000-000000000001'
const work = id => ({ leaseId: `lease-${id}`, companyId, bsaleDocumentId: id, codeSii: '61', folio: id, emitterRut: '76123456-7', receiverRut: '96654321-0', issueDate: '2026-12-02', totalAmount: 119000, urlXml: 'https://api.bsale.cl/xml' })
const xml = id => `<DTE><Documento><Encabezado><IdDoc><TipoDTE>61</TipoDTE><Folio>${id}</Folio><FchEmis>2026-12-02</FchEmis></IdDoc><Emisor><RUTEmisor>76123456-7</RUTEmisor></Emisor><Receptor><RUTRecep>96654321-0</RUTRecep></Receptor><Totales><MntTotal>119000</MntTotal></Totales></Encabezado><Referencia><TpoDocRef>33</TpoDocRef><FolioRef>10</FolioRef><CodRef>1</CodRef></Referencia></Documento></DTE>`

test('apagado no consulta RPC ni descarga XML', async () => {
  const no = async () => { throw new Error('no debe invocarse') }
  const result = await runCxpTributaryOperationalJob(companyId, false, { claim: no, process: no, finish: no, retryPending: no })
  assert.equal(result.claimed, 0)
  assert.equal(result.failed, 0)
})

test('recorrido acotado: XML → RPC segura; aislamiento y reintento sin nueva descarga', async () => {
  const calls = [], finished = [], seen = new Set()
  const persistence = createSupabaseCxpTributaryReferencePersistence({ schema: schema => ({ rpc: async (name, params) => {
    calls.push({ schema, name, params })
    const duplicate = seen.has(params.p_xml_sha256)
    seen.add(params.p_xml_sha256)
    return { data: { status: duplicate ? 'DUPLICATE' : 'INSERTED', processing_id: 'p1', processing_status: 'VALIDATED', discrepancy_status: 'NONE' }, error: null }
  } }) })
  let ready = false, downloads = 0
  const dependencies = {
    claim: async (_company, limit) => { assert.equal(limit, 5); return [work(1), work(2)] },
    process: async document => {
      if (document.bsaleDocumentId === 2) throw new Error('XML fallido')
      return processCxpTributaryDocument(document, { enabled: true, persistence, fetchImpl: async () => { downloads++; return new Response(xml(1)) } })
    },
    finish: async (item, success, status) => { finished.push({ id: item.bsaleDocumentId, success, status }) },
    retryPending: async (_company, limit) => { assert.equal(limit, 10); return { attempted: ready ? 1 : 0, failed: 0 } },
  }
  const first = await runCxpTributaryOperationalJob(companyId, true, dependencies)
  assert.equal(first.processed, 1)
  assert.equal(first.failed, 1)
  assert.deepEqual(finished.map(x => x.success), [true, false])
  assert.equal(calls[0].schema, 'public')
  assert.equal(calls[0].name, 'cxp_persist_tributary_xml_evidence')
  assert.equal(calls[0].params.p_validated_total_amount_clp, 119000)
  ready = true
  const retryOnly = { ...dependencies, claim: async () => [] }
  const second = await runCxpTributaryOperationalJob(companyId, true, retryOnly)
  assert.equal(second.pendingRetried, 1)
  assert.equal(downloads, 1)
  const duplicate = await runCxpTributaryOperationalJob(companyId, true, { ...dependencies, claim: async () => [work(1)] })
  assert.equal(duplicate.processed, 1)
  assert.equal(finished.at(-1).status, 'ALREADY_PROCESSED')
  assert.equal(seen.size, 1)
})

test('limita la ejecución incluso si un adaptador devuelve más documentos', async () => {
  let processed = 0
  const result = await runCxpTributaryOperationalJob(companyId, true, {
    claim: async () => Array.from({ length: 8 }, (_, i) => work(i + 1)),
    process: async () => { processed++; return { status: 'PERSISTED', references: 1, discrepancy: false } },
    finish: async () => {}, retryPending: async () => ({ attempted: 0, failed: 0 }),
  })
  assert.equal(processed, 5)
  assert.equal(result.claimed, 5)
})

test('fallas de cola y reintento no escapan al trabajo Bsale', async () => {
  const fail = async () => { throw new Error('backend') }
  const result = await runCxpTributaryOperationalJob(companyId, true, { claim: fail, process: fail, finish: fail, retryPending: fail })
  assert.equal(result.failed, 1)
  assert.equal(result.pendingRetryFailed, 1)
})

test('contrato SQL exige activación, frontera, límites, exclusión mutua y factura reconocida', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261209200000_cxp_tributary_operational_queue.sql', import.meta.url), 'utf8')
  const service = await readFile(new URL('../src/modules/cuentas-por-pagar/cxp-bsale-sync-service.ts', import.meta.url), 'utf8')
  assert.match(service, /CXP_TRIBUTARY_AUTOMATION_ENABLED === 'true'/)
  assert.match(service, /runCxpTributaryOperationalJob\(request\.companyId/)
  assert.match(sql, /s\.enabled AND s\.activation_cutoff_date IS NOT NULL/)
  assert.match(sql, /d\.emission_date > v_cutoff/)
  assert.match(sql, /d\.code_sii IN \('56', '61'\)/)
  assert.match(sql, /FOR UPDATE OF d SKIP LOCKED/)
  assert.match(sql, /lease_id = p_lease_id/)
  assert.match(sql, /attempt_count < 5/)
  assert.match(sql, /i\.validation_status = 'VALIDATED'/)
  assert.match(sql, /apply_tributary_financial_adjustment\(v_row.source_processing_id\)/)
  assert.match(sql, /FROM PUBLIC, anon, authenticated/)
  assert.doesNotMatch(sql, /pg_cron|cron\.schedule/i)
})
