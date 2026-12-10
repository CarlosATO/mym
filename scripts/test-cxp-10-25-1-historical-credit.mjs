import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`)
      if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context)
    }
    return nextResolve(specifier, context)
  },
})
const { buildBsaleBodegaFinancialReconciliationView } = await import('../src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts')
const { resolveUndocumentedHistoricalCreditClp } = await import('../src/modules/cuentas-por-pagar/historical-credit-display.ts')

test('procedencia Excel sobrevive a la validación y distingue NC cotejada', () => {
  const entry = (folio, rut, id, total) => ({
    reconciliationKey: folio, documentFolio: folio, issuerRutNormalized: rut,
    bsaleDocumentId: id, codeSii: '33', bodegaDocumentType: null,
    receiptCount: 0, receptionStatus: 'NO_RECEIPT', category: 'SII_INVOICE',
    monetary: { siiTotalAmountClp: total, status: 'MATCH', absDifferenceClp: 0 },
    dates: { siiEmissionDate: '2026-09-29', hasInconsistentReceiptDates: false, hasDocumentDateMismatch: false },
    purchaseOrderIds: [],
  })
  const rows = [entry('76832', '762006626', 9407, 18897819), entry('170314', '787084907', 9437, 4821514)]
  const historical = rows.map((e, i) => ({ sii_match_status: 'EXACT', sii_matches: 1, sii_document_id: e.bsaleDocumentId, declared_payment_status: 'HISTORICAL_PENDING_EXCEL', pending_balance_clp: i ? 2647912 : 10000000, issuer_rut_normalized: e.issuerRutNormalized, document_folio: e.documentFolio, credit_note_amount_clp: i ? 2173602 : 8897819 }))
  const summaries = rows.map((e, i) => ({ id: e.documentFolio, issuer_rut: e.issuerRutNormalized, document_folio: e.documentFolio, document_type: 'FA', validation_status: 'VALIDATED', prior_payment_status: 'NO_PRIOR_PAYMENTS', total_amount: e.monetary.siiTotalAmountClp, credit_note_amount_clp: historical[i].credit_note_amount_clp }))
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: rows }, cxpSummaries: summaries, historicalPendingExcelMatches: historical,
    cxpPaymentsByInvoiceId: { '76832': { initial_balance: 10000000, prior_paid_amount: 0, module_paid_amount: 10000000, total_paid_amount: 10000000, current_balance: 0, payment_count: 1, payments: [] } },
    thirdPartyAdjustmentLinks: [{ id: 'nc', company_id: 'd1000000-0000-0000-0000-000000000001', target_bsale_document_id: 9437, adjustment_bsale_document_id: 1, adjustment_code_sii: '61', adjustment_folio: '18989', adjustment_amount_clp: 2173602, evidence_status: 'CROSSCHECKED_EXCEL_BSALE' }],
  })
  const first = view.financialByKey['76832']
  assert.equal(first.financialBalance.accreditationStatus, 'ACCREDITED_PAID')
  assert.equal(first.financialBalance.currentBalanceClp, 0)
  assert.equal(first.historicalExcelCreditNoteAmountClp, 8897819)
  assert.equal(resolveUndocumentedHistoricalCreditClp(first), 8897819)
  const documented = view.financialByKey['170314']
  assert.equal(resolveUndocumentedHistoricalCreditClp(documented), 0)
  assert.equal(documented.linkedAdjustments[0].adjustmentFolio, '18989')
  assert.equal(documented.linkedAdjustments[0].effectiveAmountClp, 2173602)
})

test('datos reales de Caylo, lectura exclusivamente', { skip: process.env.CXP_LIVE_READONLY !== '1' }, async () => {
  const { readFileSync } = await import('node:fs')
  const { Client } = await import('pg')
  const password = readFileSync('.env.supabase.local', 'utf8').match(/SUPABASE_DB_PASSWORD=(.+)/)?.[1].trim()
  assert.ok(password, 'Falta contraseña de base de datos local')
  const client = new Client({ connectionString: `postgresql://postgres.oekmztbfasmildyuajji:${encodeURIComponent(password)}@aws-1-us-east-2.pooler.supabase.com:6543/postgres` })
  await client.connect()
  try {
    await client.query('BEGIN READ ONLY')
    const company = 'd1000000-0000-0000-0000-000000000001'
    const folios = ['76832', '170314']
    const historical = (await client.query(`SELECT *, sii_document_id::int AS sii_document_id FROM cuentas_por_pagar.vw_historical_pending_excel_sii_match WHERE company_id=$1 AND document_folio=ANY($2::text[])`, [company, folios])).rows
    const summaries = (await client.query(`SELECT * FROM cuentas_por_pagar.invoices WHERE company_id=$1 AND document_folio=ANY($2::text[])`, [company, folios])).rows
    const links = (await client.query(`SELECT l.id,l.company_id,adj.bsale_document_id adjustment_bsale_document_id,adj.code_sii adjustment_code_sii,adj.document_folio adjustment_folio,adj.emission_date adjustment_emission_date,tgt.bsale_document_id::int target_bsale_document_id,l.evidence_status,l.adjustment_amount_clp,l.allocation_amount_clp FROM cuentas_por_pagar.third_party_adjustment_links l JOIN integraciones.bsale_third_party_documents adj ON adj.id=l.adjustment_document_id JOIN integraciones.bsale_third_party_documents tgt ON tgt.id=l.target_document_id WHERE l.company_id=$1 AND tgt.bsale_document_id IN (9407,9437)`, [company])).rows
    const payments = (await client.query(`SELECT p.invoice_id, sum(p.amount)::float8 amount, count(*)::int count FROM cuentas_por_pagar.invoice_payments p WHERE p.company_id=$1 AND NOT EXISTS (SELECT 1 FROM cuentas_por_pagar.invoice_payment_reversals r WHERE r.payment_id=p.id) GROUP BY p.invoice_id`, [company])).rows
    const entries = historical.map(h => ({ reconciliationKey: h.document_folio, documentFolio: h.document_folio, issuerRutNormalized: h.issuer_rut_normalized, bsaleDocumentId: h.sii_document_id, codeSii: h.sii_code, bodegaDocumentType: null, receiptCount: 0, receptionStatus: 'NO_RECEIPT', category: 'SII_INVOICE', monetary: { siiTotalAmountClp: Number(h.sii_total_clp), status: 'MATCH', absDifferenceClp: 0 }, dates: { siiEmissionDate: '2026-09-29', hasInconsistentReceiptDates: false, hasDocumentDateMismatch: false }, purchaseOrderIds: [] }))
    const histories = Object.fromEntries(summaries.map(s => {
      const payment = payments.find(p => p.invoice_id === s.id)
      const paid = payment?.amount ?? 0
      const initial = Number(s.total_amount) - Number(s.credit_note_amount_clp) + Number(s.debit_note_amount_clp)
      return [s.id, { initial_balance: initial, prior_paid_amount: 0, module_paid_amount: paid, total_paid_amount: paid, current_balance: Math.max(0, initial - paid), payment_count: payment?.count ?? 0, payments: [] }]
    }))
    const view = buildBsaleBodegaFinancialReconciliationView({ report: { entries }, cxpSummaries: summaries, cxpPaymentsByInvoiceId: histories, historicalPendingExcelMatches: historical, thirdPartyAdjustmentLinks: links })
    const a = view.financialByKey['76832'], b = view.financialByKey['170314']
    assert.equal(a.financialBalance.totalPaidAmountClp, 10000000)
    assert.equal(a.financialBalance.currentBalanceClp, 0)
    assert.equal(resolveUndocumentedHistoricalCreditClp(a), 8897819)
    assert.equal(a.linkedAdjustments.length, 0)
    assert.equal(resolveUndocumentedHistoricalCreditClp(b), 0)
    assert.equal(b.linkedAdjustments[0].adjustmentFolio, '18989')
    assert.equal(b.linkedAdjustments[0].effectiveAmountClp, 2173602)
    console.log('76832:', JSON.stringify({ status: a.financialBalance.accreditationStatus, ncExcel: a.historicalExcelCreditNoteAmountClp, paid: a.financialBalance.totalPaidAmountClp, balance: a.financialBalance.currentBalanceClp, linked: a.linkedAdjustments.length, display: resolveUndocumentedHistoricalCreditClp(a) }))
    console.log('170314:', JSON.stringify({ ncExcel: b.historicalExcelCreditNoteAmountClp, folio: b.linkedAdjustments[0].adjustmentFolio, amount: b.linkedAdjustments[0].effectiveAmountClp, evidence: b.linkedAdjustments[0].evidenceStatus, undocumented: resolveUndocumentedHistoricalCreditClp(b) }))
  } finally {
    await client.query('ROLLBACK')
    await client.end()
  }
})
