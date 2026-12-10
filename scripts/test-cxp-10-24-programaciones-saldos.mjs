import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { computeInvoiceFinancialBreakdown } from '../src/modules/cuentas-por-pagar/payment-service.ts'

const migration = await readFile(new URL('../supabase/migrations/20261209180000_cxp_nc_nd_schedules_overpayments.sql', import.meta.url), 'utf8')
const applicationMigration = await readFile(new URL('../supabase/migrations/20261209170000_cxp_tributary_financial_application.sql', import.meta.url), 'utf8')
const versioningMigration = await readFile(new URL('../supabase/migrations/20261209190000_cxp_10_24_1_sql_versioning.sql', import.meta.url), 'utf8')
const reversalFunction = versioningMigration.slice(versioningMigration.indexOf('CREATE OR REPLACE FUNCTION public.cxp_reverse_invoice_payment'))

test('NC con pagos previos conserva pagos y expone saldo a favor', () => {
  const result = computeInvoiceFinancialBreakdown({
    totalAmount: 1_000_000,
    creditNoteAmountClp: 300_000,
    priorPaymentStatus: 'NO_PRIOR_PAYMENTS',
    modulePaidAmount: 800_000,
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.data.currentBalanceClp, 0)
    assert.equal(result.data.creditBalanceClp, 100_000)
    assert.equal(result.data.totalPaidAmountClp, 800_000)
    assert.equal(result.data.canRegisterPayment, false)
  }
})

test('NC y ND usan el saldo neto actualizado sin compensar pagos históricos', () => {
  const result = computeInvoiceFinancialBreakdown({
    totalAmount: 1_000_000,
    creditNoteAmountClp: 100_000,
    debitNoteAmountClp: 50_000,
    priorPaymentStatus: 'PARTIAL_PRIOR_PAYMENTS',
    historicalInitialBalance: 700_000,
    modulePaidAmount: 100_000,
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.data.priorPaidAmountClp, 300_000)
    assert.equal(result.data.currentBalanceClp, 550_000)
    assert.equal(result.data.creditBalanceClp, 0)
  }
})

test('el SQL bloquea sobrepagos, reduce solo NC y conserva trazabilidad', () => {
  assert.match(migration, /CREATE TRIGGER invoice_payments_guard_balance/)
  assert.match(migration, /FOR UPDATE/)
  assert.match(migration, /reduce_payment_schedules_to_balance/)
  assert.match(migration, /ORDER BY s\.scheduled_payment_date ASC/)
  assert.match(applicationMigration, /IF v_type = 'CREDIT_NOTE' THEN[\s\S]*reduce_payment_schedules_to_balance/)
  assert.doesNotMatch(applicationMigration, /IF v_type = 'DEBIT_NOTE' THEN[\s\S]*reduce_payment_schedules_to_balance/)
  assert.match(migration, /payment_schedule_balance_adjustments/)
  assert.match(migration, /credit_balance_clp/)
  assert.match(applicationMigration, /SKIPPED_HISTORICAL_EXCEL/)
  assert.match(migration, /v_excel_paid boolean/)
  assert.match(migration, /historical_paid_excel_records/)
  assert.doesNotMatch(applicationMigration, /v_invoice\.prior_payment_status = 'PARTIAL_PRIOR_PAYMENTS'[\s\S]*BLOCKED_PRIOR_BALANCE/)
  assert.ok(applicationMigration.indexOf('INSERT INTO cuentas_por_pagar.tributary_adjustment_capabilities') < applicationMigration.indexOf('DELETE FROM cuentas_por_pagar.tributary_adjustment_capabilities'))
  for (const sql of [versioningMigration, reversalFunction]) {
    const bsaleLock = sql.indexOf("'cxp:sched:bsale:'")
    const rutLock = sql.indexOf("'cxp:'")
    const invoiceLock = sql.indexOf("'cxp:sched:inv:'")
    assert.ok(bsaleLock >= 0 && rutLock > bsaleLock && invoiceLock > rutLock)
  }
  assert.match(versioningMigration, /CREATE OR REPLACE FUNCTION cuentas_por_pagar\.resolve_schedulable_obligation/)
  assert.match(versioningMigration, /CREATE OR REPLACE FUNCTION public\.cxp_reverse_invoice_payment/)
})
