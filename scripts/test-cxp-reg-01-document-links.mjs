import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  deduplicateInvoiceCandidates,
  filterLinkableGuideCandidatesLocal,
  filterLinkableInvoiceCandidatesLocal,
  normalizeDteCode,
  normalizeReceiptDocumentFolio,
  redactGuideCandidateAmounts,
  redactInvoiceCandidateAmounts,
  validatePostReceiptLinkInputs,
  validateUnlinkReason,
} from '../src/lib/logistica/receipt-document-links.ts'

const root = new URL('..', import.meta.url)
const migrationSql = await readFile(
  new URL('supabase/migrations/20261214130000_logistica_receipt_document_links.sql', root),
  'utf8',
)
const actionsSource = await readFile(new URL('src/app/actions/logistica/recepciones.ts', root), 'utf8')
const worksheetSource = await readFile(new URL('src/modules/logistica/recepciones/receipt-worksheet.tsx', root), 'utf8')
const consultationSource = await readFile(new URL('src/modules/logistica/recepciones/receipt-consultation-view.tsx', root), 'utf8')
const pickerSource = await readFile(new URL('src/modules/logistica/recepciones/receipt-document-link-picker.tsx', root), 'utf8')
const cacheSource = await readFile(new URL('src/modules/logistica/recepciones/receipt-cache.ts', root), 'utf8')

const COMPANY_A = 'd1000000-0000-0000-0000-000000000001'
const COMPANY_B = 'd2000000-0000-0000-0000-000000000002'
const SUPPLIER_1 = '11111111-1111-4111-8111-111111111111'
const SUPPLIER_2 = '22222222-2222-4222-8222-222222222222'
const PO_1 = '33333333-3333-4333-8333-333333333331'
const PO_2 = '33333333-3333-4333-8333-333333333332'
const USER_1 = '44444444-4444-4444-8444-444444444441'

function createLinkEngine() {
  const receipts = new Map([
    ['rec-000053', { id: 'rec-000053', company_id: COMPANY_A, supplier_id: SUPPLIER_1, po_id: PO_1, status: 'COMPLETED', document_type: 'FA', document_number: '001605', receipt_total_gross: 8925000 }],
    ['rec-000069', { id: 'rec-000069', company_id: COMPANY_A, supplier_id: SUPPLIER_1, po_id: PO_1, status: 'COMPLETED', document_type: 'GD', document_number: '147', receipt_total_gross: 1190000 }],
    ['rec-000102', { id: 'rec-000102', company_id: COMPANY_A, supplier_id: SUPPLIER_1, po_id: PO_1, status: 'COMPLETED', document_type: 'FA', document_number: '1605', receipt_total_gross: 1487500 }],
    ['rec-gd-200', { id: 'rec-gd-200', company_id: COMPANY_A, supplier_id: SUPPLIER_1, po_id: PO_2, status: 'COMPLETED', document_type: 'GD', document_number: '200', receipt_total_gross: 500000 }],
    ['rec-gd-no-folio', { id: 'rec-gd-no-folio', company_id: COMPANY_A, supplier_id: SUPPLIER_1, po_id: PO_1, status: 'COMPLETED', document_type: 'GD', document_number: null, receipt_total_gross: 250000 }],
    ['rec-gd-other-sup', { id: 'rec-gd-other-sup', company_id: COMPANY_A, supplier_id: SUPPLIER_2, po_id: PO_2, status: 'COMPLETED', document_type: 'GD', document_number: '301', receipt_total_gross: 100000 }],
    ['rec-gd-other-co', { id: 'rec-gd-other-co', company_id: COMPANY_B, supplier_id: SUPPLIER_1, po_id: PO_1, status: 'COMPLETED', document_type: 'GD', document_number: '401', receipt_total_gross: 100000 }],
  ])

  const cxpInvoices = new Map([
    ['inv-1605', { id: 'inv-1605', company_id: COMPANY_A, supplier_id: SUPPLIER_1, document_type: 'FA', document_folio: '1605', total_amount: 11602500, paid_amount: 11602500, balance: 0, validation_status: 'VALIDATED' }],
  ])

  const bsaleDocs = new Map([
    // Bsale-only DTE 33 & DTE 34 with same folio 500 (differentiated by code_sii!)
    ['bsale-33-500', { id: 'bsale-33-500', company_id: COMPANY_A, issuer_rut_normalized: '771528856', code_sii: '33', document_folio: '500', emission_date: '2026-12-10', total_amount: 1190000, canceled: 0 }],
    ['bsale-34-500', { id: 'bsale-34-500', company_id: COMPANY_A, issuer_rut_normalized: '771528856', code_sii: '34', document_folio: '500', emission_date: '2026-12-10', total_amount: 500000, canceled: 0 }],
    // Canceled Bsale document
    ['bsale-canceled', { id: 'bsale-canceled', company_id: COMPANY_A, issuer_rut_normalized: '771528856', code_sii: '33', document_folio: '501', emission_date: '2026-12-10', total_amount: 200000, canceled: 1 }],
  ])

  const stockLedger = [
    { receipt_id: 'rec-000069', qty: 10, unit_cost: 100000 },
    { receipt_id: 'rec-gd-200', qty: 5, unit_cost: 84033.61 },
  ]

  const links = []
  const auditLogs = []

  function canonicalize(items) {
    return items
      .map(i => ({
        guide_receipt_id: i.guide_receipt_id,
        invoice_receipt_id: i.invoice_receipt_id ?? null,
        cxp_invoice_id: i.cxp_invoice_id ?? null,
        bsale_third_party_document_id: i.bsale_third_party_document_id ?? null,
        invoice_folio: normalizeReceiptDocumentFolio(i.invoice_folio),
        invoice_dte_code: normalizeDteCode(i.invoice_dte_code),
      }))
      .sort((a, b) => a.guide_receipt_id.localeCompare(b.guide_receipt_id))
  }

  function link(companyId, items, idempotencyKey = null, actor = USER_1) {
    if (!actor) throw new Error('Usuario no autenticado.')
    const reqCanon = canonicalize(items)

    if (idempotencyKey) {
      const existingBatch = links.filter(l => l.company_id === companyId && l.idempotency_key === idempotencyKey && l.is_active)
      if (existingBatch.length > 0) {
        const existingCanon = canonicalize(existingBatch)
        if (JSON.stringify(existingCanon) !== JSON.stringify(reqCanon)) {
          throw new Error('Llave de idempotencia ya utilizada con una selección documental diferente.')
        }
        return { success: true, idempotent: true, created_count: 0, existing_count: existingBatch.length, links: existingBatch }
      }
    }

    const seenGuides = new Set()
    const pendingInserts = []
    const out = []
    let existingCount = 0

    for (const item of [...items].sort((a, b) => a.guide_receipt_id.localeCompare(b.guide_receipt_id))) {
      if (seenGuides.has(item.guide_receipt_id)) {
        throw new Error('La solicitud contiene guías de despacho duplicadas.')
      }
      seenGuides.add(item.guide_receipt_id)

      const guide = receipts.get(item.guide_receipt_id)
      if (!guide || guide.company_id !== companyId) throw new Error('Guía de despacho no encontrada para esta empresa.')
      if (guide.status !== 'COMPLETED' || guide.document_type !== 'GD') throw new Error('Recepción no corresponde a GD completada.')
      if (!normalizeReceiptDocumentFolio(guide.document_number)) throw new Error('Recepción sin folio numérico real de GD.')

      const normFolio = normalizeReceiptDocumentFolio(item.invoice_folio)
      if (!normFolio) throw new Error('Folio de factura inválido.')
      let dteCode = normalizeDteCode(item.invoice_dte_code)

      if (item.invoice_receipt_id) {
        const fa = receipts.get(item.invoice_receipt_id)
        if (!fa || fa.company_id !== companyId) throw new Error('Recepción FA no encontrada.')
        if (fa.supplier_id !== guide.supplier_id) throw new Error('Proveedor distinto.')
        if (normalizeReceiptDocumentFolio(fa.document_number) !== normFolio) throw new Error('Folio inconsistente.')
      }

      if (item.cxp_invoice_id) {
        const inv = cxpInvoices.get(item.cxp_invoice_id)
        if (!inv || inv.company_id !== companyId) throw new Error('Factura CxP no encontrada.')
        if (inv.supplier_id !== guide.supplier_id) throw new Error('Proveedor distinto.')
      }

      if (item.bsale_third_party_document_id) {
        const bdoc = bsaleDocs.get(item.bsale_third_party_document_id)
        if (!bdoc || bdoc.company_id !== companyId) throw new Error('Documento Bsale no encontrado.')
        if (bdoc.canceled !== 0) throw new Error('No se puede vincular un documento tributario anulado en Bsale.')
        if (normalizeReceiptDocumentFolio(bdoc.document_folio) !== normFolio) throw new Error('Folio Bsale inconsistente.')
        if (dteCode && dteCode !== bdoc.code_sii) throw new Error('Tipo DTE inconsistente con Bsale.')
        dteCode = bdoc.code_sii
      }

      if (!item.invoice_receipt_id && !item.cxp_invoice_id && !item.bsale_third_party_document_id) {
        throw new Error('Debe indicar destino válido.')
      }

      const existing = links.find(l => l.guide_receipt_id === guide.id && l.is_active)
      if (existing) {
        if (
          existing.company_id === companyId &&
          existing.supplier_id === guide.supplier_id &&
          existing.invoice_folio === normFolio &&
          (!dteCode || !existing.invoice_dte_code || existing.invoice_dte_code === dteCode)
        ) {
          existingCount++
          out.push({ ...existing, idempotent: true })
          continue
        }
        throw new Error(`La guía ya está asociada a otra factura (FA ${existing.invoice_folio}).`)
      }

      const newLink = {
        id: `link-${links.length + pendingInserts.length + 1}`,
        company_id: companyId,
        supplier_id: guide.supplier_id,
        guide_receipt_id: guide.id,
        invoice_receipt_id: item.invoice_receipt_id ?? null,
        cxp_invoice_id: item.cxp_invoice_id ?? null,
        bsale_third_party_document_id: item.bsale_third_party_document_id ?? null,
        invoice_folio: normFolio,
        invoice_dte_code: dteCode,
        is_active: true,
        unlinked_at: null,
        unlinked_by: null,
        unlink_reason: null,
        idempotency_key: idempotencyKey,
        created_by: actor,
      }
      pendingInserts.push(newLink)
      out.push({ ...newLink, idempotent: false })
    }

    for (const row of pendingInserts) {
      links.push(row)
      auditLogs.push({ event_type: 'RECEIPT_DOCUMENT_LINK_CREATED', record_id: row.id })
    }

    return {
      success: true,
      idempotent: pendingInserts.length === 0 && existingCount > 0,
      created_count: pendingInserts.length,
      existing_count: existingCount,
      links: out,
    }
  }

  function unlink(companyId, linkId, reason, actor = USER_1) {
    if (!actor) throw new Error('Usuario no autenticado.')
    const check = validateUnlinkReason(reason)
    if (!check.ok) throw new Error(check.error)

    const existing = links.find(l => l.id === linkId && l.company_id === companyId)
    if (!existing) throw new Error('Vinculación no encontrada.')
    if (!existing.is_active) return { success: true, idempotent: true, link_id: existing.id }

    existing.is_active = false
    existing.unlinked_at = new Date().toISOString()
    existing.unlinked_by = actor
    existing.unlink_reason = check.reason
    auditLogs.push({ event_type: 'RECEIPT_DOCUMENT_LINK_UNLINKED', record_id: existing.id, reason: check.reason })
    return { success: true, idempotent: false, link_id: existing.id }
  }

  return { receipts, cxpInvoices, bsaleDocs, stockLedger, links, auditLogs, link, unlink }
}

test('CXP-REG-01A: idempotencia por contenido real (rechaza misma cantidad con distinta factura/DTE/guía)', () => {
  const engine = createLinkEngine()
  const idemKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

  const first = engine.link(
    COMPANY_A,
    [{ guide_receipt_id: 'rec-000069', bsale_third_party_document_id: 'bsale-33-500', invoice_folio: '500', invoice_dte_code: '33' }],
    idemKey,
  )
  assert.equal(first.created_count, 1)

  // Exact retry succeeds idempotently
  const retry = engine.link(
    COMPANY_A,
    [{ guide_receipt_id: 'rec-000069', bsale_third_party_document_id: 'bsale-33-500', invoice_folio: '00500', invoice_dte_code: '33' }],
    idemKey,
  )
  assert.equal(retry.idempotent, true)

  // Same count (1 item), same key, DIFFERENT DTE/target -> MUST FAIL
  assert.throws(
    () => engine.link(
      COMPANY_A,
      [{ guide_receipt_id: 'rec-000069', bsale_third_party_document_id: 'bsale-34-500', invoice_folio: '500', invoice_dte_code: '34' }],
      idemKey,
    ),
    /selección documental diferente/,
  )

  // Same count (1 item), same key, DIFFERENT guide -> MUST FAIL
  assert.throws(
    () => engine.link(
      COMPANY_A,
      [{ guide_receipt_id: 'rec-gd-200', bsale_third_party_document_id: 'bsale-33-500', invoice_folio: '500', invoice_dte_code: '33' }],
      idemKey,
    ),
    /selección documental diferente/,
  )
})

test('CXP-REG-01A: facturas disponibles únicamente en Bsale, DTE 33/34 y exclusión de anuladas', () => {
  const engine = createLinkEngine()
  const invCountBefore = engine.cxpInvoices.size

  // Link GD 147 to Bsale DTE 33 folio 500 (no CxP invoice, no FA receipt)
  const res33 = engine.link(COMPANY_A, [
    { guide_receipt_id: 'rec-000069', bsale_third_party_document_id: 'bsale-33-500', invoice_folio: '500', invoice_dte_code: '33' },
  ])
  assert.equal(res33.success, true)
  assert.equal(res33.links[0].invoice_dte_code, '33')
  // Does not create debt in CxP
  assert.equal(engine.cxpInvoices.size, invCountBefore)

  // Link GD 200 to Bsale DTE 34 folio 500 (differentiated from DTE 33!)
  const res34 = engine.link(COMPANY_A, [
    { guide_receipt_id: 'rec-gd-200', bsale_third_party_document_id: 'bsale-34-500', invoice_folio: '500', invoice_dte_code: '34' },
  ])
  assert.equal(res34.success, true)
  assert.equal(res34.links[0].invoice_dte_code, '34')

  // Canceled Bsale document rejected
  assert.throws(
    () => engine.link(COMPANY_A, [
      { guide_receipt_id: 'rec-000069', bsale_third_party_document_id: 'bsale-canceled', invoice_folio: '501', invoice_dte_code: '33' },
    ]),
    /anulado/,
  )
})

test('CXP-REG-01A: desvinculación auditada con motivo obligatorio y re-vinculación posterior', () => {
  const engine = createLinkEngine()

  const linked = engine.link(COMPANY_A, [
    { guide_receipt_id: 'rec-000069', bsale_third_party_document_id: 'bsale-33-500', invoice_folio: '500', invoice_dte_code: '33' },
  ])
  const linkId = linked.links[0].id

  // Unlink without reason fails
  assert.throws(() => engine.unlink(COMPANY_A, linkId, '  '), /motivo obligatorio/)

  // Unlink with valid reason preserves history & audits
  const unlinked = engine.unlink(COMPANY_A, linkId, 'Guía asociada erróneamente a DTE 33 folio 500')
  assert.equal(unlinked.success, true)
  assert.equal(engine.links[0].is_active, false)
  assert.equal(engine.links[0].unlink_reason, 'Guía asociada erróneamente a DTE 33 folio 500')
  assert.ok(engine.links[0].unlinked_at)
  assert.equal(engine.links[0].unlinked_by, USER_1)
  assert.equal(engine.auditLogs.at(-1).event_type, 'RECEIPT_DOCUMENT_LINK_UNLINKED')

  // Now GD 147 can be re-linked to the correct paid invoice FA 1605
  const relinked = engine.link(COMPANY_A, [
    { guide_receipt_id: 'rec-000069', invoice_receipt_id: 'rec-000053', cxp_invoice_id: 'inv-1605', invoice_folio: '1605' },
  ])
  assert.equal(relinked.success, true)
  assert.equal(engine.links.filter(l => l.guide_receipt_id === 'rec-000069').length, 2)
  assert.equal(engine.links.filter(l => l.guide_receipt_id === 'rec-000069' && l.is_active).length, 1)
})

test('CXP-REG-01A: no confundir número interno de recepción con folio real de guía ni alterar factura pagada/stock', () => {
  const engine = createLinkEngine()
  const beforeInvoice = { ...engine.cxpInvoices.get('inv-1605') }
  const beforeStock = JSON.stringify(engine.stockLedger)

  // GD without numeric document_number cannot be linked using receipt_number
  assert.throws(
    () => engine.link(COMPANY_A, [{ guide_receipt_id: 'rec-gd-no-folio', invoice_receipt_id: 'rec-000053', invoice_folio: '1605' }]),
    /folio numérico real/,
  )

  // Cross-company & cross-supplier isolation
  assert.throws(
    () => engine.link(COMPANY_A, [{ guide_receipt_id: 'rec-gd-other-sup', invoice_receipt_id: 'rec-000053', invoice_folio: '1605' }]),
    /Proveedor distinto/,
  )
  assert.throws(
    () => engine.link(COMPANY_A, [{ guide_receipt_id: 'rec-gd-other-co', invoice_receipt_id: 'rec-000053', invoice_folio: '1605' }]),
    /esta empresa/,
  )

  // Paid invoice & stock remain untouched
  assert.deepEqual(engine.cxpInvoices.get('inv-1605'), beforeInvoice)
  assert.equal(JSON.stringify(engine.stockLedger), beforeStock)
})

test('CXP-REG-01A: contratos de acceso, RBAC, anti-suplantación y no ampliación de permisos en SQL y UI', () => {
  // No direct INSERT/UPDATE for authenticated on table
  assert.match(migrationSql, /REVOKE ALL ON logistica\.receipt_document_links FROM PUBLIC, anon, authenticated;/)
  assert.match(migrationSql, /GRANT SELECT ON logistica\.receipt_document_links TO authenticated;/)
  assert.doesNotMatch(migrationSql, /CREATE POLICY rls_receipt_document_links_insert/)

  // Strict auth.uid() (no coalesce(auth.uid(), p_user_id) impersonation)
  assert.doesNotMatch(migrationSql, /coalesce\(auth\.uid\(\),/)
  assert.match(migrationSql, /IF p_user_id IS NOT NULL AND p_user_id <> v_actor THEN/)

  // Bsale mirror integration & DTE 33/34 + ambiguity + unlink RPC
  assert.match(migrationSql, /integraciones\.bsale_third_party_documents/)
  assert.match(migrationSql, /coalesce\(b\.canceled, 0\) = 0/)
  assert.match(migrationSql, /is_ambiguous/)
  assert.match(migrationSql, /logistica\.unlink_receipt_document/)
  assert.match(migrationSql, /RECEIPT_DOCUMENT_LINK_UNLINKED/)

  // CXP-REG-01B: request_fingerprint idempotency (even after unlink), no LIMIT 1 on CxP, system.admin for unlink
  assert.match(migrationSql, /request_fingerprint jsonb/)
  assert.doesNotMatch(migrationSql, /ORDER BY i\.created_at DESC, i\.id\s+LIMIT 1/)
  assert.match(migrationSql, /v_cxp_match_count > 1/)
  assert.match(migrationSql, /Acceso denegado: la desvinculación documental requiere permiso administrativo\./)
  assert.match(actionsSource, /requireWmsPermission\('system\.admin'\)/)
  assert.match(consultationSource, /detail\?\.canUnlinkDocumentLinks/)

  // UI & actions integration
  assert.match(actionsSource, /unlinkReceiptDocument/)
  assert.match(pickerSource, /candidate\.is_ambiguous/)
  assert.match(pickerSource, /DTE \{candidate\.dte_code\}/)
  assert.match(consultationSource, /handleUnlinkDocument/)
  assert.match(worksheetSource, /bsale_third_party_document_id/)
  assert.match(cacheSource, /invalidateReceiptDocumentLinkCaches/)

  // TypeScript validators
  const valid = validatePostReceiptLinkInputs([
    {
      guide_receipt_id: '11111111-1111-4111-8111-111111111111',
      bsale_third_party_document_id: '22222222-2222-4222-8222-222222222222',
      invoice_folio: '00500',
      invoice_dte_code: '34',
    },
  ])
  assert.equal(valid.ok, true)
  assert.equal(redactInvoiceCandidateAmounts([], false).length, 0)
  assert.equal(redactGuideCandidateAmounts([], false).length, 0)
})

test('CXP-REG-01: deduplicación, búsqueda local en caché, prefetch, TTL 60s y corrección GD/FA', async () => {
  const deduped = deduplicateInvoiceCandidates([
    {
      candidate_key: '33:1605',
      invoice_folio: '1605',
      dte_code: '33',
      issue_date: '2026-12-01',
      supplier_id: SUPPLIER_1,
      supplier_name: 'Chilean Animal Food Company SpA',
      supplier_rut: '771528856',
      invoice_receipt_id: 'rec-000053',
      invoice_receipt_ids: ['rec-000053'],
      invoice_receipt_numbers: ['REC-000053'],
      cxp_invoice_id: 'inv-1605',
      cxp_validation_status: 'VALIDATED',
      bsale_third_party_document_id: null,
      source_kind: 'RECEIPT',
      is_ambiguous: false,
      purchase_order_ids: [PO_1],
      purchase_order_correlatives: ['OC-2026-000053'],
      is_same_purchase_order: true,
      total_amount: 11602500,
      has_attachment: true,
      linked_guide_count: 0,
    },
    {
      candidate_key: '33:1605',
      invoice_folio: '1605',
      dte_code: '33',
      issue_date: '2026-12-01',
      supplier_id: SUPPLIER_1,
      supplier_name: 'Chilean Animal Food Company SpA',
      supplier_rut: '771528856',
      invoice_receipt_id: 'rec-000102',
      invoice_receipt_ids: ['rec-000102'],
      invoice_receipt_numbers: ['REC-000102'],
      cxp_invoice_id: 'inv-1605',
      cxp_validation_status: 'VALIDATED',
      bsale_third_party_document_id: null,
      source_kind: 'RECEIPT',
      is_ambiguous: false,
      purchase_order_ids: [PO_1],
      purchase_order_correlatives: ['OC-2026-000053'],
      is_same_purchase_order: true,
      total_amount: 11602500,
      has_attachment: true,
      linked_guide_count: 0,
    },
  ])
  assert.equal(deduped.length, 1)
  assert.deepEqual(deduped[0].invoice_receipt_numbers, ['REC-000053', 'REC-000102'])

  assert.equal(filterLinkableInvoiceCandidatesLocal(deduped, '1605').length, 1)
  assert.equal(filterLinkableInvoiceCandidatesLocal(deduped, '9999').length, 0)

  const guides = [{
    guide_receipt_id: 'rec-000069',
    receipt_number: 'REC-000069',
    guide_folio: '147',
    document_date: '2026-12-01',
    received_at: '2026-12-01T12:00:00Z',
    supplier_id: SUPPLIER_1,
    supplier_name: 'Chilean Animal Food Company SpA',
    purchase_order_id: PO_1,
    purchase_order_correlative: 'OC-2026-000053',
    is_same_purchase_order: true,
    receipt_total_gross: 1190000,
    has_attachment: true,
  }]
  assert.equal(filterLinkableGuideCandidatesLocal(guides, '147').length, 1)
  assert.equal(filterLinkableGuideCandidatesLocal(guides, '888').length, 0)

  // Verify cache segmentation, 60s TTL, dedup, prefetch & selective invalidation
  assert.match(cacheSource, /RECEIPT_DATA_TTL_MS = 60_000/)
  assert.match(cacheSource, /prefetchLinkableInvoiceCandidatesCached/)
  assert.match(cacheSource, /prefetchLinkableGuideCandidatesCached/)
  assert.match(cacheSource, /invalidateReceiptDocumentLinkCaches\(poIds: string\[\], supplierId\?: string \| null\)/)
  assert.match(pickerSource, /getCachedLinkableInvoiceCandidates/)
  assert.match(pickerSource, /filterLinkableInvoiceCandidatesLocal/)

  // Verify GD 147 is never hardcoded as FA {num} in Documentos asociados
  assert.doesNotMatch(worksheetSource, /FA \{num\}/)
  assert.doesNotMatch(consultationSource, /FA \{num\}/)
})
