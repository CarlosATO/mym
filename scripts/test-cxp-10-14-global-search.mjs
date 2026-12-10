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
  filterAndPaginateBsaleInvoices,
  formatOperationalInboxTabLabel,
  resolveOperationalInboxTab,
  summarizeFinancialInboxGroups,
} = await import(
  '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
)

function makeEntry(bsaleId, folio, rut, supplierName, amount, overrides = {}) {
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
    bsaleSupplierName: supplierName,
    bodegaSupplierName: overrides.hasReceipt === false ? null : supplierName,
    documentFolio: folio,
    codeSii: '33',
    siiStatus: ['ERM'],
    bodegaDocumentType: overrides.hasReceipt === false ? null : 'FA',
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: overrides.ocs ?? [],
    receipts: overrides.hasReceipt === false
      ? []
      : [{ receiptId: `rcpt-${bsaleId}`, receivedAt: '2026-11-10T12:00:00Z', status: 'COMPLETED' }],
    dates: {
      siiEmissionDate: '2026-11-10',
      receiptDocumentDates: overrides.hasReceipt === false ? [] : ['2026-11-10'],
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

test('CxP-10.14: búsqueda global transversal, nombre de fantasía, sin duplicados y retorno a pestaña original', () => {
  // 1. FA 5246 (Excel pendiente / TO_PAY)
  const e5246 = makeEntry(9219, '5246', '777958798', 'DISTRIBUIDORA MERCOSUR SPA', 683557, {
    hasReceipt: false,
  })
  // 2. FA 171968 (Sin recepción / SII_NO_RECEIPT)
  const e171968 = makeEntry(9601, '171968', '761112223', 'PROVEEDOR SIN RECEPCION', 450000, {
    hasReceipt: false,
    dates: {
      siiEmissionDate: '2026-12-08',
      receiptDocumentDates: [],
      dateDifferenceDays: 0,
      hasDateDiscrepancy: false,
    },
  })
  // 3. PET PARTNERS SPA con nombre de fantasía HAGEN (Por pagar / TO_PAY)
  const ePet = makeEntry(9602, '33445', '769998881', 'PET PARTNERS SPA', 990000, {
    ocs: ['OC-2026-000999'],
  })
  // 4. Factura pagada (PAID)
  const ePaid = makeEntry(9603, '77889', '760001112', 'PROVEEDOR PAGADO', 250000)

  const siiInvoices = [e5246, e171968, ePet, ePaid, ePet] // incluye duplicado intencional para validar deduplicación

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
        id: 'inv-pet',
        supplier_id: 'sup-769998881',
        issuer_rut: '769998881',
        document_type: 'FA',
        document_folio: '33445',
        issue_date: '2026-11-10',
        due_date: '2026-12-20',
        total_amount: 990000,
        paid_amount: 0,
        pending_balance: 990000,
        validation_status: 'VALIDATED',
        financial_status: 'PENDING',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-11-11T10:00:00Z',
      },
      {
        id: 'inv-paid',
        supplier_id: 'sup-760001112',
        issuer_rut: '760001112',
        document_type: 'FA',
        document_folio: '77889',
        issue_date: '2026-11-10',
        due_date: '2026-11-20',
        total_amount: 250000,
        paid_amount: 250000,
        pending_balance: 0,
        validation_status: 'VALIDATED',
        financial_status: 'PAID',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-11-11T10:00:00Z',
      },
    ],
    cxpPaymentsByInvoiceId: {
      'inv-paid': {
        invoice_id: 'inv-paid',
        total_amount: 250000,
        initial_balance: 250000,
        prior_paid_amount: 0,
        module_paid_amount: 250000,
        total_paid_amount: 250000,
        current_balance: 0,
        payment_count: 1,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [],
      },
    },
    historicalPendingExcelMatches: [
      {
        record_id: 'hp-5246',
        batch_id: 'b-1',
        source_row: 1,
        issuer_rut_normalized: '777958798',
        document_folio: '5246',
        supplier_name: 'DISTRIBUIDORA MERCOSUR SPA',
        original_amount_clp: 683557,
        credit_note_amount_clp: 0,
        pending_balance_clp: 683557,
        declared_payment_status: 'HISTORICAL_PENDING_EXCEL',
        sii_match_status: 'EXACT',
        sii_matches: 1,
        sii_document_id: 9219,
      },
    ],
    suppliers: [
      {
        id: 'sup-769998881',
        business_name: 'PET PARTNERS SPA',
        fantasy_name: 'HAGEN',
        rut: '76.999.888-1',
        rut_normalized: '769998881',
        payment_terms: '30 días',
        credit_days: 30,
      },
    ],
  })

  const summaryBefore = summarizeFinancialInboxGroups(siiInvoices, view.financialByKey)

  // Caso 1: Buscar FA 5246 desde pestaña Pagadas (PAID)
  const r5246 = filterAndPaginateBsaleInvoices(siiInvoices, {
    searchQuery: '5246',
    financialPrimaryFilter: 'PAID',
    financialByKey: view.financialByKey,
  })
  assert.equal(r5246.totalItems, 1)
  assert.equal(r5246.items[0].documentFolio, '5246')
  assert.equal(
    formatOperationalInboxTabLabel(
      resolveOperationalInboxTab(r5246.items[0], view.financialByKey[r5246.items[0].reconciliationKey]),
    ),
    'Por pagar',
  )

  // Caso 2: Buscar FA 171968 desde Por pagar (TO_PAY)
  const r171968 = filterAndPaginateBsaleInvoices(siiInvoices, {
    searchQuery: '171968',
    financialPrimaryFilter: 'TO_PAY',
    financialByKey: view.financialByKey,
  })
  assert.equal(r171968.totalItems, 1)
  assert.equal(r171968.items[0].documentFolio, '171968')
  assert.equal(
    formatOperationalInboxTabLabel(
      resolveOperationalInboxTab(r171968.items[0], view.financialByKey[r171968.items[0].reconciliationKey]),
    ),
    'Emitidas por SII',
  )

  // Caso 3: Buscar PET PARTNERS y HAGEN (sin duplicados)
  const rPet = filterAndPaginateBsaleInvoices(siiInvoices, {
    searchQuery: 'PET PARTNERS',
    financialPrimaryFilter: 'PAID',
    financialByKey: view.financialByKey,
  })
  const rHagen = filterAndPaginateBsaleInvoices(siiInvoices, {
    searchQuery: 'HAGEN',
    financialPrimaryFilter: 'PAID',
    financialByKey: view.financialByKey,
  })
  assert.equal(rPet.totalItems, 1)
  assert.equal(rHagen.totalItems, 1)
  assert.equal(rPet.items[0].documentFolio, '33445')
  assert.equal(rHagen.items[0].documentFolio, '33445')

  // Caso 4: Folio inexistente
  const rNone = filterAndPaginateBsaleInvoices(siiInvoices, {
    searchQuery: '999999999',
    financialPrimaryFilter: 'TO_PAY',
    financialByKey: view.financialByKey,
  })
  assert.equal(rNone.totalItems, 0)

  // Caso 5: Limpiar búsqueda y recuperar pestaña original (PAID)
  const rRestoredPaid = filterAndPaginateBsaleInvoices(siiInvoices, {
    searchQuery: '',
    financialPrimaryFilter: 'PAID',
    financialByKey: view.financialByKey,
  })
  assert.equal(rRestoredPaid.totalItems, 1)
  assert.equal(rRestoredPaid.items[0].documentFolio, '77889')

  // Indicadores globales invariantes
  const summaryAfter = summarizeFinancialInboxGroups(siiInvoices, view.financialByKey)
  assert.deepEqual(summaryAfter, summaryBefore)
})
