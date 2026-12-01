import type { RevertAuditedSalesOrderResult } from '@/lib/logistica/sales-order-audit-reversion'

export function canShowRevertAuditedToPendingButton(params: {
  cardStatus: string | null | undefined
  isSuperUsuario: boolean
}): boolean {
  return params.isSuperUsuario === true && params.cardStatus === 'AUDITED'
}

export function shouldPreserveOperationIdOnError(result: RevertAuditedSalesOrderResult): boolean {
  if (result.ok) return false
  return result.code === 'BSALE_VERIFICATION_FAILED' || result.code === 'RPC_ERROR'
}

export function formatRevertAuditedErrorMessage(result: RevertAuditedSalesOrderResult): string {
  if (result.ok) return ''

  const raw = (result.error ?? '').toUpperCase()

  if (result.code === 'UNAUTHORIZED' || result.code === 'FORBIDDEN' || raw.includes('FORBIDDEN') || raw.includes('UNAUTHORIZED') || raw.includes('COMPANY_ACCESS_DENIED')) {
    return 'No cuentas con autorización de Super Usuario para realizar esta reversión.'
  }

  if (result.code === 'BSALE_VERIFICATION_FAILED') {
    return 'No fue posible verificar en vivo el estado de la nota en Bsale. Intenta nuevamente en unos momentos.'
  }

  if (result.code === 'INVOICE_BLOCKED' || raw.includes('INVOICE_')) {
    if (
      raw.includes('INTENTO DE FACTURACIÓN') ||
      raw.includes('INVOICE_ATTEMPT_ACTIVE_OR_UNCERTAIN') ||
      raw.includes('UNKNOWN') ||
      raw.includes('RECONCILIATION_REQUIRED') ||
      raw.includes('SUBMITTING') ||
      raw.includes('PREPARED') ||
      raw.includes('LOCKED') ||
      raw.includes('FAILED_RETRYABLE')
    ) {
      return 'Existe un intento de facturación activo o pendiente de conciliación. Debe regularizarse antes de revertir la nota.'
    }

    return 'Esta Nota de Venta ya registra una factura emitida y no puede devolverse a Pendientes.'
  }

  if (
    result.code === 'INVALID_STATUS' ||
    result.code === 'CARD_NOT_FOUND' ||
    raw.includes('CARD_NOT_AUDITED') ||
    raw.includes('CARD_CLOSED') ||
    raw.includes('OPEN_AUDIT_EXISTS') ||
    raw.includes('55P03') ||
    raw.includes('LOCK_NOT_AVAILABLE')
  ) {
    return 'El estado de la Nota de Venta cambió mientras se procesaba la solicitud. Actualiza el tablero para ver su estado vigente.'
  }

  if (result.code === 'INVALID_INPUT' || raw.includes('REASON_REQUIRED')) {
    return 'Debes ingresar un motivo obligatorio para devolver la Nota de Venta a Pendientes.'
  }

  return 'Ocurrió un error inesperado al intentar revertir la Nota de Venta. Intenta nuevamente o revisa el tablero.'
}
