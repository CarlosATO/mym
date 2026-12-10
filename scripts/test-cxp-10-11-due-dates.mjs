import assert from 'node:assert/strict'
import fs from 'node:fs'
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

function makeMarbenEntry(overrides = {}) {
  return {
    reconciliationKey: 'bsale:900164860',
    category: 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL',
    receptionStatus: 'NO_RECEIPT',
    isHistoricalPreErpReceipts: false,
    hasAdministrativeServiceReception: false,
    bsaleDocumentId: 900164860,
    bsaleSupplierId: null,
    bodegaSupplierId: null,
    supplierId: '11111111-1111-4111-8111-111111111111',
    issuerRutNormalized: '761006878',
    codeSii: '33',
    documentFolio: '164860',
    bsaleSupplierName: 'SOCIEDAD COMERCIAL MARBEN PETS LIMITADA',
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
      siiTotalAmountClp: 959051,
      siiSpecificTaxAmount: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      hasSubPesoRoundingOnly: false,
    },
    dates: {
      siiEmissionDate: '2026-12-07',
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

test('CxP-10.11: due_date NULL tras regularización muestra vencimiento referencial y no infla deuda atrasada; due_date explícito igual a emisión se conserva como confirmado', () => {
  const entry = makeMarbenEntry()
  // Caso A: regularizada (due_date = null) -> usa referencial SUPPLIER, no entra en atrasada
  const viewRegularized = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry], bodegaIncidents: [] },
    cxpSummaries: [
      {
        id: '09f4c85a-0740-4071-b42a-c97a9b68e426',
        supplier_id: entry.supplierId,
        issuer_rut: entry.issuerRutNormalized,
        document_type: '33',
        document_folio: '164860',
        issue_date: '2026-12-07',
        due_date: null,
        total_amount: 959051,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-09T12:00:00Z',
        source_bsale_document_id: 900164860,
      },
    ],
    suppliers: [
      {
        id: entry.supplierId,
        rut: '76100687-8',
        rut_normalized: '761006878',
        credit_days: 29,
        payment_terms: '29 días',
      },
    ],
  })

  const overlayReg = viewRegularized.financialByKey[entry.reconciliationKey]
  assert.equal(overlayReg.dueDateInfo.source, 'SUPPLIER')
  assert.equal(overlayReg.dueDateInfo.dueDate, '2027-01-05')

  const summaryReg = summarizeFinancialInboxGroups([entry], viewRegularized.financialByKey, '2026-12-09')
  assert.equal(summaryReg.recognizedDebtTotalClp, 959051)
  assert.equal(summaryReg.overdueDebtTotalClp, 0)
  assert.equal(summaryReg.overdueDebtCount, 0)

  // Caso B: due_date explícito igual a fecha de emisión -> se conserva como SAVED confirmado
  const viewExplicitSame = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry], bodegaIncidents: [] },
    cxpSummaries: [
      {
        id: '09f4c85a-0740-4071-b42a-c97a9b68e426',
        supplier_id: entry.supplierId,
        issuer_rut: entry.issuerRutNormalized,
        document_type: '33',
        document_folio: '164860',
        issue_date: '2026-12-07',
        due_date: '2026-12-07',
        total_amount: 959051,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-09T12:00:00Z',
        source_bsale_document_id: 900164860,
      },
    ],
  })
  const overlayExplicit = viewExplicitSame.financialByKey[entry.reconciliationKey]
  assert.equal(overlayExplicit.dueDateInfo.source, 'SAVED')
  assert.equal(overlayExplicit.dueDateInfo.dueDate, '2026-12-07')
})

test('CxP-10.11: vencimiento referencial pasado no entra en deuda atrasada; solo vencimiento confirmado SAVED/MANUAL', () => {
  const refEntry = makeMarbenEntry({
    reconciliationKey: 'bsale:900200001',
    bsaleDocumentId: 900200001,
    documentFolio: '200001',
    dates: {
      siiEmissionDate: '2026-11-01',
      siiExpirationDate: null,
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
    },
  })
  const confirmedOverdueEntry = makeMarbenEntry({
    reconciliationKey: 'bsale:900200002',
    bsaleDocumentId: 900200002,
    documentFolio: '200002',
    monetary: {
      status: 'NO_RECEIPT',
      siiTotalAmountClp: 300000,
      siiSpecificTaxAmount: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      hasSubPesoRoundingOnly: false,
    },
  })

  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [refEntry, confirmedOverdueEntry], bodegaIncidents: [] },
    cxpSummaries: [
      {
        id: 'inv-ref',
        supplier_id: refEntry.supplierId,
        issuer_rut: refEntry.issuerRutNormalized,
        document_type: '33',
        document_folio: '200001',
        issue_date: '2026-11-01',
        due_date: null,
        total_amount: 959051,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-01T10:00:00Z',
        source_bsale_document_id: 900200001,
      },
      {
        id: 'inv-confirmed',
        supplier_id: confirmedOverdueEntry.supplierId,
        issuer_rut: confirmedOverdueEntry.issuerRutNormalized,
        document_type: '33',
        document_folio: '200002',
        issue_date: '2026-11-01',
        due_date: '2026-12-01', // confirmado posterior a emisión y anterior a hoy
        total_amount: 300000,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-01T10:00:00Z',
        source_bsale_document_id: 900200002,
      },
    ],
    suppliers: [
      {
        id: refEntry.supplierId,
        rut: '76100687-8',
        rut_normalized: '761006878',
        credit_days: 15, // referencial 2026-11-16 (< hoy), pero NO confirmado
        payment_terms: '15 días',
      },
    ],
  })

  const summary = summarizeFinancialInboxGroups(
    [refEntry, confirmedOverdueEntry],
    view.financialByKey,
    '2026-12-09',
  )
  assert.equal(summary.overdueDebtTotalClp, 300000)
  assert.equal(summary.overdueDebtCount, 1)
})

test('CxP-10.11: migración SQL local no usa emission_date como fallback de due_date y preserva expiración explícita', () => {
  const sql = fs.readFileSync(
    path.resolve(
      'supabase/migrations/20261209110000_cxp_fix_due_date_no_emission_fallback.sql',
    ),
    'utf8',
  )
  assert.ok(sql.includes('is_audited_due_only(OLD, NEW)'))
  assert.ok(sql.includes('invoices_validated_complete_chk'))
  assert.ok(sql.includes('ELSE NULL'))
  assert.ok(!sql.includes('ELSE NULL\n        END,\n        v_doc.emission_date'))
})
