import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`)
      if (fs.existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context)
    }
    return nextResolve(specifier, context)
  },
})
const {
  applyDirectExpenseToCounts,
  buildDirectExpenseReconciliationItem,
} = await import('../src/modules/cuentas-por-pagar/direct-expense-utils.ts')

const ROOT = process.cwd()
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('CxP-07 SQL migration preserves existing contracts and supports direct expenses', () => {
  const sql = read(
    'supabase/migrations/20261207130000_cxp_direct_expense_obligations.sql',
  )
  assert.match(sql, /ADD COLUMN IF NOT EXISTS is_direct_expense boolean NOT NULL DEFAULT false/)
  assert.match(sql, /ALTER COLUMN document_folio DROP NOT NULL/)
  assert.match(
    sql,
    /\(document_folio IS NULL AND is_direct_expense = true AND document_type = 'SIN_DOCUMENTO'\)[\s\S]*?OR \(document_folio IS NOT NULL AND document_folio ~ '\^\(0\|\[1-9\]\[0-9\]\*\)\$'\)/,
  )
  assert.match(sql, /invoices_company_direct_expense_op_uidx/)
  assert.match(sql, /hashtextextended\('cxp:' \|\| v_rut \|\| ':' \|\| v_folio, 0\)/)
  assert.match(sql, /p_confirm_unpaid IS DISTINCT FROM TRUE/)
  assert.match(
    sql,
    /CREATE OR REPLACE FUNCTION public\.cxp_create_direct_expense\(/,
  )
  assert.match(
    sql,
    /REVOKE ALL ON FUNCTION public\.cxp_create_direct_expense\(.*\) FROM PUBLIC, anon, service_role;/,
  )
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.cxp_create_direct_expense\(.*\) TO authenticated;/,
  )
  assert.match(sql, /integraciones\.bsale_third_party_documents/)
  assert.match(sql, /historical_paid_excel_records[\s\S]*?historical_pending_excel_records/)
  assert.match(sql, /'NO_PRIOR_PAYMENTS'/)
  assert.match(sql, /v_is_auto_ctx/)
})

test('Direct expense overlay maps open, partial, and paid balances for Por pagar and Pagadas', () => {
  const baseRow = {
    id: '99999999-9999-9999-9999-999999999991',
    company_id: 'd1000000-0000-0000-0000-000000000001',
    supplier_id: '33333333-3333-3333-3333-333333333331',
    issuer_rut: '761234567',
    document_type: 'SIN_DOCUMENTO',
    document_folio: null,
    issue_date: '2026-12-07',
    due_date: '2026-12-20',
    total_amount: 150000,
    validation_status: 'VALIDATED',
    service_description: 'Arriendo bodega diciembre',
    expense_category: 'ARRIENDO',
    expense_notes: 'Sin factura electrónica',
    attachment_storage_path: null,
    validated_at: '2026-12-07T12:00:00Z',
  }

  const openItem = buildDirectExpenseReconciliationItem({
    row: baseRow,
    supplierName: 'Inmobiliaria Sur',
  })
  assert.equal(openItem.entry.documentFolio, null)
  assert.equal(openItem.overlay.financialBalance.accreditationStatus, 'ACCREDITED_OPEN_BALANCE')
  assert.equal(openItem.overlay.financialBalance.currentBalanceClp, 150000)
  assert.equal(openItem.overlay.paymentBlock.canRegisterPayment, true)

  const partialItem = buildDirectExpenseReconciliationItem({
    row: baseRow,
    supplierName: 'Inmobiliaria Sur',
    paymentsHistory: {
      invoice_id: baseRow.id,
      company_id: baseRow.company_id,
      validation_status: 'VALIDATED',
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      total_amount: 150000,
      credit_note_amount_clp: 0,
      debit_note_amount_clp: 0,
      net_payable_amount: 150000,
      initial_balance: 150000,
      prior_paid_amount: 0,
      module_paid_amount: 50000,
      total_paid_amount: 50000,
      current_balance: 100000,
      is_fully_paid: false,
      can_register_payment: true,
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      payments: [
        {
          id: 'p1',
          invoice_id: baseRow.id,
          company_id: baseRow.company_id,
          payment_date: '2026-12-07',
          amount: 50000,
          operation_id: 'op1',
          reference: 'TRF-1',
          created_at: '2026-12-07T12:00:00Z',
          created_by: 'u1',
          created_by_name: 'Admin',
          is_reversed: false,
          reversal: null,
        },
      ],
    },
  })
  assert.equal(partialItem.overlay.financialBalance.accreditationStatus, 'ACCREDITED_PARTIAL_BALANCE')
  assert.equal(partialItem.overlay.financialBalance.currentBalanceClp, 100000)

  const paidItem = buildDirectExpenseReconciliationItem({
    row: baseRow,
    supplierName: 'Inmobiliaria Sur',
    paymentsHistory: {
      invoice_id: baseRow.id,
      company_id: baseRow.company_id,
      validation_status: 'VALIDATED',
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      total_amount: 150000,
      credit_note_amount_clp: 0,
      debit_note_amount_clp: 0,
      net_payable_amount: 150000,
      initial_balance: 150000,
      prior_paid_amount: 0,
      module_paid_amount: 150000,
      total_paid_amount: 150000,
      current_balance: 0,
      is_fully_paid: true,
      can_register_payment: false,
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      payments: [],
    },
  })
  assert.equal(paidItem.overlay.financialBalance.accreditationStatus, 'ACCREDITED_PAID')
  assert.equal(paidItem.overlay.financialBalance.isFullyPaid, true)
  assert.equal(paidItem.overlay.paymentBlock.canRegisterPayment, false)

  const counts = {
    totalEvaluatedInvoices: 0,
    accreditedBalanceInvoicesCount: 0,
    accreditedFullyPaidCount: 0,
    historicalExcelPaidCount: 0,
    historicalExcelInformedDateCount: 0,
    historicalExcelAssumedDateCount: 0,
    historicalExcelPendingCount: 0,
    historicalExcelPendingTotalClp: 0,
    accreditedPartialBalanceCount: 0,
    accreditedOpenBalanceCount: 0,
    unaccreditedHistoricalPaymentCount: 0,
    blockedByMonetaryOrDocumentaryDiscrepancyCount: 0,
    withEffectiveDueDateCount: 0,
    dueDateBySource: {
      SAVED: 0,
      MANUAL: 0,
      PURCHASE_ORDER: 0,
      SUPPLIER: 0,
      UNRESOLVED: 0,
    },
  }
  applyDirectExpenseToCounts(counts, openItem.overlay)
  assert.equal(counts.totalEvaluatedInvoices, 1)
  assert.equal(counts.accreditedOpenBalanceCount, 1)
})

test('UI and server action wire simplified direct expense entry with single Pending/Paid submit', () => {
  const actions = read('src/app/actions/cuentas-por-pagar.ts')
  const modal = read('src/modules/cuentas-por-pagar/direct-expense-modal.tsx')
  const form = read('src/modules/cuentas-por-pagar/service-invoice-form.tsx')
  const inbox = read('src/modules/cuentas-por-pagar/invoice-inbox.tsx')

  assert.match(actions, /export async function createDirectExpense\(/)
  assert.match(actions, /cxp_create_direct_expense/)
  assert.match(actions, /alreadyRenderedInvoiceIds\.has\(raw\.id\)/)
  assert.match(modal, /DirectExpenseEntryForm/)
  assert.doesNotMatch(modal, /QuickSupplierModal/)
  assert.doesNotMatch(modal, /InvoicePaymentForm/)
  assert.match(form, /DirectExpenseEntryForm/)
  assert.match(form, /DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS/)
  assert.match(form, /createDirectExpense\(formData\)/)
  assert.doesNotMatch(form, /QuickSupplierModal/)
  assert.match(inbox, /Nuevo gasto/)
  assert.match(inbox, /DirectExpenseModal/)
})
