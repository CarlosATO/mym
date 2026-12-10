import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const { buildBsaleBodegaFinancialReconciliationView } = await import(
  '../src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'
)
const {
  resolveOperationalInboxTab,
  summarizeFinancialInboxGroups,
} = await import(
  '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
)

function makeEntry(bsaleId, folio, rut, amount, overrides = {}) {
  return {
    reconciliationKey: `bsale:${bsaleId}`,
    category: overrides.hasReceipt === false
      ? 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL'
      : 'RECONCILED_EXACT_MATCH',
    receptionStatus: overrides.hasReceipt === false ? 'NO_RECEIPT' : 'COMPLETE',
    isHistoricalPreErpReceipts: false,
    hasAdministrativeServiceReception: false,
    bsaleDocumentId: bsaleId,
    bsaleSupplierId: null,
    bodegaSupplierId: null,
    supplierId: `sup-${rut}`,
    issuerRutNormalized: rut,
    bsaleSupplierName: 'PROVEEDOR TEST SPA',
    bodegaSupplierName: overrides.hasReceipt === false ? null : 'PROVEEDOR TEST SPA',
    documentFolio: folio,
    codeSii: '33',
    siiStatus: ['ERM'],
    bodegaDocumentType: overrides.hasReceipt === false ? null : 'FA',
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    receipts: overrides.hasReceipt === false
      ? []
      : [{ receiptId: `rcpt-${bsaleId}`, receivedAt: '2026-12-08T12:00:00Z', status: 'COMPLETED' }],
    dates: {
      siiEmissionDate: overrides.emissionDate ?? '2026-12-08',
      receiptDocumentDates: overrides.hasReceipt === false ? [] : ['2026-12-08'],
      dateDifferenceDays: 0,
      hasDateDiscrepancy: false,
    },
    monetary: {
      status: 'EXACT_MATCH',
      siiTotalAmountClp: amount,
      bodegaTotalAmountClp: overrides.hasReceipt === false ? null : amount,
      differenceClp: overrides.hasReceipt === false ? null : 0,
      hasSubPesoRoundingOnly: false,
      siiSpecificTaxAmount: 0,
    },
    isOutOfScope: false,
    outOfScopeReason: null,
    isHistoricalExcelPaid: false,
    ...overrides,
  }
}

test('CxP-10.16: separa clasificación financiera de recepción de Bodega sin duplicidades', () => {
  // 1. No reconocida (con o sin recepción) -> Emitidas por SII (SII_NO_RECEIPT)
  const eUnclassifiedNoRcpt = makeEntry(9001, '1001', '761111111', 100000, { hasReceipt: false })
  const eUnclassifiedWithRcpt = makeEntry(9002, '1002', '761111111', 200000, { hasReceipt: true })

  // 2. Reconocida con saldo pendiente y sin programación (sin recepción y con recepción) -> Por pagar (TO_PAY)
  const eRecNoRcpt = makeEntry(9003, '1003', '762222222', 300000, { hasReceipt: false })
  const eRecWithRcpt = makeEntry(9004, '1004', '762222222', 400000, { hasReceipt: true })
  const eExcelNoRcpt = makeEntry(9005, '1005', '762222222', 500000, { hasReceipt: false, emissionDate: '2026-08-07' })

  // 3. Reconocida con programación activa (sin recepción) -> Programados (SCHEDULED)
  const eSchedNoRcpt = makeEntry(9006, '1006', '763333333', 600000, { hasReceipt: false })

  // 4. Pagada -> Pagadas (PAID)
  const ePaid = makeEntry(9007, '1007', '764444444', 700000, { hasReceipt: false })

  // 5. Incidencia histórica anterior al cutoff -> Incidencias (INCIDENTS)
  const eIncidentCutoff = makeEntry(9008, '1008', '765555555', 800000, { hasReceipt: false, emissionDate: '2026-05-01' })

  const siiInvoices = [
    eUnclassifiedNoRcpt,
    eUnclassifiedWithRcpt,
    eRecNoRcpt,
    eRecWithRcpt,
    eExcelNoRcpt,
    eSchedNoRcpt,
    ePaid,
    eIncidentCutoff,
  ]

  const view = buildBsaleBodegaFinancialReconciliationView({
    report: {
      entries: siiInvoices,
      totalEntries: siiInvoices.length,
      counts: {
        siiInvoicesTotal: siiInvoices.length,
        deferredBsaleNotesTotal: 0,
        bodegaIncidentsTotal: 0,
        exactMatch: 0,
        amountDifference: 0,
        bsaleWithoutReceipt: 0,
        receiptWithoutBsale: 0,
        outOfScope: 0,
      },
      generatedAt: '2026-12-09T12:00:00Z',
    },
    cxpSummaries: [
      {
        id: 'inv-1003',
        supplier_id: 'sup-762222222',
        issuer_rut: '762222222',
        document_type: 'FA',
        document_folio: '1003',
        issue_date: '2026-12-08',
        due_date: '2026-12-20',
        total_amount: 300000,
        paid_amount: 0,
        pending_balance: 300000,
        validation_status: 'VALIDATED',
        financial_status: 'PENDING',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-08T12:00:00Z',
      },
      {
        id: 'inv-1004',
        supplier_id: 'sup-762222222',
        issuer_rut: '762222222',
        document_type: 'FA',
        document_folio: '1004',
        issue_date: '2026-12-08',
        due_date: '2026-12-20',
        total_amount: 400000,
        paid_amount: 0,
        pending_balance: 400000,
        validation_status: 'VALIDATED',
        financial_status: 'PENDING',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-08T12:00:00Z',
      },
      {
        id: 'inv-1006',
        supplier_id: 'sup-763333333',
        issuer_rut: '763333333',
        document_type: 'FA',
        document_folio: '1006',
        issue_date: '2026-12-08',
        due_date: '2026-12-20',
        total_amount: 600000,
        paid_amount: 0,
        pending_balance: 600000,
        validation_status: 'VALIDATED',
        financial_status: 'PENDING',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-08T12:00:00Z',
      },
      {
        id: 'inv-1007',
        supplier_id: 'sup-764444444',
        issuer_rut: '764444444',
        document_type: 'FA',
        document_folio: '1007',
        issue_date: '2026-12-08',
        due_date: '2026-12-20',
        total_amount: 700000,
        paid_amount: 700000,
        pending_balance: 0,
        validation_status: 'VALIDATED',
        financial_status: 'PAID',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-08T12:00:00Z',
      },
    ],
    cxpPaymentsByInvoiceId: {
      'inv-1007': {
        invoice_id: 'inv-1007',
        total_amount: 700000,
        initial_balance: 700000,
        prior_paid_amount: 0,
        module_paid_amount: 700000,
        total_paid_amount: 700000,
        current_balance: 0,
        payment_count: 1,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [],
      },
    },
    historicalPendingExcelMatches: [
      {
        record_id: 'hp-1005',
        batch_id: 'b-1',
        source_row: 1,
        issuer_rut_normalized: '762222222',
        document_folio: '1005',
        supplier_name: 'PROVEEDOR TEST SPA',
        original_amount_clp: 500000,
        credit_note_amount_clp: 0,
        pending_balance_clp: 500000,
        declared_payment_status: 'HISTORICAL_PENDING_EXCEL',
        sii_match_status: 'EXACT',
        sii_matches: 1,
        sii_document_id: 9005,
      },
    ],
    paymentSchedules: [
      {
        id: 'sch-1006',
        company_id: 'd1000000-0000-0000-0000-000000000001',
        invoice_id: 'inv-1006',
        bsale_document_id: 9006,
        scheduled_payment_date: '2026-12-25',
        scheduled_amount: 600000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
    ],
  })

  assert.equal(resolveOperationalInboxTab(eUnclassifiedNoRcpt, view.financialByKey[eUnclassifiedNoRcpt.reconciliationKey]), 'SII_NO_RECEIPT')
  assert.equal(resolveOperationalInboxTab(eUnclassifiedWithRcpt, view.financialByKey[eUnclassifiedWithRcpt.reconciliationKey]), 'SII_NO_RECEIPT')
  assert.equal(resolveOperationalInboxTab(eRecNoRcpt, view.financialByKey[eRecNoRcpt.reconciliationKey]), 'TO_PAY')
  assert.equal(resolveOperationalInboxTab(eRecWithRcpt, view.financialByKey[eRecWithRcpt.reconciliationKey]), 'TO_PAY')
  assert.equal(resolveOperationalInboxTab(eExcelNoRcpt, view.financialByKey[eExcelNoRcpt.reconciliationKey]), 'TO_PAY')
  assert.equal(resolveOperationalInboxTab(eSchedNoRcpt, view.financialByKey[eSchedNoRcpt.reconciliationKey]), 'SCHEDULED')
  assert.equal(resolveOperationalInboxTab(ePaid, view.financialByKey[ePaid.reconciliationKey]), 'PAID')
  assert.equal(resolveOperationalInboxTab(eIncidentCutoff, view.financialByKey[eIncidentCutoff.reconciliationKey]), 'INCIDENTS')

  const summary = summarizeFinancialInboxGroups(siiInvoices, view.financialByKey, '2026-12-09')
  assert.equal(summary.siiNoReceiptCount, 2)
  assert.equal(summary.toPayCount, 3)
  assert.equal(summary.scheduledCount, 1)
  assert.equal(summary.paidCount, 1)
  assert.equal(summary.incidentsSiiCount, 1)
  assert.equal(summary.totalInvoices, 8)
  assert.equal(
    summary.siiNoReceiptCount + summary.toPayCount + summary.scheduledCount + summary.paidCount + summary.incidentsSiiCount,
    summary.totalInvoices,
  )
  assert.equal(summary.recognizedDebtTotalClp, 300000 + 400000 + 500000 + 600000)
  assert.equal(summary.scheduledAmountTotalClp, 600000)
})
