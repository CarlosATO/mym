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

const { buildDirectExpenseReconciliationItem } = await import(
  '../src/modules/cuentas-por-pagar/direct-expense-utils.ts'
)
const {
  buildDocumentaryAlertsForEntry,
  extractCombinedInboxEntriesFromReport,
  resolveMonetaryReconciliationBadge,
  resolveOperationalInboxTab,
  resolvePhysicalReceptionBadge,
  summarizeFinancialInboxGroups,
} = await import(
  '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
)

const ROOT = process.cwd()
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const CAYLO = 'd1000000-0000-0000-0000-000000000001'
const TODAY = '2026-12-17'
const PAID_ID = 'd7080043-342e-49d2-b56a-b70628913f97'
const PENDING_ID = 'a7080043-342e-49d2-b56a-b70628913f98'

function makePaidHistory(invoiceId, totalAmount) {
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
        payment_date: '2026-12-17',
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

function buildRealCaseFixtures() {
  const paidRow = {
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
    row: paidRow,
    supplierName: null,
    paymentsHistory: makePaidHistory(PAID_ID, 13500),
  })

  const pendingRow = {
    ...paidRow,
    id: PENDING_ID,
    issue_date: '2026-12-01',
    due_date: '2026-12-01',
    total_amount: 40000,
    service_description: 'Movilización equipo bodega',
    beneficiary_name: 'Juan Pérez',
    attachment_storage_path: null,
  }
  const pending = buildDirectExpenseReconciliationItem({
    row: pendingRow,
    supplierName: null,
    paymentSchedules: [
      {
        id: 'sched-pending-1',
        company_id: CAYLO,
        invoice_id: PENDING_ID,
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-20',
        scheduled_amount: 40000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
    ],
  })

  return { paid, pending }
}

test('CXP-GD-05 indicadores: el gasto directo pagado no incrementa deuda total, vencida ni programada', () => {
  const { paid, pending } = buildRealCaseFixtures()

  const paidKey = paid.entry.reconciliationKey
  const pendingKey = pending.entry.reconciliationKey
  const paidOnly = summarizeFinancialInboxGroups(
    [paid.entry],
    { [paidKey]: paid.overlay },
    TODAY,
  )
  assert.equal(resolveOperationalInboxTab(paid.entry, paid.overlay), 'PAID')
  assert.equal(paidOnly.totalInvoices, 1)
  assert.equal(paidOnly.paidCount, 1)
  assert.equal(paidOnly.paidTotalClp, 13500)
  assert.equal(paidOnly.toPayCount, 0)
  assert.equal(paidOnly.recognizedDebtCount, 0)
  assert.equal(paidOnly.recognizedDebtTotalClp, 0)
  assert.equal(paidOnly.overdueDebtCount, 0)
  assert.equal(paidOnly.overdueDebtTotalClp, 0)
  assert.equal(paidOnly.scheduledCount, 0)
  assert.equal(paidOnly.scheduledAmountTotalClp, 0)

  const pendingOnly = summarizeFinancialInboxGroups(
    [pending.entry],
    { [pendingKey]: pending.overlay },
    TODAY,
  )
  assert.equal(resolveOperationalInboxTab(pending.entry, pending.overlay), 'SCHEDULED')
  assert.equal(pendingOnly.recognizedDebtTotalClp, 40000)
  assert.equal(pendingOnly.overdueDebtTotalClp, 40000)
  assert.equal(pendingOnly.scheduledCount, 1)
  assert.equal(pendingOnly.scheduledAmountTotalClp, 40000)

  const combined = summarizeFinancialInboxGroups(
    [pending.entry, paid.entry],
    { [pendingKey]: pending.overlay, [paidKey]: paid.overlay },
    TODAY,
  )
  assert.equal(combined.totalInvoices, 2)
  assert.equal(combined.paidCount, 1)
  assert.equal(combined.paidTotalClp, 13500)
  assert.equal(combined.recognizedDebtTotalClp, pendingOnly.recognizedDebtTotalClp)
  assert.equal(combined.overdueDebtTotalClp, pendingOnly.overdueDebtTotalClp)
  assert.equal(combined.scheduledAmountTotalClp, pendingOnly.scheduledAmountTotalClp)
  assert.equal(combined.recognizedDebtCount, pendingOnly.recognizedDebtCount)
})

test('CXP-GD-05 etiquetas: gasto directo pagado se muestra una vez como gasto pagado, sin folio SII ni proveedor inventado', () => {
  const { paid } = buildRealCaseFixtures()
  const entry = paid.entry
  assert.equal(entry.documentFolio, null)
  assert.equal(entry.supplierId, null)
  assert.equal(entry.issuerRutNormalized, null)
  assert.equal(entry.bsaleSupplierName, 'Gasto directo')
  assert.equal(entry.directExpense?.concept, 'Pasajes de bus don Matias')
  assert.equal(entry.directExpense?.documentType, 'SIN_DOCUMENTO')
  assert.equal(entry.directExpense?.beneficiaryName, null)
  assert.equal(resolveMonetaryReconciliationBadge(entry).label, 'No aplica')
  assert.equal(resolvePhysicalReceptionBadge(entry).label, 'No aplica')
  assert.deepEqual(buildDocumentaryAlertsForEntry(entry), [])

  const combined = extractCombinedInboxEntriesFromReport({
    entries: [entry, entry],
  })
  assert.equal(combined.length, 1)
  assert.equal(combined[0].reconciliationKey, entry.reconciliationKey)

  const summary = summarizeFinancialInboxGroups(
    combined,
    { [entry.reconciliationKey]: paid.overlay },
    TODAY,
  )
  assert.equal(summary.paidCount, 1)
  assert.equal(summary.paidTotalClp, 13500)
  assert.equal(summary.recognizedDebtTotalClp, 0)
  assert.equal(summary.overdueDebtTotalClp, 0)
  assert.equal(summary.scheduledAmountTotalClp, 0)
})

test('CXP-GD-05 presentación: el panel de detalle de gasto directo no lo rotula como factura SII ni como respaldo Bodega', () => {
  const detailPanel = read(
    'src/modules/cuentas-por-pagar/bsale-reconciliation-detail-panel.tsx',
  )
  const viewModel = read(
    'src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts',
  )
  const inbox = read('src/modules/cuentas-por-pagar/invoice-inbox.tsx')

  assert.match(
    detailPanel,
    /const folioTitle = entry\.directExpense[\s\S]*?'Sin folio'[\s\S]*?: entry\.documentFolio/,
  )
  assert.match(
    detailPanel,
    /\{entry\.directExpense \? 'Emisión:' : 'Emisión SII:'\}/,
  )
  assert.match(
    detailPanel,
    /title=\{entry\.directExpense \? 'Datos del gasto directo' : 'Documento tributario'\}/,
  )
  assert.match(detailPanel, /entry\.hasBodegaAttachment && entry\.directExpense/)
  assert.match(detailPanel, /entry\.hasBodegaAttachment && !entry\.directExpense/)
  assert.match(detailPanel, /Comprobante adjunto registrado en CxP/)
  assert.match(viewModel, /Gasto directo sin documento SII ni cruce con Bodega/)
  assert.match(viewModel, /Gasto directo sin recepción en Bodega/)

  assert.match(inbox, /registros CxP/)
  assert.match(inbox, /Emitidas por SII/)
  assert.doesNotMatch(inbox, /facturas SII 33\/34/)
})
