import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  canShowRevertAuditedToPendingButton,
  formatRevertAuditedErrorMessage,
  shouldPreserveOperationIdOnError,
} from '../src/modules/logistica/preparacion-pedidos/audit-reversion-ui.ts'

const dialogSource = await readFile(
  new URL('../src/modules/logistica/auditoria/revert-audited-nv-dialog.tsx', import.meta.url),
  'utf8',
)
const drawerSource = await readFile(
  new URL('../src/modules/logistica/auditoria/sales-order-audit-drawer.tsx', import.meta.url),
  'utf8',
)
const panelSource = await readFile(
  new URL('../src/modules/logistica/preparacion-pedidos/sales-order-preparation-panel.tsx', import.meta.url),
  'utf8',
)
const movementRulesSource = await readFile(
  new URL('../src/modules/logistica/preparacion-pedidos/movement-rules.ts', import.meta.url),
  'utf8',
)

test('1. Visibilidad del botón «Volver a Pendientes» exclusiva para SUPER_USUARIO en estado AUDITED', () => {
  assert.equal(canShowRevertAuditedToPendingButton({ cardStatus: 'AUDITED', isSuperUsuario: true }), true)
  assert.equal(canShowRevertAuditedToPendingButton({ cardStatus: 'AUDITED', isSuperUsuario: false }), false)

  for (const status of ['PENDING_ROUTE_PREP', 'IN_PREPARATION', 'IN_AUDIT', 'INVOICED_READY_FOR_ROUTE', 'CANCELLED']) {
    assert.equal(
      canShowRevertAuditedToPendingButton({ cardStatus: status, isSuperUsuario: true }),
      false,
      `No debe mostrarse en estado ${status}`,
    )
  }
})

test('2. Manejo de errores diferencia cada escenario sin exponer detalles técnicos internos', () => {
  const invoiced = formatRevertAuditedErrorMessage({
    ok: false,
    code: 'INVOICE_BLOCKED',
    error: 'Bsale registra una factura emitida #12345 asociada a la Nota de Venta.',
  })
  assert.match(invoiced, /factura emitida/i)

  const activeAttempt = formatRevertAuditedErrorMessage({
    ok: false,
    code: 'INVOICE_BLOCKED',
    error: 'Existe un intento de facturación en estado UNKNOWN.',
  })
  assert.match(activeAttempt, /intento de facturación activo o pendiente de conciliación/i)

  const bsaleDown = formatRevertAuditedErrorMessage({
    ok: false,
    code: 'BSALE_VERIFICATION_FAILED',
    error: 'BSALE_NETWORK_TIMEOUT at https://api.bsale.cl/v1/...',
  })
  assert.match(bsaleDown, /verificar en vivo el estado de la nota en Bsale/i)
  assert.doesNotMatch(bsaleDown, /https:\/\/|TIMEOUT/)

  const forbidden = formatRevertAuditedErrorMessage({
    ok: false,
    code: 'FORBIDDEN',
    error: 'FORBIDDEN_SUPER_USER_REQUIRED',
  })
  assert.match(forbidden, /autorización de Super Usuario/i)

  const concurrent = formatRevertAuditedErrorMessage({
    ok: false,
    code: 'INVALID_STATUS',
    error: 'CARD_NOT_AUDITED',
  })
  assert.match(concurrent, /cambió mientras se procesaba/i)

  const unexpected = formatRevertAuditedErrorMessage({
    ok: false,
    code: 'RPC_ERROR',
    error: 'relation "logistica.foo" internal sql detail',
  })
  assert.match(unexpected, /error inesperado/i)
  assert.doesNotMatch(unexpected, /relation|sql|logistica/i)
})

test('3. Conservación de operationId para reintento idempotente ante errores inciertos', () => {
  assert.equal(
    shouldPreserveOperationIdOnError({ ok: false, code: 'BSALE_VERIFICATION_FAILED', error: 'timeout' }),
    true,
  )
  assert.equal(
    shouldPreserveOperationIdOnError({ ok: false, code: 'RPC_ERROR', error: '500' }),
    true,
  )
  assert.equal(
    shouldPreserveOperationIdOnError({ ok: false, code: 'INVOICE_BLOCKED', error: 'blocked' }),
    false,
  )
  assert.equal(
    shouldPreserveOperationIdOnError({ ok: false, code: 'INVALID_STATUS', error: 'changed' }),
    false,
  )
})

test('4. Modal de confirmación exige motivo, impide doble envío y conserva cancelación sin efectos', () => {
  assert.match(dialogSource, /Volver a Pendientes · NV #\{nvFolio\}/)
  assert.match(dialogSource, /deberá prepararse y auditarse nuevamente/)
  assert.match(dialogSource, /Se conservará íntegramente el historial anterior/)
  assert.match(dialogSource, /Motivo de la reversión \(obligatorio\)/)
  assert.match(dialogSource, /Cancelar/)
  assert.match(dialogSource, /Confirmar reversión/)
  assert.match(dialogSource, /disabled=\{submitting \|\| reason\.trim\(\)\.length === 0\}/)
  assert.match(dialogSource, /if \(submittingRef\.current\) return/)
  assert.match(dialogSource, /operationIdRef\.current/)
})

test('5. Integración en SalesOrderAuditDrawer y SalesOrderPreparationPanel sin alterar reglas Kanban', () => {
  assert.match(drawerSource, /revertAuditedSalesOrderToPending/)
  assert.match(drawerSource, /canShowRevertAuditedToPendingButton\(\{ cardStatus: card\.status, isSuperUsuario \}\)/)
  assert.match(drawerSource, /<RevertAuditedNvDialog/)
  assert.match(drawerSource, /onRevertedToPending\?\.\(card\.card_id\)/)

  assert.match(panelSource, /const handleAuditRevertedToPending = \(cardId: string\) =>/)
  assert.match(panelSource, /status: 'PENDING_ROUTE_PREP'/)
  assert.match(panelSource, /onRevertedToPending=\{handleAuditRevertedToPending\}/)

  // Reglas generales del Kanban intactas
  assert.match(movementRulesSource, /if \(fromStatus === 'AUDITED'\)/)
})
