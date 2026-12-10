import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchTributaryXml } from '../src/lib/integraciones/cxp-tributary-xml-fetcher.ts'
import { processCxpTributaryDocument } from '../src/lib/integraciones/cxp-tributary-reference-sync.ts'

const xml = ({ type = 61, folio = 700, refs = '' } = {}) => `<SetDTE xmlns="http://www.sii.cl/SiiDte"><DTE><Documento><Encabezado><IdDoc><TipoDTE>${type}</TipoDTE><Folio>${folio}</Folio><FchEmis>2026-12-01</FchEmis></IdDoc><Emisor><RUTEmisor>76123456-7</RUTEmisor></Emisor><Receptor><RUTRecep>96654321-0</RUTRecep></Receptor><Totales><MntTotal>119000</MntTotal></Totales></Encabezado>${refs}</Documento></DTE></SetDTE>`
const ref = (folio = 100) => `<Referencia><NroLinRef>1</NroLinRef><TpoDocRef>33</TpoDocRef><FolioRef>${folio}</FolioRef><FchRef>2026-11-01</FchRef><CodRef>1</CodRef><RazonRef>Factura base</RazonRef></Referencia>`
const response = (body, init = {}) => new Response(body, { status: 200, headers: { 'content-type': 'application/xml' }, ...init })
const document = (overrides = {}) => ({ companyId: 'd1000000-0000-0000-0000-000000000001', bsaleDocumentId: 7001, codeSii: 61, folio: 700, emitterRut: '76.123.456-7', receiverRut: '96.654.321-0', issueDate: '2026-12-01', totalAmount: 119000, urlXml: 'https://api.bsale.cl/xml/7001', ...overrides })

test('descarga NC y ND sin enviar credenciales de Bsale', async () => {
  let seenHeaders
  const fetchImpl = async (_url, init) => { seenHeaders = init.headers; return response(xml()) }
  assert.equal((await fetchTributaryXml({ url: 'https://api.bsale.cl/xml/nc', fetchImpl })).status, 'DOWNLOADED')
  assert.equal((await fetchTribary({ url: 'https://api.bsale.cl/xml/nd', fetchImpl })).status, 'DOWNLOADED')
  assert.equal(Object.keys(seenHeaders).some(key => key.toLowerCase() === 'access_token'), false)
})

async function fetchTribary(options) { return fetchTributaryXml(options) }

test('URL ausente y URL inválida', async () => {
  assert.equal((await fetchTributaryXml({})).status, 'URL_MISSING')
  assert.equal((await fetchTributaryXml({ url: 'http://api.bsale.cl/xml' })).status, 'INVALID_URL')
})

test('URL expirada permite una recuperación controlada', async () => {
  let calls = 0
  const result = await processCxpTribary(document({ urlXml: 'https://api.bsale.cl/xml/old' }), {
    enabled: true,
    fetchImpl: async () => { calls += 1; return calls === 1 ? response('', { status: 403 }) : response(xml({ refs: ref() })) },
    recoverUrl: async () => 'https://api.bsale.cl/xml/new',
    persistence: memoryPersistence(),
  })
  assert.equal(result.status, 'PERSISTED')
  assert.equal(calls, 2)
})

async function processCxpTribary(doc, options) { return processCxpTributaryDocument(doc, options) }

test('timeout y error HTTP se distinguen', async () => {
  const timeout = await fetchTributaryXml({ url: 'https://api.bsale.cl/xml', timeoutMs: 1, fetchImpl: async (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) })
  assert.equal(timeout.status, 'TIMEOUT')
  assert.equal((await fetchTributaryXml({ url: 'https://api.bsale.cl/xml', fetchImpl: async () => response('', { status: 500 }) })).status, 'HTTP_ERROR')
})

test('redirección no autorizada y destino privado son rechazados', async () => {
  assert.equal((await fetchTributaryXml({ url: 'https://api.bsale.cl/xml', fetchImpl: async () => response('', { status: 302, headers: { location: 'https://evil.example/xml' } }) })).status, 'UNAUTHORIZED_ORIGIN')
  assert.equal((await fetchTributaryXml({ url: 'https://127.0.0.1/xml' })).status, 'UNAUTHORIZED_ORIGIN')
})

test('tamaño excesivo', async () => {
  assert.equal((await fetchTributaryXml({ url: 'https://api.bsale.cl/xml', maxBytes: 3, fetchImpl: async () => response('1234') })).status, 'SIZE_EXCEEDED')
})

test('XML inválido, identidad incorrecta y múltiples DTE', async () => {
  const invalid = await processCxpTribary(document(), { enabled: true, fetchImpl: async () => response('<broken>'), persistence: memoryPersistence() })
  assert.equal(invalid.status, 'INVALID_XML')
  const wrong = await processCxpTribary(document({ folio: 999 }), { enabled: true, fetchImpl: async () => response(xml()), persistence: memoryPersistence() })
  assert.equal(wrong.status, 'IDENTITY_INCORRECT')
  const secondDte = xml({ folio: 701 }).match(/<DTE>[\s\S]*<\/DTE>/)[0]
  const manyXml = xml().replace('</DTE></SetDTE>', `</DTE>${secondDte}</SetDTE>`)
  const many = await processCxpTribary(document(), { enabled: true, fetchImpl: async () => response(manyXml), persistence: memoryPersistence() })
  assert.equal(many.status, 'PERSISTED')
})

test('persistencia idempotente y referencias múltiples', async () => {
  const persistence = memoryPersistence()
  const input = document({ urlXml: 'https://api.bsale.cl/xml/idempotent' })
  const first = await processCxpTribary(input, { enabled: true, fetchImpl: async () => response(xml({ refs: ref(100) + ref(200) })), persistence })
  const second = await processCxpTribary(input, { enabled: true, fetchImpl: async () => response(xml({ refs: ref(100) + ref(200) })), persistence })
  assert.deepEqual(first, { status: 'PERSISTED', references: 2, discrepancy: false })
  assert.equal(second.status, 'ALREADY_PROCESSED')
  assert.equal(persistence.persistCalls, 2)
})

test('vuelve a leer XML aunque la URL sea igual y transmite el MntTotal validado', async () => {
  const amounts = []
  const persistence = { persistEvidence: async evidence => { amounts.push(evidence.validatedTotalAmount); return { status: 'INSERTED', processingId: String(amounts.length) } } }
  const fetchImpl = async () => response(xml({ refs: ref() }).replace('119000', amounts.length ? '119001' : '119000'))
  assert.equal((await processCxpTribary(document(), { enabled: true, fetchImpl, persistence })).status, 'PERSISTED')
  assert.equal((await processCxpTribary(document({ totalAmount: 119001 }), { enabled: true, fetchImpl, persistence })).status, 'PERSISTED')
  assert.deepEqual(amounts, [119000, 119001])
})

test('monto XML distinto se persiste como evidencia contradictoria sin referencias aplicables', async () => {
  let received
  const persistence = { persistEvidence: async evidence => { received = evidence; return { status: 'CONTRADICTORY', processingId: 'id' } } }
  const result = await processCxpTribary(document(), { enabled: true, fetchImpl: async () => response(xml({ refs: ref() }).replace('119000', '119001')), persistence })
  assert.deepEqual(result, { status: 'PERSISTED', references: 0, discrepancy: true })
  assert.equal(received.validationStatus, 'amount_mismatch')
  assert.equal(received.validatedTotalAmount, 119001)
  assert.deepEqual(received.references, [])
})

test('evidencia contradictoria queda marcada y no se sobrescribe silenciosamente', async () => {
  const persistence = memoryPersistence({ contradiction: true })
  const result = await processCxpTribary(document({ urlXml: 'https://api.bsale.cl/xml/changed' }), { enabled: true, fetchImpl: async () => response(xml({ refs: ref(999) })), persistence })
  assert.deepEqual(result, { status: 'PERSISTED', references: 1, discrepancy: true })
})

test('contradicción sin referencias también queda registrada', async () => {
  const persistence = memoryPersistence({ contradiction: true })
  const result = await processCxpTribary(document({ urlXml: 'https://api.bsale.cl/xml/changed-empty' }), { enabled: true, fetchImpl: async () => response(xml()), persistence })
  assert.deepEqual(result, { status: 'PERSISTED', references: 0, discrepancy: true })
})

test('integración desactivada por defecto y no produce efectos financieros', async () => {
  let downloaded = false
  const result = await processCxpTribary(document(), { fetchImpl: async () => { downloaded = true; return response(xml()) }, persistence: memoryPersistence() })
  assert.equal(result.status, 'DISABLED')
  assert.equal(downloaded, false)
  assert.equal('adjustmentAmount' in result, false)
  assert.equal('payment' in result, false)
})

function memoryPersistence({ contradiction = false } = {}) {
  const processed = new Map()
  return {
    persistCalls: 0,
    async findSuccessfulByUrlDigest({ sourceUrlSha256 }) { return processed.get(sourceUrlSha256) ?? null },
    async persistEvidence(evidence) {
      this.persistCalls += 1
      const prior = processed.get(evidence.xmlSha256)
      if (prior) return { status: 'DUPLICATE', processingId: prior.processingId }
      const processingId = `processing-${this.persistCalls}`
      processed.set(evidence.xmlSha256, { processingId, processingStatus: evidence.processingStatus })
      return { status: contradiction ? 'CONTRADICTORY' : 'INSERTED', processingId }
    },
  }
}
