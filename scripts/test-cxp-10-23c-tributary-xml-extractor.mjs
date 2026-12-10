import assert from 'node:assert/strict'
import test from 'node:test'
import { extractTributaryReferencesFromXml, TRIBUTARY_XML_LIMITS } from '../src/lib/integraciones/cxp-tributary-reference-extractor.ts'

const expected = {
  bsaleDocumentId: 9001,
  emitterRut: '76.123.456-7',
  receiverRut: '96.654.321-0',
  documentType: 61,
  folio: 700,
  issueDate: '2026-12-01',
  totalAmount: 119000,
}

function document({ type = 61, folio = 700, date = '2026-12-01', total = 119000, emitter = '76123456-7', receiver = '96654321-0', references = '', namespace = '' } = {}) {
  const p = namespace ? `${namespace}:` : ''
  return `<${p}DTE xmlns${namespace ? `:${namespace}` : ''}="http://www.sii.cl/SiiDte"><${p}Documento><${p}Encabezado><${p}IdDoc><${p}TipoDTE>${type}</${p}TipoDTE><${p}Folio>${folio}</${p}Folio><${p}FchEmis>${date}</${p}FchEmis></${p}IdDoc><${p}Emisor><${p}RUTEmisor>${emitter}</${p}RUTEmisor></${p}Emisor><${p}Receptor><${p}RUTRecep>${receiver}</${p}RUTRecep></${p}Receptor><${p}Totales><${p}MntTotal>${total}</${p}MntTotal></${p}Totales></${p}Encabezado>${references}</${p}Documento></${p}DTE>`
}

function setDte(dtes) {
  return `<SetDTE xmlns="http://www.sii.cl/SiiDte">${dtes.join('')}</SetDTE>`
}

function reference({ line = 1, type = '33', folio = 100, date = '2026-11-01', code = '1', reason = 'Factura base' } = {}) {
  return `<Referencia><NroLinRef>${line}</NroLinRef><TpoDocRef>${type}</TpoDocRef><FolioRef>${folio}</FolioRef><FchRef>${date}</FchRef><CodRef>${code}</CodRef><RazonRef>${reason}</RazonRef></Referencia>`
}

function run(xml, identity = expected) {
  return extractTributaryReferencesFromXml(new TextEncoder().encode(xml), identity)
}

test('NC con referencia única a factura', () => {
  const result = run(setDte([document({ references: reference() })]))
  assert.equal(result.status, 'ok')
  assert.deepEqual(result.references[0], { lineNumber: 1, documentType: '33', folio: 100, issueDate: '2026-11-01', code: '1', reason: 'Factura base' })
})

test('ND con referencia única a factura', () => {
  const ndIdentity = { ...expected, documentType: 56 }
  const result = run(setDte([document({ type: 56, references: reference({ folio: 101 }) })]), ndIdentity)
  assert.equal(result.status, 'ok')
  assert.equal(result.references[0].folio, 101)
})

test('ND que referencia otra NC', () => {
  const result = run(setDte([document({ references: reference({ type: '61', folio: 555, code: '2' }) })]))
  assert.equal(result.references[0].documentType, '61')
  assert.equal(result.references[0].folio, 555)
})

test('múltiples referencias y RazonRef no altera FolioRef', () => {
  const result = run(setDte([document({ references: reference({ folio: 100, reason: 'menciona folio 999' }) + reference({ line: 2, folio: 200 }) })]))
  assert.equal(result.references.length, 2)
  assert.equal(result.references[0].folio, 100)
  assert.equal(result.references[0].reason, 'menciona folio 999')
})

test('selecciona el DTE objetivo cuando no es el primero', () => {
  const other = document({ folio: 701 })
  const result = run(setDte([other, document({ references: reference() })]))
  assert.equal(result.status, 'ok')
  assert.equal(result.selectedDocumentCount, 1)
})

test('encuentra DTE dentro de un envoltorio EnvioDTE', () => {
  const result = run(`<EnvioDTE>${setDte([document({ references: reference() })])}</EnvioDTE>`)
  assert.equal(result.status, 'ok')
})

test('acepta un DTE individual con estructura Documento/Encabezado', () => {
  const result = run(document({ references: reference() }))
  assert.equal(result.status, 'ok')
})

test('namespace e ISO-8859-1 con caracteres especiales', () => {
  const xml = `<?xml version="1.0" encoding="ISO-8859-1"?>${setDte([document({ namespace: 'sii', references: reference({ reason: 'Corrección ñáé' }) })])}`
  const result = extractTributaryReferencesFromXml(Buffer.from(xml, 'latin1'), expected)
  assert.equal(result.status, 'ok')
  assert.equal(result.references[0].reason, 'Corrección ñáé')
})

test('rechaza RUT, folio, tipo, fecha y monto incorrectos', () => {
  for (const change of [{ emitter: '76123456-8' }, { receiver: '96654321-1' }, { type: 56 }, { folio: 701 }, { date: '2026-12-02' }]) {
    const result = run(setDte([document(change)]))
    assert.equal(result.status, 'identity_incorrect')
  }
  assert.equal(run(setDte([document({ total: 119001 })])).status, 'amount_mismatch')
})

test('ausencia de referencias', () => assert.equal(run(setDte([document()])).status, 'no_references'))
test('XML malformado', () => assert.equal(run('<SetDTE><DTE>').status, 'invalid_xml'))
test('DTD y entidad externa', () => assert.equal(run('<!DOCTYPE foo SYSTEM "https://example.invalid/x"><foo/>').status, 'unsupported_format'))
test('identidad documental duplicada', () => assert.equal(run(setDte([document(), document()])).status, 'document_ambiguous'))
test('excede el límite de tamaño', () => {
  const oversized = `<x>${'a'.repeat(TRIBUTARY_XML_LIMITS.maxBytes)}</x>`
  assert.equal(run(oversized).status, 'unsupported_format')
})
test('rechaza formato de codificación no soportado', () => assert.equal(run('<?xml version="1.0" encoding="UTF-16"?><x/>').status, 'unsupported_format'))
test('no declara verificación criptográfica SII', () => assert.equal(run(setDte([document()])).isCryptographicSignatureVerified, false))
