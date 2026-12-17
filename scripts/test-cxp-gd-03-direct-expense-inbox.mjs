import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { registerHooks } from 'node:module'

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

const {
  buildDirectExpenseReconciliationItem,
  buildDirectExpenseRowFromInvoiceDetail,
} = await import('../src/modules/cuentas-por-pagar/direct-expense-utils.ts')
const { buildBsaleBodegaFinancialReconciliationView } = await import(
  '../src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'
)
const {
  extractCombinedInboxEntriesFromReport,
  filterAndPaginateBsaleInvoices,
  resolveOperationalInboxTab,
  summarizeFinancialInboxGroups,
} = await import(
  '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
)

const ROOT = process.cwd()
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const CAYLO = 'd1000000-0000-0000-0000-000000000001'
const PAID_ID = 'd7080043-342e-49d2-b56a-b70628913f97'
const PENDING_ID = 'a7080043-342e-49d2-b56a-b70628913f98'

function makePaymentsHistory(invoiceId, totalAmount, paymentDate = '2026-12-17') {
  return {
    invoice_id: invoiceId,
    company_id: CAYLO,
    validation_status: 'VALIDATED',
    prior_payment_status: 'NO_PRIOR_PAYMENTS',
    total_amount: totalAmount,
    credit_note_amount_clp: 0,
    debit_note_amount_clp: 0,
    net_payable_amount: totalAmount,
    initial_balance: totalAmount,
    prior_paid_amount: 0,
    module_paid_amount: totalAmount,
    total_paid_amount: totalAmount,
    current_balance: 0,
    payment_count: 1,
    reversed_payment_count: 0,
    reversed_amount: 0,
    is_fully_paid: true,
    can_register_payment: false,
    historical_initial_balance: null,
    historical_balance_cutoff_date: null,
    payments: [
      {
        id: `pay-${invoiceId}`,
        invoice_id: invoiceId,
        company_id: CAYLO,
        payment_date: paymentDate,
        amount: totalAmount,
        reference: null,
        operation_id: `op-${invoiceId}`,
        created_at: '2026-12-17T14:03:16.198959+00:00',
        created_by: 'u1',
        created_by_name: 'Admin',
        is_reversed: false,
        reversal: null,
      },
    ],
  }
}

function makeSiiEntry(bsaleId, folio, rut, supplierName, amount) {
  return {
    reconciliationKey: `bsale:${bsaleId}`,
    category: 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL',
    companyId: CAYLO,
    receptionStatus: 'NO_RECEIPT',
    isHistoricalPreErpReceipts: false,
    hasAdministrativeServiceReception: false,
    bsaleDocumentId: bsaleId,
    supplierId: `sup-${rut}`,
    issuerRutNormalized: rut,
    bsaleSupplierName: supplierName,
    bodegaSupplierName: null,
    documentFolio: folio,
    codeSii: '33',
    siiStatus: ['ERM'],
    bodegaDocumentType: null,
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    purchaseOrderCount: 0,
    purchaseOrderReceiptStatuses: [],
    receipts: [],
    receiptCount: 0,
    hasCrossSupplierFolioCollision: false,
    collidingSupplierRuts: [],
    ambiguityReason: null,
    dates: {
      siiEmissionDate: '2026-12-10',
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
      maxReceptionLagDays: null,
      receivedAfterSiiEmission: false,
    },
    monetary: {
      status: 'UNCOMPARABLE',
      siiExemptAmount: null,
      siiNetAmount: null,
      siiTaxAmount: null,
      siiSpecificTaxAmount: null,
      siiTotalAmountClp: amount,
      receivedNetAmountExact: null,
      receivedTaxAmountExact: null,
      receivedGrossAmountExact: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      absDifferenceClp: null,
      differenceExact: null,
      hasSubPesoRoundingOnly: false,
    },
    directExpense: null,
  }
}

function buildFixtures() {
  const actualCaseRow = {
    id: PAID_ID,
    company_id: CAYLO,
    supplier_id: null,
    issuer_rut: null,
    beneficiary_name: null,
    document_type: 'SIN_DOCUMENTO',
    document_folio: null,
    issue_date: '2026-12-16',
    due_date: null,
    total_amount: 13500,
    validation_status: 'VALIDATED',
    service_description: 'Pasajes de bus don Matias',
    expense_category: 'OTROS',
    expense_notes: 'Viaje a Santiago para compra de motor.',
    attachment_storage_path: 'direct-expense-attachment',
    validated_at: '2026-12-17T14:03:16.198959+00:00',
  }
  const paid = buildDirectExpenseReconciliationItem({
    row: actualCaseRow,
    supplierName: null,
    paymentsHistory: makePaymentsHistory(PAID_ID, 13500),
  })

  const pendingRow = {
    ...actualCaseRow,
    id: PENDING_ID,
    issue_date: '2026-12-17',
    due_date: '2026-12-31',
    total_amount: 40000,
    service_description: 'Movilización equipo bodega',
    beneficiary_name: 'Juan Pérez',
    attachment_storage_path: null,
  }
  const pending = buildDirectExpenseReconciliationItem({
    row: pendingRow,
    supplierName: null,
  })

  const siiPending = makeSiiEntry(9101, '5246', '777958798', 'DISTRIBUIDORA MERCOSUR SPA', 100000)
  const siiReport = {
    companyId: CAYLO,
    entries: [siiPending],
    totalEntries: 1,
    counts: {
      totalBsaleInvoices: 1,
      totalBsaleInvoices33: 1,
      totalBsaleInvoices34: 0,
      deferredBsaleNotesTotal: 0,
      deferredBsaleCreditNotes61: 0,
      deferredBsaleDebitNotes56: 0,
      totalRawReceiptsRead: 0,
      excludedNonWarehouseOrServiceReceiptsCount: 0,
      eligibleWarehouseReceiptsCount: 0,
      eligibleWarehouseFaReceiptsCount: 0,
      eligibleWarehouseGdReceiptsCount: 0,
      consolidatedWarehouseFaGroupsCount: 0,
      matchedInvoicesCount: 0,
      matchedMultiReceiptInvoicesCount: 0,
      matchedMultiPurchaseOrderInvoicesCount: 0,
      monetaryExactMatchCount: 0,
      monetaryAmountDifferenceCount: 0,
      receptionCompleteCount: 0,
      receptionPartialCount: 0,
      receptionNoReceiptCount: 1,
      receptionPendingDocumentLinkCount: 0,
      byCategory: {},
      bsaleInvoicesWithoutReceiptTotal: 1,
      bsaleInvoicesWithoutReceiptHistoricalCount: 0,
      bsaleInvoicesWithoutReceiptOperationalCount: 1,
      receiptsWithoutBsaleInvoiceCount: 0,
      gdReceiptsWithoutLinkedInvoiceCount: 0,
      ambiguousDocumentIdentityCount: 0,
      crossSupplierAmbiguousFoliosCount: 0,
      matchedWithDocumentDateMismatchCount: 0,
      matchedWithInconsistentReceiptDatesCount: 0,
      matchedReceivedAfterSiiEmissionCount: 0,
    },
    generatedAt: '2026-12-17T12:00:00Z',
  }
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: siiReport,
    cxpSummaries: [
      {
        id: 'inv-sii-pending',
        supplier_id: 'sup-777958798',
        issuer_rut: '777958798',
        document_type: 'FA',
        document_folio: '5246',
        issue_date: '2026-12-10',
        due_date: '2026-12-30',
        total_amount: 100000,
        credit_note_amount_clp: 0,
        imbalance_amount_clp: 0,
        net_amount: null,
        tax_amount: null,
        validation_status: 'VALIDATED',
        origin: 'RECEIPT',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-11T10:00:00Z',
      },
    ],
  })
  const reportWithDirect = {
    ...siiReport,
    entries: [siiPending, pending.entry, paid.entry],
    totalEntries: 3,
  }
  const combinedEntries = extractCombinedInboxEntriesFromReport(reportWithDirect)
  const financialByKey = {
    ...view.financialByKey,
    [pending.entry.reconciliationKey]: pending.overlay,
    [paid.entry.reconciliationKey]: paid.overlay,
  }
  return { paid, pending, siiPending, reportWithDirect, combinedEntries, financialByKey }
}

test('CXP-GD-03 contrato de lectura: gasto directo real de $13.500 pagado queda saldo $0 y sin proveedor/folio inventados', () => {
  const detail = {
    invoice: {
      id: PAID_ID,
      company_id: CAYLO,
      supplier_id: null,
      issuer_rut: null,
      beneficiary_name: null,
      document_type: 'SIN_DOCUMENTO',
      document_folio: null,
      issue_date: '2026-12-16',
      due_date: null,
      total_amount: 13500,
      validation_status: 'VALIDATED',
      service_description: 'Pasajes de bus don Matias',
      expense_category: 'OTROS',
      expense_notes: 'Viaje a Santiago para compra de motor.',
      is_direct_expense: true,
      validated_at: '2026-12-17T14:03:16.198959+00:00',
    },
    supplier: { business_name: null, fantasy_name: null },
    documents: [{ id: PAID_ID, has_file: true }],
  }
  const built = buildDirectExpenseRowFromInvoiceDetail(detail)
  assert.ok(built)
  assert.equal(built.supplierName, null)
  assert.equal(built.row.supplier_id, null)
  assert.equal(built.row.issuer_rut, null)
  assert.equal(built.row.beneficiary_name, null)
  assert.equal(built.row.document_folio, null)
  assert.equal(built.row.service_description, 'Pasajes de bus don Matias')
  assert.equal(built.row.total_amount, 13500)
  assert.ok(built.row.attachment_storage_path)
  assert.equal(
    buildDirectExpenseRowFromInvoiceDetail({
      ...detail,
      invoice: { ...detail.invoice, is_direct_expense: false },
    }),
    null,
  )

  const paid = buildDirectExpenseReconciliationItem({
    row: built.row,
    supplierName: built.supplierName,
    paymentsHistory: makePaymentsHistory(PAID_ID, 13500),
  })
  assert.equal(paid.overlay.financialBalance.accreditationStatus, 'ACCREDITED_PAID')
  assert.equal(paid.overlay.financialBalance.currentBalanceClp, 0)
  assert.equal(paid.overlay.financialBalance.isFullyPaid, true)
  assert.equal(paid.overlay.financialBalance.totalPaidAmountClp, 13500)
  assert.equal(paid.overlay.effectivePaymentDate, '2026-12-17')
  assert.equal(
    paid.entry.directExpense?.concept,
    'Pasajes de bus don Matias',
  )
  assert.equal(paid.entry.documentFolio, null)
  assert.equal(paid.entry.supplierId, null)
  assert.equal(paid.entry.issuerRutNormalized, null)
  assert.match(paid.entry.bodegaSupplierName ?? '', /Gasto directo/)
})

test('CXP-GD-03 pendiente y pagado aparecen en Todas/Por pagar/Pagadas según saldo real sin duplicar', () => {
  const { paid, pending, combinedEntries, financialByKey, reportWithDirect } =
    buildFixtures()
  assert.equal(pending.overlay.financialBalance.accreditationStatus, 'ACCREDITED_OPEN_BALANCE')
  assert.equal(pending.overlay.financialBalance.currentBalanceClp, 40000)
  assert.equal(pending.overlay.financialBalance.isFullyPaid, false)
  assert.equal(resolveOperationalInboxTab(pending.entry, pending.overlay), 'TO_PAY')
  assert.equal(resolveOperationalInboxTab(paid.entry, paid.overlay), 'PAID')

  const reportWithDuplicate = {
    ...reportWithDirect,
    entries: [...reportWithDirect.entries, paid.entry],
  }
  const extracted = extractCombinedInboxEntriesFromReport(reportWithDuplicate)
  assert.equal(extracted.length, 3)
  assert.equal(
    extracted.filter(entry => entry.reconciliationKey === paid.entry.reconciliationKey).length,
    1,
  )
  assert.equal(combinedEntries.length, 3)

  const all = filterAndPaginateBsaleInvoices(combinedEntries, {
    financialPrimaryFilter: 'ALL',
    financialByKey,
    pageSize: 50,
  })
  assert.equal(all.totalItems, 3)
  assert.ok(all.items.some(entry => entry.reconciliationKey === pending.entry.reconciliationKey))
  assert.ok(all.items.some(entry => entry.reconciliationKey === paid.entry.reconciliationKey))

  const toPay = filterAndPaginateBsaleInvoices(combinedEntries, {
    financialPrimaryFilter: 'TO_PAY',
    financialByKey,
    pageSize: 50,
  })
  assert.deepEqual(
    toPay.items.map(entry => entry.reconciliationKey).sort(),
    [pending.entry.reconciliationKey, 'bsale:9101'].sort(),
  )

  const paidTab = filterAndPaginateBsaleInvoices(combinedEntries, {
    financialPrimaryFilter: 'PAID',
    financialByKey,
    pageSize: 50,
  })
  assert.equal(paidTab.totalItems, 1)
  assert.equal(paidTab.items[0].reconciliationKey, paid.entry.reconciliationKey)
  assert.equal(paidTab.items[0].directExpense?.concept, 'Pasajes de bus don Matias')

  // La pestaña SII no incorpora gastos directos sin documento tributario.
  const siiOnly = filterAndPaginateBsaleInvoices(combinedEntries, {
    financialPrimaryFilter: 'SII_NO_RECEIPT',
    financialByKey,
    pageSize: 50,
  })
  assert.equal(
    siiOnly.items.some(entry => entry.reconciliationKey === paid.entry.reconciliationKey),
    false,
  )
})

test('CXP-GD-03 búsqueda por descripción y beneficiario, paginación y conteos combinados', () => {
  const { pending, paid, combinedEntries, financialByKey } = buildFixtures()

  const byDescription = filterAndPaginateBsaleInvoices(combinedEntries, {
    searchQuery: 'pasajes de bus',
    financialPrimaryFilter: 'TO_PAY',
    financialByKey,
  })
  assert.equal(byDescription.totalItems, 1)
  assert.equal(byDescription.items[0].reconciliationKey, paid.entry.reconciliationKey)

  const byBeneficiary = filterAndPaginateBsaleInvoices(combinedEntries, {
    searchQuery: 'juan perez',
    financialPrimaryFilter: 'PAID',
    financialByKey,
  })
  assert.equal(byBeneficiary.totalItems, 1)
  assert.equal(byBeneficiary.items[0].reconciliationKey, pending.entry.reconciliationKey)

  const byGeneric = filterAndPaginateBsaleInvoices(combinedEntries, {
    searchQuery: 'gasto directo',
    financialPrimaryFilter: 'ALL',
    financialByKey,
  })
  assert.equal(byGeneric.totalItems, 2)

  const page1 = filterAndPaginateBsaleInvoices(combinedEntries, {
    financialPrimaryFilter: 'ALL',
    financialByKey,
    page: 1,
    pageSize: 2,
  })
  const page2 = filterAndPaginateBsaleInvoices(combinedEntries, {
    financialPrimaryFilter: 'ALL',
    financialByKey,
    page: 2,
    pageSize: 2,
  })
  assert.equal(page1.totalItems, 3)
  assert.equal(page1.totalPages, 2)
  assert.equal(page1.items.length, 2)
  assert.equal(page2.items.length, 1)
  assert.equal(page1.startIndex, 1)
  assert.equal(page2.endIndex, 3)

  const summary = summarizeFinancialInboxGroups(
    combinedEntries,
    financialByKey,
    '2026-12-17',
  )
  assert.equal(summary.totalInvoices, 3)
  assert.equal(summary.toPayCount, 2)
  assert.equal(summary.toPayTotalClp, 140000)
  assert.equal(summary.recognizedDebtTotalClp, 140000)
  assert.equal(summary.paidCount, 1)
  assert.equal(summary.paidTotalClp, 13500)
  // El gasto directo pagado no aumenta la deuda reconocida.
  assert.equal(summary.recognizedDebtTotalClp, 100000 + 40000)
})

test('CXP-GD-03 refresco focalizado: usa lectura puntual y estado local sin sync Bsale, polling ni recarga global', () => {
  const actions = read('src/app/actions/cuentas-por-pagar.ts')
  const inbox = read('src/modules/cuentas-por-pagar/invoice-inbox.tsx')
  const form = read('src/modules/cuentas-por-pagar/service-invoice-form.tsx')
  const modal = read('src/modules/cuentas-por-pagar/direct-expense-modal.tsx')
  const detail = read('src/modules/cuentas-por-pagar/bsale-reconciliation-detail-panel.tsx')

  const readStart = actions.indexOf('export async function getCxpDirectExpenseInboxEntry(')
  const readEnd = actions.indexOf(
    'export async function getCxpBsaleBodegaReconciliation(',
    readStart,
  )
  assert.ok(readStart >= 0 && readEnd > readStart)
  const readAction = actions.slice(readStart, readEnd)
  assert.match(readAction, /cxp_invoice_detail/)
  assert.match(readAction, /fetchInvoicePayments/)
  assert.match(readAction, /cxp_payment_schedules/)
  assert.match(readAction, /buildDirectExpenseRowFromInvoiceDetail/)
  assert.doesNotMatch(readAction, /syncCxpBsale|setInterval|router\.refresh|window\.location/)

  const mainStart = actions.indexOf('export async function getCxpBsaleBodegaReconciliation(')
  const mainEnd = actions.indexOf(
    'export async function getCxpBsaleDocumentSignedUrl(',
    mainStart,
  )
  const mainAction = actions.slice(mainStart, mainEnd)
  assert.match(mainAction, /buildDirectExpenseRowFromInvoiceDetail/)
  assert.match(mainAction, /alreadyRenderedInvoiceIds\.has\(raw\.id\)/)
  assert.doesNotMatch(
    mainAction,
    /\.schema\('cuentas_por_pagar'\)[\s\S]{0,200}\.from\('invoices'\)/,
  )

  assert.match(inbox, /refreshDirectExpenseEntry/)
  assert.match(inbox, /getCxpDirectExpenseInboxEntry\(invoiceId\)/)
  assert.match(inbox, /setDirectEntryOverrides/)
  assert.match(inbox, /setDirectOverlayOverrides/)
  assert.match(inbox, /extractCombinedInboxEntriesFromReport/)
  assert.doesNotMatch(
    inbox.slice(inbox.indexOf('<DirectExpenseModal'), inbox.indexOf('<DirectExpenseModal') + 400),
    /router\.refresh\(\)/,
  )
  assert.match(inbox, /onDirectExpensePaymentUpdated=\{invoiceId => \{[\s\S]*?refreshDirectExpenseEntry\(invoiceId\)/)
  assert.match(modal, /onCreated\(\{[\s\S]*?invoiceId: data\.invoiceId/)
  assert.doesNotMatch(form, /router\.refresh\(\)/)

  assert.match(
    detail,
    /if \(entry\.directExpense && onDirectExpensePaymentUpdated\)[\s\S]*?onDirectExpensePaymentUpdated\(resolvedId\)[\s\S]*?\} else \{[\s\S]*?router\.refresh\(\)/,
  )
  assert.doesNotMatch(
    form + modal,
    /syncCxpBsaleThirdPartyDocumentsAction|setInterval|window\.location\.reload/,
  )
})

test('CXP-GD-03 UI: muestra Gasto directo y descripción, Sin folio, búsqueda ampliada y etiquetas combinadas', () => {
  const inbox = read('src/modules/cuentas-por-pagar/invoice-inbox.tsx')
  assert.match(inbox, /Gasto directo/)
  assert.match(inbox, /directExpenseDescription/)
  assert.match(inbox, /Sin folio/)
  assert.match(inbox, /Buscar por descripción, beneficiario, folio, proveedor, RUT u OC/)
  assert.match(inbox, /Descripción, beneficiario, folio, proveedor, RUT, OC…/)
  assert.match(inbox, /No se encontraron obligaciones de Cuentas por Pagar con los filtros seleccionados/)
  assert.doesNotMatch(inbox, /facturas SII 33\/34/)
  assert.match(inbox, /registros CxP/)
})
