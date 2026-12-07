import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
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
const resolverUrl = pathToFileURL(
  path.join(repoRoot, 'src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'),
).href
const viewModelUrl = pathToFileURL(
  path.join(repoRoot, 'src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'),
).href

const { buildBsaleBodegaFinancialReconciliationView } = await import(resolverUrl)
const CAYLO_COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'
const {
  filterAndPaginateBsaleInvoices,
  getDisplayPendingBalanceClp,
  resolveFinancialInboxGroup,
  resolveInboxFinancialStatus,
  summarizeFinancialInboxGroups,
} = await import(viewModelUrl)

function makeEntry(overrides = {}) {
  return {
    reconciliationKey: overrides.reconciliationKey ?? '33:761234567:100',
    category: overrides.category ?? 'EXACT_MATCH',
    bsaleDocumentId: overrides.bsaleDocumentId ?? 1001,
    codeSii: overrides.codeSii ?? '33',
    documentTypeLabel: 'Factura Electrónica',
    documentFolio: overrides.documentFolio ?? '100',
    issuerRutNormalized: overrides.issuerRutNormalized ?? '761234567',
    bsaleSupplierName: 'PROVEEDOR TEST SPA',
    bodegaSupplierName: 'PROVEEDOR TEST SPA',
    bodegaDocumentType: overrides.bodegaDocumentType ?? 'FA',
    isHistoricalPreErpReceipts: overrides.isHistoricalPreErpReceipts ?? false,
    receiptCount: overrides.receiptCount ?? 1,
    receiptIds: overrides.receiptIds ?? ['r-1'],
    receptionStatus: overrides.receptionStatus ?? 'RECEIPT_MATCHED',
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    dates: {
      siiEmissionDate: '2026-11-25',
      siiExpirationDate: '2026-12-25',
      receiptDocumentDates: ['2026-11-25'],
      receiptReceivedDates: ['2026-11-25'],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
      ...(overrides.dates ?? {}),
    },
    monetary: {
      siiTotalAmountClp: 100000,
      receivedGrossAmountClp: 100000,
      differenceClp: 0,
      absDifferenceClp: 0,
      status: 'EXACT_MATCH',
      ...(overrides.monetary ?? {}),
    },
    ...(overrides.extra ?? {}),
  }
}

test('1. Elegibilidad de pago directo: factura post 20/11/2026 sin validación ERP no se habilita por fecha/monto', () => {
  const entry = makeEntry({
    reconciliationKey: '33:761234567:501',
    bsaleDocumentId: 501,
    documentFolio: '501',
    dates: { siiEmissionDate: '2026-11-25', siiExpirationDate: '2026-12-25', receiptDocumentDates: [], receiptReceivedDates: [], hasDocumentDateMismatch: false, hasInconsistentReceiptDates: false },
    monetary: { siiTotalAmountClp: 250000, receivedGrossAmountClp: null, differenceClp: null, absDifferenceClp: null, status: 'NO_RECEIPT' },
    receptionStatus: 'NO_RECEIPT',
    receiptCount: 0,
    receiptIds: [],
  })

  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry] },
    cxpCandidates: [],
    cxpSummaries: [],
    cxpDueDates: [],
  })

  const overlay = view.financialByKey[entry.reconciliationKey]
  assert.equal(overlay.financialBalance.isBalanceAccredited, false)
  assert.equal(overlay.financialBalance.currentBalanceClp, null)
  assert.equal(overlay.paymentBlock.canRegisterPayment, false)
  assert.equal(overlay.paymentBlock.isBlocked, true)
  assert.equal(overlay.paymentBlock.primaryReasonCode, 'NO_WAREHOUSE_RECEIPT')
})

test('1b. Elegibilidad: factura validada con discrepancia monetaria no resuelta permanece bloqueada', () => {
  const entry = makeEntry({
    reconciliationKey: '33:761234567:502',
    bsaleDocumentId: 502,
    documentFolio: '502',
    category: 'MATCHED_WITH_DIFFERENCE',
    monetary: { siiTotalAmountClp: 100000, receivedGrossAmountClp: 80000, differenceClp: 20000, absDifferenceClp: 20000, status: 'AMOUNT_DIFFERENCE' },
  })
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry] },
    cxpCandidates: [{ candidate_id: 'cand-502', invoice_id: 'inv-502', issuer_rut: '761234567', document_type: '33', document_folio: '502', purchase_type: 'GOODS' }],
    cxpSummaries: [{
      id: 'inv-502',
      issuer_rut: '761234567',
      document_type: '33',
      document_folio: '502',
      validation_status: 'VALIDATED',
      issue_date: '2026-11-25',
      due_date: '2026-12-25',
      net_amount: 84034,
      tax_amount: 15966,
      total_amount: 100000,
      credit_note_amount_clp: 0,
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      discrepancy_status: 'UNRESOLVED',
      validated_at: '2026-11-26T10:00:00Z',
    }],
    cxpDueDates: [],
  })

  const overlay = view.financialByKey[entry.reconciliationKey]
  assert.equal(overlay.paymentBlock.canRegisterPayment, false)
  assert.equal(overlay.paymentBlock.primaryReasonCode, 'UNRESOLVED_MONETARY_DISCREPANCY')
})

test('2. Identidad documental: sin cruce entre tipo 33 y 34, sin default FA y rechazo de ambigüedad', () => {
  const entry34 = makeEntry({
    reconciliationKey: '34:761234567:900',
    bsaleDocumentId: 900,
    codeSii: '34',
    documentFolio: '900',
  })
  const entry33Dup = makeEntry({
    reconciliationKey: '33:769998887:901',
    bsaleDocumentId: 901,
    codeSii: '33',
    issuerRutNormalized: '769998887',
    documentFolio: '901',
  })

  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry34, entry33Dup] },
    cxpCandidates: [],
    cxpSummaries: [
      {
        id: 'inv-33-only',
        issuer_rut: '761234567',
        document_type: '33',
        document_folio: '900',
        validation_status: 'VALIDATED',
        issue_date: '2026-11-20',
        due_date: '2026-12-20',
        net_amount: 84034,
        tax_amount: 15966,
        total_amount: 100000,
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        discrepancy_status: 'NONE',
        validated_at: '2026-11-21T00:00:00Z',
      },
      {
        id: 'inv-dup-1',
        issuer_rut: '769998887',
        document_type: 'FA',
        document_folio: '901',
        validation_status: 'VALIDATED',
        issue_date: '2026-11-20',
        due_date: '2026-12-20',
        net_amount: 84034,
        tax_amount: 15966,
        total_amount: 100000,
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        discrepancy_status: 'NONE',
        validated_at: '2026-11-21T00:00:00Z',
      },
      {
        id: 'inv-dup-2',
        issuer_rut: '769998887',
        document_type: '33',
        document_folio: '901',
        validation_status: 'VALIDATED',
        issue_date: '2026-11-20',
        due_date: '2026-12-20',
        net_amount: 84034,
        tax_amount: 15966,
        total_amount: 100000,
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        discrepancy_status: 'NONE',
        validated_at: '2026-11-21T00:00:00Z',
      },
    ],
    cxpDueDates: [],
    paymentSchedules: [
      { id: 'sched-other-co', company_id: '00000000-0000-0000-0000-000000000999', bsale_document_id: 900, scheduled_payment_date: '2026-12-10', status: 'ACTIVE' },
    ],
  })

  assert.equal(view.financialByKey[entry34.reconciliationKey].cxpInvoiceId, null)
  assert.equal(view.financialByKey[entry34.reconciliationKey].paymentSchedule.isScheduledActive, false)
  assert.equal(view.financialByKey[entry33Dup.reconciliationKey].cxpInvoiceId, null)
})

test('3. Integridad de saldos y ajustes: NC disminuye, ND desde compute_invoice_balance aumenta, sin doble conteo', () => {
  const entry = makeEntry({
    reconciliationKey: '33:761234567:700',
    bsaleDocumentId: 700,
    documentFolio: '700',
  })
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry] },
    cxpCandidates: [{ candidate_id: 'cand-700', invoice_id: 'inv-700', issuer_rut: '761234567', document_type: '33', document_folio: '700', purchase_type: 'GOODS' }],
    cxpSummaries: [{
      id: 'inv-700',
      issuer_rut: '761234567',
      document_type: '33',
      document_folio: '700',
      validation_status: 'VALIDATED',
      issue_date: '2026-11-20',
      due_date: '2026-12-20',
      net_amount: 84034,
      tax_amount: 15966,
      total_amount: 100000,
      credit_note_amount_clp: 20000,
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      discrepancy_status: 'NONE',
      validated_at: '2026-11-21T00:00:00Z',
    }],
    cxpDueDates: [],
    cxpPaymentsByInvoiceId: {
      'inv-700': {
        invoice_id: 'inv-700',
        total_amount: 100000,
        initial_balance: 90000, // 100000 - 20000 NC + 10000 ND
        prior_paid_amount: 0,
        module_paid_amount: 30000,
        total_paid_amount: 30000,
        current_balance: 60000,
        is_fully_paid: false,
        can_register_payment: true,
        payment_count: 1,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [],
      },
    },
    thirdPartyAdjustmentLinks: [
      {
        id: 'lnk-1',
        company_id: CAYLO_COMPANY_ID,
        adjustment_document_id: 'adj-1',
        adjustment_bsale_document_id: 7001,
        adjustment_code_sii: '61',
        adjustment_folio: '12',
        adjustment_emission_date: '2026-11-22',
        adjustment_issuer_rut_normalized: '761234567',
        target_document_id: 'doc-700',
        target_bsale_document_id: 700,
        target_document_type: '33',
        target_document_folio: '700',
        evidence_status: 'VERIFIED_TAX_REFERENCE',
        source_row: null,
        source_file: null,
        source_observation: null,
        adjustment_amount_clp: 20000,
        allocation_amount_clp: null,
      },
    ],
  })

  const fb = view.financialByKey[entry.reconciliationKey].financialBalance
  assert.equal(fb.initialBalanceClp, 90000)
  assert.equal(fb.modulePaidAmountClp, 30000)
  assert.equal(fb.currentBalanceClp, 60000)
  assert.equal(fb.creditNoteAmountClp, 20000)
  assert.equal(view.financialByKey[entry.reconciliationKey].linkedAdjustments.length, 1)
})

test('4. Programación de pagos: independiente de estado financiero, sigue en Por pagar y en Programadas sin considerarse pagada', () => {
  const entry = makeEntry({
    reconciliationKey: '33:761234567:800',
    bsaleDocumentId: 800,
    documentFolio: '800',
  })
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry] },
    cxpCandidates: [{ candidate_id: 'cand-800', invoice_id: 'inv-800', issuer_rut: '761234567', document_type: '33', document_folio: '800', purchase_type: 'GOODS' }],
    cxpSummaries: [{
      id: 'inv-800',
      issuer_rut: '761234567',
      document_type: '33',
      document_folio: '800',
      validation_status: 'VALIDATED',
      issue_date: '2026-11-20',
      due_date: '2026-12-20',
      net_amount: 84034,
      tax_amount: 15966,
      total_amount: 100000,
      credit_note_amount_clp: 0,
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      discrepancy_status: 'NONE',
      validated_at: '2026-11-21T00:00:00Z',
    }],
    cxpDueDates: [],
    paymentSchedules: [
      { id: 'sched-800', company_id: CAYLO_COMPANY_ID, bsale_document_id: 800, scheduled_payment_date: '2026-12-15', status: 'ACTIVE' },
    ],
  })

  const overlay = view.financialByKey[entry.reconciliationKey]
  assert.equal(resolveFinancialInboxGroup(overlay), 'CONFIRMED_DEBT')
  assert.equal(resolveInboxFinancialStatus(overlay).label, 'Pendiente')
  assert.equal(getDisplayPendingBalanceClp(overlay), 100000)
  assert.equal(overlay.paymentSchedule.isScheduledActive, true)

  const counts = summarizeFinancialInboxGroups([entry], view.financialByKey)
  assert.equal(counts.confirmedDebtCount, 1)
  assert.equal(counts.confirmedDebtTotalClp, 100000)
  assert.equal(counts.scheduledCount, 1)
  assert.equal(counts.scheduledTotalClp, 100000)
  assert.equal(counts.paidCount, 0)

  const inToPay = filterAndPaginateBsaleInvoices([entry], { financialPrimaryFilter: 'TO_PAY', financialByKey: view.financialByKey })
  const inScheduled = filterAndPaginateBsaleInvoices([entry], { financialPrimaryFilter: 'SCHEDULED', financialByKey: view.financialByKey })
  const inPaid = filterAndPaginateBsaleInvoices([entry], { financialPrimaryFilter: 'PAID', financialByKey: view.financialByKey })
  assert.equal(inToPay.totalItems, 1)
  assert.equal(inScheduled.totalItems, 1)
  assert.equal(inPaid.totalItems, 0)
})
