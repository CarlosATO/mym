import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { resolvePaymentScheduleInfo } from '../src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'

const COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'

test('CxP-08: ejemplo de obligación $5.000.000 fraccionada en 3 fechas', () => {
  const result = resolvePaymentScheduleInfo({
    todayCivilDate: '2026-12-07',
    pendingBalanceClp: 5_000_000,
    isFullyPaid: false,
    schedules: [
      {
        id: 's3',
        company_id: COMPANY_ID,
        invoice_id: 'inv-1',
        bsale_document_id: 1001,
        scheduled_payment_date: '2026-12-24',
        scheduled_amount: 1_500_000,
        status: 'ACTIVE',
      },
      {
        id: 's1',
        company_id: COMPANY_ID,
        invoice_id: 'inv-1',
        bsale_document_id: 1001,
        scheduled_payment_date: '2026-12-10',
        scheduled_amount: 2_000_000,
        status: 'ACTIVE',
      },
      {
        id: 's2',
        company_id: COMPANY_ID,
        invoice_id: 'inv-1',
        bsale_document_id: 1001,
        scheduled_payment_date: '2026-12-17',
        scheduled_amount: 1_500_000,
        status: 'ACTIVE',
      },
    ],
  })

  assert.equal(result.isScheduledActive, true)
  assert.equal(result.activeCount, 3)
  assert.equal(result.scheduledPaymentDate, '2026-12-10')
  assert.equal(result.totalScheduledClp, 5_000_000)
  assert.equal(result.availableToScheduleClp, 0)
  assert.equal(result.overScheduledClp, 0)
  assert.equal(result.nextTimingStatus, 'UPCOMING')
  assert.deepEqual(
    result.items.map(i => [i.scheduledPaymentDate, i.scheduledAmountClp]),
    [
      ['2026-12-10', 2_000_000],
      ['2026-12-17', 1_500_000],
      ['2026-12-24', 1_500_000],
    ],
  )
})

test('CxP-08: clasifica atrasadas, de hoy, próximas, cumplidas y canceladas', () => {
  const result = resolvePaymentScheduleInfo({
    todayCivilDate: '2026-12-10',
    pendingBalanceClp: 4_000_000,
    isFullyPaid: false,
    schedules: [
      {
        id: 's-overdue',
        company_id: COMPANY_ID,
        invoice_id: 'inv-2',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-08',
        scheduled_amount: 500_000,
        status: 'ACTIVE',
      },
      {
        id: 's-today',
        company_id: COMPANY_ID,
        invoice_id: 'inv-2',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-10',
        scheduled_amount: 1_000_000,
        status: 'ACTIVE',
      },
      {
        id: 's-upcoming',
        company_id: COMPANY_ID,
        invoice_id: 'inv-2',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-15',
        scheduled_amount: 500_000,
        status: 'ACTIVE',
      },
      {
        id: 's-cancelled',
        company_id: COMPANY_ID,
        invoice_id: 'inv-2',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-05',
        scheduled_amount: 750_000,
        status: 'CANCELLED',
      },
    ],
  })

  assert.equal(result.hasOverdueSchedule, true)
  assert.equal(result.hasTodaySchedule, true)
  assert.equal(result.nextTimingStatus, 'OVERDUE')
  assert.equal(result.totalScheduledClp, 2_000_000)
  assert.equal(result.availableToScheduleClp, 2_000_000)
  assert.deepEqual(
    result.items.map(i => [i.id, i.timingStatus]),
    [
      ['s-cancelled', 'CANCELLED'],
      ['s-overdue', 'OVERDUE'],
      ['s-today', 'TODAY'],
      ['s-upcoming', 'UPCOMING'],
    ],
  )
})

test('CxP-08: conserva historial y marca cumplida al pagarse totalmente', () => {
  const result = resolvePaymentScheduleInfo({
    todayCivilDate: '2026-12-10',
    pendingBalanceClp: 0,
    isFullyPaid: true,
    schedules: [
      {
        id: 's-1',
        company_id: COMPANY_ID,
        invoice_id: 'inv-3',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-10',
        scheduled_amount: 1_200_000,
        status: 'ACTIVE',
      },
    ],
  })

  assert.equal(result.isScheduledActive, false)
  assert.equal(result.activeCount, 0)
  assert.equal(result.nextTimingStatus, 'FULFILLED')
  assert.equal(result.items[0]?.status, 'FULFILLED')
  assert.equal(result.items[0]?.timingStatus, 'FULFILLED')
})

test('CxP-08: detecta sobreprogramación sin ocultar cuotas cuando hay abono posterior', () => {
  const result = resolvePaymentScheduleInfo({
    todayCivilDate: '2026-12-10',
    pendingBalanceClp: 3_000_000,
    isFullyPaid: false,
    schedules: [
      {
        id: 's-1',
        company_id: COMPANY_ID,
        invoice_id: 'inv-4',
        bsale_document_id: 2002,
        scheduled_payment_date: '2026-12-12',
        scheduled_amount: 2_500_000,
        status: 'ACTIVE',
      },
      {
        id: 's-2',
        company_id: COMPANY_ID,
        invoice_id: 'inv-4',
        bsale_document_id: 2002,
        scheduled_payment_date: '2026-12-20',
        scheduled_amount: 2_500_000,
        status: 'ACTIVE',
      },
    ],
  })

  assert.equal(result.totalScheduledClp, 5_000_000)
  assert.equal(result.availableToScheduleClp, 0)
  assert.equal(result.overScheduledClp, 2_000_000)
})

test('CxP-08: migración SQL elimina bsale_document_id NOT NULL, preserva historial y valida concurrencia', () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261207140000_cxp_fractionated_payment_schedules.sql',
  )
  const sql = fs.readFileSync(migrationPath, 'utf8')
  assert.match(sql, /ALTER COLUMN bsale_document_id DROP NOT NULL/)
  assert.match(sql, /DROP CONSTRAINT IF EXISTS invoice_payment_schedules_company_bsale_unique/)
  assert.match(sql, /CHECK \(status IN \('ACTIVE', 'FULFILLED', 'CANCELLED'\)\)/)
  assert.match(sql, /CHECK \(bsale_document_id IS NOT NULL OR invoice_id IS NOT NULL\)/)
  assert.match(sql, /CHECK \(scheduled_amount > 0\)/)
  assert.match(sql, /REFERENCES cuentas_por_pagar\.invoices\(id, company_id\)\s+ON DELETE RESTRICT/)
  assert.doesNotMatch(sql, /invoices\([^)]*\)\s+ON DELETE CASCADE/)
  assert.doesNotMatch(sql, /v_historical_cutoff/)
  assert.doesNotMatch(sql, /GREATEST\(coalesce\(v_amount, 1\), 0\.01\)/)
  assert.match(sql, /REVOKE ALL ON FUNCTION cuentas_por_pagar\.resolve_schedulable_obligation/)
  assert.match(sql, /REVOKE ALL ON FUNCTION cuentas_por_pagar\.sync_payment_schedules_for_invoice/)
  assert.match(sql, /pg_advisory_xact_lock/)
  assert.match(sql, /cxp_save_obligation_payment_schedules/)
  assert.match(sql, /cxp_bulk_schedule_payment_obligations/)
  assert.match(sql, /cxp_cancel_payment_schedule_by_id/)
})
