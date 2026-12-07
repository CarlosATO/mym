import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  resolvePaymentScheduleInfo,
  suggestScheduleAllocations,
} from '../src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'

const COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'

test('CxP-09: sugiere asignar pago primero a la programación pendiente más antigua', () => {
  const info = resolvePaymentScheduleInfo({
    todayCivilDate: '2026-12-07',
    pendingBalanceClp: 5_000_000,
    isFullyPaid: false,
    schedules: [
      {
        id: 's-2',
        company_id: COMPANY_ID,
        invoice_id: 'inv-1',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-17',
        scheduled_amount: 1_500_000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
      {
        id: 's-1',
        company_id: COMPANY_ID,
        invoice_id: 'inv-1',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-10',
        scheduled_amount: 2_000_000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
    ],
  })

  const suggested = suggestScheduleAllocations(info.items, 2_500_000)
  assert.deepEqual(
    suggested.map(s => [s.scheduleId, s.suggestedAmountClp]),
    [
      ['s-1', 2_000_000],
      ['s-2', 500_000],
    ],
  )
})

test('CxP-09: abono parcial conserva monto pendiente de la cuota y no oculta sobreprogramación', () => {
  const info = resolvePaymentScheduleInfo({
    todayCivilDate: '2026-12-07',
    pendingBalanceClp: 4_200_000,
    isFullyPaid: false,
    schedules: [
      {
        id: 's-1',
        company_id: COMPANY_ID,
        invoice_id: 'inv-2',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-10',
        scheduled_amount: 2_000_000,
        paid_amount: 800_000,
        status: 'ACTIVE',
      },
      {
        id: 's-2',
        company_id: COMPANY_ID,
        invoice_id: 'inv-2',
        bsale_document_id: null,
        scheduled_payment_date: '2026-12-17',
        scheduled_amount: 3_500_000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
    ],
  })

  assert.equal(info.items[0]?.remainingAmountClp, 1_200_000)
  assert.equal(info.items[0]?.status, 'ACTIVE')
  assert.equal(info.totalScheduledClp, 4_700_000)
  assert.equal(info.overScheduledClp, 500_000)
})

test('CxP-09: migración SQL cubre pago agrupado, cuentas, medios, idempotencia, reversas y corrección DTE 33/34', () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261207150000_cxp_grouped_payments_accounts_methods.sql',
  )
  const sql = fs.readFileSync(migrationPath, 'utf8')

  // Corrección focalizada de resolve_schedulable_obligation
  assert.match(sql, /v_inv\.document_type IN \('33', '34'\) AND d\.code_sii = v_inv\.document_type/)
  assert.match(sql, /v_bsale_match_count > 1/)

  // Catálogo de cuentas y medios de pago
  assert.match(sql, /cuentas_por_pagar\.payment_origin_accounts/)
  assert.match(sql, /'TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER'/)
  assert.match(sql, /public\.cxp_payment_origin_accounts\(\)/)

  // Pagos agrupados, atomicidad, sobrepago e idempotencia
  assert.match(sql, /cuentas_por_pagar\.payment_batches/)
  assert.match(sql, /public\.cxp_register_grouped_payment/)
  assert.match(sql, /v_dist_amount > v_current_balance/)
  assert.match(sql, /v_existing_batch\.payload_hash <> v_payload_hash/)
  assert.match(sql, /Todas las obligaciones del pago agrupado deben pertenecer al mismo beneficiario/)

  // Asignación a programaciones y reversa
  assert.match(sql, /cuentas_por_pagar\.invoice_payment_schedule_allocations/)
  assert.match(sql, /trg_sync_schedules_on_reversal/)
  assert.match(sql, /reversed_at = now\(\)/)
  assert.match(sql, /cxp\.skip_schedule_sync/)
  assert.match(sql, /No puede reducir la programación/)
  assert.match(sql, /No puede cancelar una programación con pagos asignados/)
  assert.match(sql, /v_is_excel_pending/)
})
