import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  classifyDefinitiveBsaleRejection,
  runRevertAuditedSalesOrderToPending,
} from '../src/lib/logistica/sales-order-audit-reversion.ts'

const migrationSql = await readFile(
  new URL('../supabase/migrations/20261201085000_logistica_revert_audited_sales_order_to_pending.sql', import.meta.url),
  'utf8',
)
const actionSource = await readFile(
  new URL('../src/app/actions/logistica/sales-order-audit-reversion.ts', import.meta.url),
  'utf8',
)

const COMPANY_A = 'd1000000-0000-0000-0000-000000000001'
const COMPANY_B = 'd2000000-0000-0000-0000-000000000002'
const CARD_ID = '11111111-1111-1111-1111-111111111111'
const ADMIN_ID = '22222222-2222-2222-2222-222222222222'
const OP_ID = '33333333-3333-3333-3333-333333333333'

const NV_5637_LAST_ERROR =
  'BSALE_REJECTED|http_status=400|message=Bad Request|body={"error":"document amount is less than the minimum allowed","code":"doc_001"}'

function createSimulatedEnv(overrides = {}) {
  const state = {
    card: {
      id: CARD_ID,
      company_id: COMPANY_A,
      status: 'AUDITED',
      closed_at: null,
      bsale_nv_id: 95001,
      current_bsale_nv_id: 95002,
      bsale_nv_folio: '5655',
      canonical_bsale_token: 'tok-5655',
      assigned_user_id: 'prep-user-1',
      locked_by_user_id: 'prep-user-1',
      locked_at: '2026-11-30T10:00:00Z',
    },
    audits: [
      { id: 'audit-1', cycle_no: 1, status: 'COMPLETED', lines: [{ id: 'al-1' }] },
    ],
    verifications: [
      { id: 'ver-1', audit_id: 'audit-1', is_current: true },
    ],
    commercialVersions: [
      { id: 'cv-1', sequence_no: 1, current_bsale_nv_id: 95000 },
      { id: 'cv-2', sequence_no: 2, current_bsale_nv_id: 95002 },
    ],
    prepLines: [
      {
        id: 'pl-1',
        requested_quantity: 5,
        prepared_quantity: 5,
        line_status: 'CONFIRMED',
        excluded_from_dispatch: false,
        confirmed_by: 'prep-user-1',
        confirmed_at: '2026-11-30T10:05:00Z',
      },
    ],
    movements: [],
    invoiceLinksCount: 0,
    attempts: [],
    bsaleNvDocs: new Map([
      [93917, { id: 93917, state: 0, emissionDate: 1732800000 }],
      [95000, { id: 95000, state: 0, emissionDate: 1732800000 }],
      [95001, { id: 95001, state: 0, emissionDate: 1732800000 }],
      [95002, { id: 95002, state: 0, emissionDate: 1732900000 }],
    ]),
    bsaleInvoices: [],
    bsaleShouldThrow: false,
    simulateRpcFailureAfterRegularization: false,
    lastBsaleListParams: null,
    lastRpcVerification: null,
    lastRegularizeAttemptIds: null,
    ...overrides,
  }

  let rpcCalls = 0

  const deps = {
    async getActorAndCompany() {
      if (overrides.actorOverride) return overrides.actorOverride
      return {
        ok: true,
        userId: ADMIN_ID,
        companyId: COMPANY_A,
        isSuperUsuario: true,
        hasCompanyAccess: true,
      }
    },
    async getCardById(companyId, cardId) {
      if (state.card && state.card.company_id === companyId && state.card.id === cardId) {
        return state.card
      }
      return null
    },
    async getCommercialVersionNvIds() {
      return state.commercialVersions.map(v => v.current_bsale_nv_id)
    },
    async getInvoiceLinksCount() {
      return state.invoiceLinksCount
    },
    async getInvoiceAttempts() {
      return state.attempts
    },
    async fetchBsaleResource(_companyId, path) {
      if (state.bsaleShouldThrow) throw new Error('BSALE_NETWORK_TIMEOUT')
      const match = path.match(/^\/documents\/(\d+)\.json$/)
      if (match) {
        return state.bsaleNvDocs.get(Number(match[1])) ?? { id: Number(match[1]), state: 0, emissionDate: 1732800000 }
      }
      return {}
    },
    async fetchAllBsaleDocuments(_companyId, path, params) {
      if (state.bsaleShouldThrow) throw new Error('BSALE_NETWORK_TIMEOUT')
      state.lastBsaleListParams = { path, params }
      return state.bsaleInvoices
    },
    async executeRevertRpc({ companyId, cardId, reason, operationId, actorId, bsaleVerification, regularizeAttemptIds }) {
      rpcCalls += 1
      state.lastRpcVerification = bsaleVerification
      state.lastRegularizeAttemptIds = regularizeAttemptIds
      const key = operationId ? `ADMIN_REVERT_AUDITED:${operationId}` : null
      if (key) {
        const existing = state.movements.find(m => m.automation_key === key)
        if (existing) {
          return {
            ok: true,
            idempotent_replay: true,
            card_id: cardId,
            company_id: companyId,
            status: state.card.status,
            movement_id: existing.id,
          }
        }
      }
      if (state.card.status !== 'AUDITED') {
        throw new Error('CARD_NOT_AUDITED')
      }

      // Simular transacción atómica con snapshot para rollback ante fallo posterior
      const attemptsBackup = structuredClone(state.attempts)
      const cardBackup = structuredClone(state.card)
      const verBackup = structuredClone(state.verifications)
      const linesBackup = structuredClone(state.prepLines)

      try {
        let regularizedCount = 0
        for (const att of state.attempts) {
          if (regularizeAttemptIds.includes(att.id)) {
            att.status = 'FAILED_TERMINAL'
            att.last_reconciliation_at = '2026-12-01T08:30:00Z'
            att.payload_history = [
              ...(att.payload_history ?? []),
              {
                phase: 'ADMIN_REVERT_REGULARIZATION',
                previous_status: 'UNKNOWN',
                new_status: 'FAILED_TERMINAL',
                reason,
                actor_id: actorId,
              },
            ]
            regularizedCount += 1
          }
        }

        if (state.simulateRpcFailureAfterRegularization) {
          throw new Error('MATERIALIZE_SNAPSHOT_FAILED')
        }

        state.verifications.forEach(v => {
          v.is_current = false
        })
        state.prepLines.forEach(l => {
          l.prepared_quantity = null
          l.line_status = 'PENDING'
          l.excluded_from_dispatch = false
          l.confirmed_by = null
          l.confirmed_at = null
        })
        state.card.status = 'PENDING_ROUTE_PREP'
        state.card.assigned_user_id = null
        state.card.locked_by_user_id = null
        state.card.locked_at = null

        state.movements.push({
          id: `mov-${state.movements.length + 1}`,
          from_status: 'AUDITED',
          to_status: 'PENDING_ROUTE_PREP',
          movement_source: 'ADMIN',
          observation: reason,
          moved_by: actorId,
          automation_key: key,
        })

        return {
          ok: true,
          idempotent_replay: false,
          card_id: cardId,
          company_id: companyId,
          previous_status: 'AUDITED',
          status: 'PENDING_ROUTE_PREP',
          completed_audits_preserved: state.audits.length,
          deactivated_verifications: state.verifications.length,
          reset_lines_count: state.prepLines.length,
          terminal_attempts_count: state.attempts.length,
          regularized_attempts_count: regularizedCount,
        }
      } catch (err) {
        state.attempts = attemptsBackup
        state.card = cardBackup
        state.verifications = verBackup
        state.prepLines = linesBackup
        throw err
      }
    },
  }

  return { state, deps, getRpcCalls: () => rpcCalls }
}

test('1. NV sin intentos: reversión exitosa conserva historial, reinicia líneas y tolera versiones históricas anuladas', async () => {
  const { state, deps } = createSimulatedEnv({
    bsaleNvDocs: new Map([
      [95000, { id: 95000, state: 1, emissionDate: 1732800000 }],
      [95001, { id: 95001, state: 1, emissionDate: 1732800000 }],
      [95002, { id: 95002, state: 0, emissionDate: 1732900000 }],
    ]),
  })
  const res = await runRevertAuditedSalesOrderToPending(
    { cardId: CARD_ID, reason: 'Corrección de preparación solicitada por gerencia', operationId: OP_ID },
    deps,
  )

  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.status, 'PENDING_ROUTE_PREP')
    assert.equal(res.completedAuditsPreserved, 1)
    assert.equal(res.deactivatedVerifications, 1)
    assert.equal(res.resetLinesCount, 1)
    assert.equal(res.regularizedAttemptsCount, 0)
  }
  assert.deepEqual(state.lastBsaleListParams?.path, '/documents.json')
  assert.equal(state.lastBsaleListParams?.params?.documenttypeid, 5)
  assert.equal(state.lastBsaleListParams?.params?.state, 0)
  assert.equal(state.lastBsaleListParams?.params?.expand, 'references')
  assert.deepEqual(state.lastRpcVerification?.checkedNvIds, [95002, 95001, 95000])
  assert.equal(state.card.status, 'PENDING_ROUTE_PREP')
  assert.equal(state.audits[0].status, 'COMPLETED')
})

test('2. Caso equivalente NV 5637 (UNKNOWN HTTP 400 doc_001 monto < mínimo): regulariza a FAILED_TERMINAL y revierte conservando historial', async () => {
  const env = createSimulatedEnv({
    card: {
      id: CARD_ID,
      company_id: COMPANY_A,
      status: 'AUDITED',
      closed_at: null,
      bsale_nv_id: 93917,
      current_bsale_nv_id: 93917,
      bsale_nv_folio: '5637',
      canonical_bsale_token: 'tok-5637',
      assigned_user_id: 'prep-user-1',
      locked_by_user_id: null,
      locked_at: null,
    },
    commercialVersions: [{ id: 'cv-5637', sequence_no: 1, current_bsale_nv_id: 93917 }],
    attempts: [
      {
        id: 'att-5637',
        status: 'UNKNOWN',
        sales_id: 'nv-5637-try1',
        bsale_invoice_id: null,
        bsale_invoice_number: null,
        confirmed_at: null,
        last_error: NV_5637_LAST_ERROR,
        payload_snapshot: { totalAmount: 1, sku: 'MUESTRA', quantity: 1 },
        payload_history: [{ phase: 'INITIAL', payload: { totalAmount: 1 } }],
      },
    ],
  })

  const res = await runRevertAuditedSalesOrderToPending(
    { cardId: CARD_ID, reason: 'Regularizar NV 5637 rechazada por monto $1 (doc_001)', operationId: OP_ID },
    env.deps,
  )

  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.status, 'PENDING_ROUTE_PREP')
    assert.equal(res.regularizedAttemptsCount, 1)
  }
  assert.deepEqual(env.state.lastRegularizeAttemptIds, ['att-5637'])
  assert.equal(env.state.attempts.length, 1)
  assert.equal(env.state.attempts[0].status, 'FAILED_TERMINAL')
  assert.equal(env.state.attempts[0].last_error, NV_5637_LAST_ERROR, 'Conserva last_error original')
  assert.deepEqual(env.state.attempts[0].payload_snapshot, { totalAmount: 1, sku: 'MUESTRA', quantity: 1 })
  assert.equal(env.state.attempts[0].payload_history.length, 2)
  assert.equal(env.state.attempts[0].payload_history[1].phase, 'ADMIN_REVERT_REGULARIZATION')
  assert.equal(env.state.card.status, 'PENDING_ROUTE_PREP')
})

test('3. Intento incierto sin evidencia concluyente (incluyendo HTTP 400 genérico) bloquea sin modificar registros', async () => {
  const generic400 = {
    id: 'att-400',
    status: 'UNKNOWN',
    sales_id: 'nv-x-1',
    bsale_invoice_id: null,
    bsale_invoice_number: null,
    last_error: 'BSALE_REJECTED|http_status=400|message=Bad Request|body={"error":"unknown validation"}',
  }
  assert.equal(classifyDefinitiveBsaleRejection(generic400).definitive, false)

  for (const lastError of [
    null,
    'BSALE_REJECTED|message=ETIMEDOUT',
    'BSALE_REJECTED|http_status=400|message=Bad Request|body={"error":"unknown validation"}',
    'BSALE_REJECTED|http_status=500|message=Internal Server Error',
  ]) {
    const env = createSimulatedEnv({
      attempts: [{
        id: 'att-uncertain',
        status: 'UNKNOWN',
        sales_id: 'nv-uncertain',
        bsale_invoice_id: null,
        bsale_invoice_number: null,
        last_error: lastError,
      }],
    })
    const res = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo válido' }, env.deps)
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.code, 'INVOICE_BLOCKED')
    assert.equal(env.state.attempts[0].status, 'UNKNOWN')
    assert.equal(env.getRpcCalls(), 0)
  }
})

test('4. Bsale no disponible bloquea (fail-closed) incluso cuando el intento es doc_001', async () => {
  const env = createSimulatedEnv({
    bsaleShouldThrow: true,
    attempts: [{
      id: 'att-5637',
      status: 'UNKNOWN',
      sales_id: 'nv-5637-try1',
      bsale_invoice_id: null,
      bsale_invoice_number: null,
      last_error: NV_5637_LAST_ERROR,
    }],
  })
  const res = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo válido' }, env.deps)
  assert.equal(res.ok, false)
  if (!res.ok) assert.equal(res.code, 'BSALE_VERIFICATION_FAILED')
  assert.equal(env.state.attempts[0].status, 'UNKNOWN')
  assert.equal(env.getRpcCalls(), 0)
})

test('5. Facturación en ejecución (PREPARED, LOCKED, SUBMITTING, FAILED_RETRYABLE) bloquea', async () => {
  for (const status of ['PREPARED', 'LOCKED', 'SUBMITTING', 'FAILED_RETRYABLE']) {
    const env = createSimulatedEnv({
      attempts: [{ id: 'att-1', status, sales_id: 'nv-in-flight', bsale_invoice_id: null, bsale_invoice_number: null, last_error: null }],
    })
    const res = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo válido' }, env.deps)
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.code, 'INVOICE_BLOCKED')
    assert.equal(env.state.attempts[0].status, status)
    assert.equal(env.getRpcCalls(), 0)
  }
})

test('6. Factura detectada en espejo o en Bsale bloquea incluso con intento doc_001', async () => {
  const mirrorInvoiced = createSimulatedEnv({ invoiceLinksCount: 1 })
  const resMirror = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo válido' }, mirrorInvoiced.deps)
  assert.equal(resMirror.ok, false)
  if (!resMirror.ok) assert.equal(resMirror.code, 'INVOICE_BLOCKED')

  const bsaleLiveInvoiced = createSimulatedEnv({
    attempts: [{
      id: 'att-5637',
      status: 'UNKNOWN',
      sales_id: 'nv-5637-try1',
      bsale_invoice_id: null,
      bsale_invoice_number: null,
      last_error: NV_5637_LAST_ERROR,
    }],
    bsaleInvoices: [
      { id: 999222, number: 54321, state: 0, cancellationStatus: '0', document_type: { id: 5 }, salesId: 'nv-5637-try1' },
    ],
  })
  const resLive = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo válido' }, bsaleLiveInvoiced.deps)
  assert.equal(resLive.ok, false)
  if (!resLive.ok) assert.equal(resLive.code, 'INVOICE_BLOCKED')
  assert.equal(bsaleLiveInvoiced.state.attempts[0].status, 'UNKNOWN')
})

test('7. Fallo durante la reversión produce rollback de toda la operación (intacto UNKNOWN y AUDITED)', async () => {
  const env = createSimulatedEnv({
    simulateRpcFailureAfterRegularization: true,
    attempts: [{
      id: 'att-5637',
      status: 'UNKNOWN',
      sales_id: 'nv-5637-try1',
      bsale_invoice_id: null,
      bsale_invoice_number: null,
      last_error: NV_5637_LAST_ERROR,
      payload_history: [{ phase: 'INITIAL' }],
    }],
  })
  const res = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo válido' }, env.deps)
  assert.equal(res.ok, false)
  if (!res.ok) assert.equal(res.code, 'RPC_ERROR')
  assert.equal(env.state.attempts[0].status, 'UNKNOWN', 'Rollback restaura estado UNKNOWN')
  assert.equal(env.state.attempts[0].payload_history.length, 1, 'Rollback restaura payload_history')
  assert.equal(env.state.card.status, 'AUDITED', 'Rollback mantiene tarjeta en AUDITED')
})

test('8. Autorización, empresa, motivo obligatorio e idempotencia', async () => {
  const noAuth = createSimulatedEnv({
    actorOverride: { ok: false, code: 'UNAUTHORIZED', error: 'No autorizado.' },
  })
  const r1 = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo' }, noAuth.deps)
  assert.equal(r1.ok, false)
  if (!r1.ok) assert.equal(r1.code, 'UNAUTHORIZED')

  const nonSuper = createSimulatedEnv({
    actorOverride: { ok: true, userId: ADMIN_ID, companyId: COMPANY_A, isSuperUsuario: false, hasCompanyAccess: true },
  })
  const r2 = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo' }, nonSuper.deps)
  assert.equal(r2.ok, false)
  if (!r2.ok) assert.equal(r2.code, 'FORBIDDEN')

  const wrongCompany = createSimulatedEnv({
    actorOverride: { ok: true, userId: ADMIN_ID, companyId: COMPANY_B, isSuperUsuario: true, hasCompanyAccess: true },
  })
  const r3 = await runRevertAuditedSalesOrderToPending({ cardId: CARD_ID, reason: 'Motivo' }, wrongCompany.deps)
  assert.equal(r3.ok, false)
  if (!r3.ok) assert.equal(r3.code, 'CARD_NOT_FOUND')
})

test('9. Contrato SQL: atomicidad, FOR UPDATE NOWAIT sin deadlock, conservación de historial y seguridad service_role', () => {
  assert.match(migrationSql, /IF auth\.role\(\) IS DISTINCT FROM 'service_role' THEN/)
  assert.match(migrationSql, /REVOKE ALL ON FUNCTION logistica\.revert_audited_sales_order_to_pending\(uuid, uuid, text, uuid, uuid, jsonb, uuid\[\]\) FROM PUBLIC, anon, authenticated;/)
  assert.match(migrationSql, /GRANT EXECUTE ON FUNCTION logistica\.revert_audited_sales_order_to_pending\(uuid, uuid, text, uuid, uuid, jsonb, uuid\[\]\) TO service_role;/)
  assert.match(migrationSql, /FOR UPDATE NOWAIT/)
  assert.match(migrationSql, /doc_001/)
  assert.match(migrationSql, /document amount is less than the minimum allowed/)
  assert.match(migrationSql, /ADMIN_REVERT_REGULARIZATION/)
  assert.doesNotMatch(migrationSql, /DELETE\s+FROM\s+logistica\.sales_order_invoice_attempts/i)
  assert.doesNotMatch(migrationSql, /DELETE\s+FROM\s+logistica\.sales_order_audits/i)
  assert.match(migrationSql, /PERFORM logistica\.materialize_sales_order_preparation_snapshot\(p_company_id, p_card_id\);/)
  assert.match(actionSource, /bsaleFetchAllForCompany/)
  assert.match(actionSource, /p_regularize_attempt_ids/)
})
