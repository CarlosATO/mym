import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const target = path.resolve(process.cwd(), 'src', `${specifier.slice(2)}.ts`)
      if (fs.existsSync(target)) {
        return { shortCircuit: true, url: pathToFileURL(target).href }
      }
    }
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const tsPath = path.resolve(parentDir, `${specifier}.ts`)
      if (fs.existsSync(tsPath)) {
        return { shortCircuit: true, url: pathToFileURL(tsPath).href }
      }
    }
    return nextResolve(specifier, context)
  },
})

const repoRoot = process.cwd()
const { reconcileBsaleAndBodegaForCaylo } = await import(
  pathToFileURL(path.join(repoRoot, 'src/modules/cuentas-por-pagar/bsale-bodega-reconciliation.ts')).href
)
const { buildBsaleBodegaFinancialReconciliationView } = await import(
  pathToFileURL(path.join(repoRoot, 'src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts')).href
)
const { buildAssociatedDocumentsForEntry } = await import(
  pathToFileURL(path.join(repoRoot, 'src/modules/cuentas-por-pagar/associated-documents-model.ts')).href
)

const CAYLO = 'd1000000-0000-0000-0000-000000000001'
const OTHER_COMPANY = 'd2000000-0000-0000-0000-000000000002'
const SUPPLIER_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_SUPPLIER_ID = '22222222-2222-4222-8222-222222222222'
const PO_ID = '33333333-3333-4333-8333-333333333331'

function baseFixture() {
  return {
    companyId: CAYLO,
    bsaleDocuments: [
      {
        id: 'bsale-1605',
        company_id: CAYLO,
        bsale_document_id: 9001,
        code_sii: '33',
        document_number: 1605,
        document_folio: '1605',
        client_code: '77152885-6',
        issuer_rut_normalized: '771528856',
        client_activity: 'Chilean Animal Food Company SpA',
        emission_date: '2026-11-10',
        total_amount: 11602500,
        net_amount: 9750000,
        iva_amount: 1852500,
        exempt_amount: 0,
        canceled: 0,
        url_pdf: 'https://bsale.test/1605.pdf',
      },
    ],
    purchaseOrders: [
      {
        id: PO_ID,
        company_id: CAYLO,
        correlative: 'OC-2026-000053',
        supplier_id: SUPPLIER_ID,
        po_type: 'PRODUCTOS',
        status: 'RECEPCION_TOTAL',
        receipt_status: 'RECEPCION_TOTAL',
        is_active: true,
      },
    ],
    suppliers: [
      {
        id: SUPPLIER_ID,
        company_id: CAYLO,
        business_name: 'Chilean Animal Food Company SpA',
        rut: '77.152.885-6',
        rut_normalized: '771528856',
      },
      {
        id: OTHER_SUPPLIER_ID,
        company_id: CAYLO,
        business_name: 'Otro Proveedor SpA',
        rut: '76.000.000-1',
        rut_normalized: '760000001',
      },
    ],
    receipts: [
      {
        id: 'rec-000053',
        company_id: CAYLO,
        purchase_order_id: PO_ID,
        receipt_number: 'REC-000053',
        receiving_type: 'WAREHOUSE',
        status: 'COMPLETED',
        document_type: 'FA',
        document_number: '1605',
        document_date: '2026-11-10',
        received_at: '2026-11-10T12:00:00Z',
        created_at: '2026-11-10T12:00:00Z',
        receipt_total_net: 7500000,
        receipt_total_tax: 1425000,
        receipt_total_gross: 8925000,
      },
      {
        id: 'rec-000069',
        company_id: CAYLO,
        purchase_order_id: PO_ID,
        receipt_number: 'REC-000069',
        receiving_type: 'WAREHOUSE',
        status: 'COMPLETED',
        document_type: 'GD',
        document_number: '147',
        document_date: '2026-11-12',
        received_at: '2026-11-12T12:00:00Z',
        created_at: '2026-11-12T12:00:00Z',
        receipt_total_net: 1000000,
        receipt_total_tax: 190000,
        receipt_total_gross: 1190000,
      },
      {
        id: 'rec-000102',
        company_id: CAYLO,
        purchase_order_id: PO_ID,
        receipt_number: 'REC-000102',
        receiving_type: 'WAREHOUSE',
        status: 'COMPLETED',
        document_type: 'FA',
        document_number: '1605',
        document_date: '2026-11-15',
        received_at: '2026-11-15T12:00:00Z',
        created_at: '2026-11-15T12:00:00Z',
        receipt_total_net: 1250000,
        receipt_total_tax: 237500,
        receipt_total_gross: 1487500,
      },
    ],
    receiptDocuments: [
      {
        id: 'doc-gd-147',
        company_id: CAYLO,
        receipt_id: 'rec-000069',
        document_type: 'GD',
        document_number: '147',
        storage_path: `${CAYLO}/purchase-receipts/rec-000069/gd147.pdf`,
      },
    ],
  }
}

test('CXP-REG-03: FA 1605 incorpora GD 147 vinculada -> $11.602.500, diferencia $0 y estado Pagada', () => {
  const fixture = baseFixture()
  const report = reconcileBsaleAndBodegaForCaylo({
    ...fixture,
    receiptDocumentLinks: [
      {
        id: 'link-147-1605',
        company_id: CAYLO,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        invoice_receipt_id: 'rec-000053',
        bsale_third_party_document_id: 'bsale-1605',
        invoice_folio: '1605',
        invoice_document_type: 'FA',
        invoice_dte_code: '33',
        is_active: true,
      },
    ],
  })

  const fa1605 = report.entries.find(e => e.documentFolio === '1605')
  assert.ok(fa1605)
  assert.equal(fa1605.category, 'MATCHED_COMPLETE_EXACT')
  assert.equal(fa1605.monetary.status, 'EXACT_MATCH')
  assert.equal(fa1605.monetary.siiTotalAmountClp, 11602500)
  assert.equal(fa1605.monetary.receivedGrossAmountClp, 11602500)
  assert.equal(fa1605.monetary.differenceClp, 0)
  assert.equal(fa1605.receiptCount, 3)

  const gdRow = fa1605.receipts.find(r => r.receiptId === 'rec-000069')
  assert.ok(gdRow)
  assert.equal(gdRow.documentType, 'GD')
  assert.equal(gdRow.documentFolio, '147')
  assert.equal(gdRow.hasAttachmentInBodega, true)

  // GD 147 must NOT appear duplicated as unlinked
  assert.equal(
    report.entries.filter(e => e.category === 'GD_RECEIPT_WITHOUT_LINKED_INVOICE').length,
    0,
  )

  // Paid invoice financial status remains PAID with $0 pending balance
  const financialView = buildBsaleBodegaFinancialReconciliationView({
    report,
    cxpCandidates: [],
    cxpSummaries: [
      {
        id: 'inv-1605',
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        document_type: 'FA',
        document_folio: '1605',
        validation_status: 'VALIDATED',
        total_amount: 11602500,
        prior_payment_status: 'FULLY_PAID_PRIOR',
      },
    ],
    cxpDueDates: [],
  })
  const overlay = financialView.financialByKey[fa1605.reconciliationKey]
  assert.ok(overlay)
  assert.equal(overlay.financialBalance.isBalanceAccredited, true)
  assert.equal(overlay.financialBalance.currentBalanceClp, 0)
  assert.equal(overlay.paymentBlock.isBlocked, false)
})

test('CXP-REG-03: deduplicación impide doble conteo de GD y desvinculación excluye el monto', () => {
  const fixture = baseFixture()

  // Duplicate active link for same guide -> counted only once
  const dedupReport = reconcileBsaleAndBodegaForCaylo({
    ...fixture,
    receiptDocumentLinks: [
      {
        id: 'link-1',
        company_id: CAYLO,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        invoice_folio: '1605',
        is_active: true,
      },
      {
        id: 'link-dup',
        company_id: CAYLO,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        invoice_folio: '1605',
        is_active: true,
      },
    ],
  })
  const faDedup = dedupReport.entries.find(e => e.documentFolio === '1605')
  assert.equal(faDedup.monetary.receivedGrossAmountClp, 11602500)
  assert.equal(faDedup.receiptCount, 3)

  // Unlinked (is_active = false) -> excluded from FA 1605 and shown as unlinked GD
  const unlinkedReport = reconcileBsaleAndBodegaForCaylo({
    ...fixture,
    receiptDocumentLinks: [
      {
        id: 'link-1',
        company_id: CAYLO,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        invoice_folio: '1605',
        is_active: false,
      },
    ],
  })
  const faUnlinked = unlinkedReport.entries.find(e => e.documentFolio === '1605')
  assert.equal(faUnlinked.monetary.receivedGrossAmountClp, 10412500)
  assert.equal(faUnlinked.monetary.differenceClp, 1190000)
  assert.equal(
    unlinkedReport.entries.filter(e => e.category === 'GD_RECEIPT_WITHOUT_LINKED_INVOICE').length,
    1,
  )
})

test('CXP-REG-03: respeta empresa, proveedor, RUT y desambigua DTE 33/34', () => {
  const fixture = baseFixture()

  // Wrong company or wrong supplier link is ignored
  const badIdentityReport = reconcileBsaleAndBodegaForCaylo({
    ...fixture,
    receiptDocumentLinks: [
      {
        id: 'link-wrong-co',
        company_id: OTHER_COMPANY,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        invoice_folio: '1605',
        is_active: true,
      },
      {
        id: 'link-wrong-sup',
        company_id: CAYLO,
        supplier_id: OTHER_SUPPLIER_ID,
        issuer_rut: '760000001',
        guide_receipt_id: 'rec-000069',
        invoice_folio: '1605',
        is_active: true,
      },
    ],
  })
  const faIgnored = badIdentityReport.entries.find(e => e.documentFolio === '1605')
  assert.equal(faIgnored.monetary.receivedGrossAmountClp, 10412500)

  // DTE 33 vs 34 disambiguation for GD-only linked invoice
  const dteReport = reconcileBsaleAndBodegaForCaylo({
    companyId: CAYLO,
    bsaleDocuments: [
      {
        id: 'bsale-33-500',
        company_id: CAYLO,
        bsale_document_id: 9100,
        code_sii: '33',
        document_number: 500,
        document_folio: '500',
        client_code: '77152885-6',
        issuer_rut_normalized: '771528856',
        client_activity: 'Chilean Animal Food Company SpA',
        emission_date: '2026-11-12',
        total_amount: 1190000,
        net_amount: 1000000,
        iva_amount: 190000,
        exempt_amount: 0,
        canceled: 0,
      },
      {
        id: 'bsale-34-500',
        company_id: CAYLO,
        bsale_document_id: 9101,
        code_sii: '34',
        document_number: 500,
        document_folio: '500',
        client_code: '77152885-6',
        issuer_rut_normalized: '771528856',
        client_activity: 'Chilean Animal Food Company SpA',
        emission_date: '2026-11-12',
        total_amount: 500000,
        net_amount: 500000,
        iva_amount: 0,
        exempt_amount: 500000,
        canceled: 0,
      },
    ],
    purchaseOrders: fixture.purchaseOrders,
    suppliers: fixture.suppliers,
    receipts: [fixture.receipts[1]], // GD 147 ($1.190.000)
    receiptDocuments: fixture.receiptDocuments,
    receiptDocumentLinks: [
      {
        id: 'link-dte33',
        company_id: CAYLO,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        bsale_third_party_document_id: 'bsale-33-500',
        invoice_folio: '500',
        invoice_dte_code: '33',
        is_active: true,
      },
    ],
  })
  const matched33 = dteReport.entries.find(e => e.bsaleDocumentId === 9100)
  assert.ok(matched33)
  assert.equal(matched33.category, 'MATCHED_COMPLETE_EXACT')
  assert.equal(matched33.monetary.differenceClp, 0)
})

test('CXP-REG-03A: buildAssociatedDocumentsForEntry lista DTE principal, varias FA y GD vinculada con estado de adjunto', () => {
  const fixture = baseFixture()
  const report = reconcileBsaleAndBodegaForCaylo({
    ...fixture,
    receiptDocumentLinks: [
      {
        id: 'link-147-1605',
        company_id: CAYLO,
        supplier_id: SUPPLIER_ID,
        issuer_rut: '771528856',
        guide_receipt_id: 'rec-000069',
        invoice_receipt_id: 'rec-000053',
        bsale_third_party_document_id: 'bsale-1605',
        invoice_folio: '1605',
        invoice_document_type: 'FA',
        invoice_dte_code: '33',
        is_active: true,
      },
    ],
  })

  const fa1605 = report.entries.find(e => e.documentFolio === '1605')
  const docs = buildAssociatedDocumentsForEntry(fa1605)
  // 1 Bsale DTE 33 + 2 FA receipts (REC-000053, REC-000102) + 1 linked GD (REC-000069)
  assert.equal(docs.length, 4)
  assert.equal(docs[0].documentType, 'DTE 33')
  assert.equal(docs[0].hasAttachment, true)
  const gd = docs.find(d => d.documentType === 'GD')
  assert.ok(gd)
  assert.equal(gd.folio, '147')
  assert.equal(gd.receiptLabel, 'REC-000069')
  assert.equal(gd.hasAttachment, true)
  const faSinAdjunto = docs.find(d => d.receiptLabel === 'REC-000053')
  assert.ok(faSinAdjunto)
  assert.equal(faSinAdjunto.hasAttachment, false)
})
