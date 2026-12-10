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
const { summarizeFinancialInboxGroups } = await import(
  '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
)

function makeEntry(bsaleId, folio, amount, overrides = {}) {
  return {
    reconciliationKey: `bsale:${bsaleId}`,
    category: 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL',
    receptionStatus: 'NO_RECEIPT',
    isHistoricalPreErpReceipts: false,
    hasAdministrativeServiceReception: false,
    bsaleDocumentId: bsaleId,
    bsaleSupplierId: null,
    bodegaSupplierId: null,
    supplierId: '11111111-1111-4111-8111-111111111111',
    issuerRutNormalized: '76123456K',
    codeSii: '33',
    documentFolio: folio,
    bsaleSupplierName: 'Proveedor Demo',
    bodegaSupplierName: null,
    siiStatus: null,
    purchaseOrderCount: 0,
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    receiptCount: 0,
    receiptIds: [],
    receipts: [],
    monetary: {
      status: 'NO_RECEIPT',
      siiTotalAmountClp: amount,
      siiSpecificTaxAmount: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      hasSubPesoRoundingOnly: false,
    },
    dates: {
      siiEmissionDate: '2026-12-01',
      siiExpirationDate: null,
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
    },
    ambiguityReason: null,
    directExpense: null,
    ...overrides,
  }
}

test('CxP-10.10: calcula Deuda total, Deuda atrasada y Deuda programada sin duplicar y excluyendo vencimientos por confirmar', () => {
  const todayChile = '2026-12-09'

  // 1. Factura recibida, reconocida, vencida (2026-12-05 < 2026-12-09), sin programar ($500.000)
  const e1 = makeEntry(101, '101', 500000, {
    category: 'MATCHED_EXACT',
    receptionStatus: 'COMPLETE',
    receiptCount: 1,
  })
  // 2. Factura sin recepción, reconocida, vencida (2026-12-01 < 2026-12-09), con programación parcial vigente ($300.000 de $800.000)
  const e2 = makeEntry(102, '102', 800000)
  // 3. Factura recibida, reconocida, vence hoy (2026-12-09, NO atrasada), programada ($200.000)
  const e3 = makeEntry(103, '103', 400000, {
    category: 'MATCHED_EXACT',
    receptionStatus: 'COMPLETE',
    receiptCount: 1,
  })
  // 4. Factura histórica Excel pendiente (sin vencimiento confirmado -> excluye de atrasada), saldo $150.000
  const e4 = makeEntry(104, '104', 150000, {
    dates: {
      siiEmissionDate: '2026-10-15',
      siiExpirationDate: '2026-10-30',
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
    },
  })
  // 5. Factura sin clasificar ($959.051, emisión 2026-12-01, vencimiento referencial pasado -> NO entra en Deuda total ni atrasada)
  const e5 = makeEntry(105, '105', 959051, {
    dates: {
      siiEmissionDate: '2026-12-01',
      siiExpirationDate: '2026-12-05',
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
    },
  })
  // 6. Factura pagada ($100.000 pagados -> saldo $0 -> NO entra en ninguno)
  const e6 = makeEntry(106, '106', 100000)

  const entries = [e1, e2, e3, e4, e5, e6]
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries, bodegaIncidents: [] },
    cxpSummaries: [
      {
        id: 'inv-1',
        supplier_id: e1.supplierId,
        issuer_rut: e1.issuerRutNormalized,
        document_type: '33',
        document_folio: '101',
        issue_date: '2026-11-20',
        due_date: '2026-12-05',
        total_amount: 500000,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-01T10:00:00Z',
        source_bsale_document_id: 101,
      },
      {
        id: 'inv-2',
        supplier_id: e2.supplierId,
        issuer_rut: e2.issuerRutNormalized,
        document_type: '33',
        document_folio: '102',
        issue_date: '2026-11-15',
        due_date: '2026-12-01',
        total_amount: 800000,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-01T10:00:00Z',
        source_bsale_document_id: 102,
      },
      {
        id: 'inv-3',
        supplier_id: e3.supplierId,
        issuer_rut: e3.issuerRutNormalized,
        document_type: '33',
        document_folio: '103',
        issue_date: '2026-12-01',
        due_date: '2026-12-09',
        total_amount: 400000,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-01T10:00:00Z',
        source_bsale_document_id: 103,
      },
      {
        id: 'inv-6',
        supplier_id: e6.supplierId,
        issuer_rut: e6.issuerRutNormalized,
        document_type: '33',
        document_folio: '106',
        issue_date: '2026-11-10',
        due_date: '2026-11-25',
        total_amount: 100000,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-01T10:00:00Z',
        source_bsale_document_id: 106,
      },
    ],
    cxpPaymentsByInvoiceId: {
      'inv-6': {
        module_paid_amount: 100000,
        total_paid_amount: 100000,
        current_balance: 0,
        payment_count: 1,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [],
      },
    },
    historicalPendingExcelMatches: [
      {
        sii_document_id: 104,
        sii_match_status: 'EXACT',
        sii_matches: 1,
        issuer_rut_normalized: e4.issuerRutNormalized,
        document_folio: '104',
        declared_payment_status: 'HISTORICAL_PENDING_EXCEL',
        original_amount_clp: 150000,
        credit_note_amount_clp: 0,
        pending_balance_clp: 150000,
        batch_id: 'b1',
        source_row: 1,
        excel_observation: null,
      },
    ],
    paymentSchedules: [
      {
        id: 'sch-2',
        company_id: 'd1000000-0000-0000-0000-000000000001',
        invoice_id: 'inv-2',
        bsale_document_id: 102,
        scheduled_payment_date: '2026-12-12',
        scheduled_amount: 300000,
        paid_amount: 100000, // cuota parcialmente pagada -> pendiente $200.000
        status: 'ACTIVE',
      },
      {
        id: 'sch-3',
        company_id: 'd1000000-0000-0000-0000-000000000001',
        invoice_id: 'inv-3',
        bsale_document_id: 103,
        scheduled_payment_date: '2026-12-15',
        scheduled_amount: 200000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
    ],
  })

  const summary = summarizeFinancialInboxGroups(entries, view.financialByKey, todayChile)

  // Deuda total: e1 (500.000) + e2 (800.000) + e3 (400.000) + e4 (150.000) = 1.850.000
  assert.equal(summary.recognizedDebtTotalClp, 1850000)
  // Deuda atrasada: e1 (500.000) + e2 (800.000, aunque esté programada) = 1.300.000
  assert.equal(summary.overdueDebtTotalClp, 1300000)
  assert.equal(summary.overdueDebtCount, 2)
  // Deuda programada: sch-2 pendiente (200.000) + sch-3 pendiente (200.000) = 400.000
  assert.equal(summary.scheduledAmountTotalClp, 400000)
})
