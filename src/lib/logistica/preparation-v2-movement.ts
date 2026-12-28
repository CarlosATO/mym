export const PREPARATION_V2_MANUAL_INVOICED_BLOCK_MESSAGE =
  'No se puede mover manualmente a Facturado. Solo se puede pasar a Facturado emitiendo la factura real desde Pendientes de facturación.'

export const PREPARATION_V2_FLOW_STATUSES = [
  'PENDING_ROUTE_PREP',
  'IN_PREPARATION',
  'IN_AUDIT',
  'READY_TO_INVOICE',
  'INVOICED_READY_FOR_ROUTE',
] as const

export type PreparationV2FlowStatus = typeof PREPARATION_V2_FLOW_STATUSES[number]

export type PreparationV2MoveTarget = PreparationV2FlowStatus | 'AUDITED'

export const PREPARATION_V2_MOVEMENT_TARGET_TO_PERSISTED: Record<PreparationV2MoveTarget, string> = {
  PENDING_ROUTE_PREP: 'PENDING_ROUTE_PREP',
  IN_PREPARATION: 'IN_PREPARATION',
  IN_AUDIT: 'IN_AUDIT',
  // La columna Pendientes de facturación usa el estado físico AUDITED en Petgroup.
  READY_TO_INVOICE: 'AUDITED',
  AUDITED: 'AUDITED',
  INVOICED_READY_FOR_ROUTE: 'INVOICED_READY_FOR_ROUTE',
}

export const PREPARATION_V2_FLOW_OPTIONS: Array<{
  value: PreparationV2FlowStatus
  label: string
  columnId: PreparationV2FlowStatus
}> = [
  { value: 'PENDING_ROUTE_PREP', label: 'Pendientes', columnId: 'PENDING_ROUTE_PREP' },
  { value: 'IN_PREPARATION', label: 'En preparación', columnId: 'IN_PREPARATION' },
  { value: 'IN_AUDIT', label: 'En auditoría', columnId: 'IN_AUDIT' },
  { value: 'READY_TO_INVOICE', label: 'Pendientes de facturación', columnId: 'READY_TO_INVOICE' },
  { value: 'INVOICED_READY_FOR_ROUTE', label: 'Facturado en espera de Guía de Ruta', columnId: 'INVOICED_READY_FOR_ROUTE' },
]

export function isPreparationV2MoveTarget(value: string): value is PreparationV2MoveTarget {
  return Object.prototype.hasOwnProperty.call(PREPARATION_V2_MOVEMENT_TARGET_TO_PERSISTED, value)
}

export function getPreparationV2PersistedStatusForTarget(targetStatus: string): string | null {
  if (!isPreparationV2MoveTarget(targetStatus)) return null
  return PREPARATION_V2_MOVEMENT_TARGET_TO_PERSISTED[targetStatus]
}

export function getPreparationV2FlowStatusForCardStatus(cardStatus: string): PreparationV2FlowStatus | null {
  if (cardStatus === 'AUDITED' || cardStatus === 'READY_TO_INVOICE') return 'READY_TO_INVOICE'
  return (PREPARATION_V2_FLOW_STATUSES as readonly string[]).includes(cardStatus)
    ? cardStatus as PreparationV2FlowStatus
    : null
}

export function getPreparationV2FlowOption(status: PreparationV2FlowStatus) {
  return PREPARATION_V2_FLOW_OPTIONS.find(option => option.value === status) ?? null
}

export function getPreparationV2AdjacentMoveTarget(
  cardStatus: string,
  direction: -1 | 1,
): { target: PreparationV2FlowStatus; label: string } | null {
  const current = getPreparationV2FlowStatusForCardStatus(cardStatus)
  if (!current) return null
  // Facturado (o anulado por NC) no retrocede a ningún estado operativo:
  // una NV facturada no puede revivir manualmente.
  if (current === 'INVOICED_READY_FOR_ROUTE') return null
  const index = PREPARATION_V2_FLOW_STATUSES.indexOf(current)
  const nextIndex = index + direction
  if (nextIndex < 0 || nextIndex >= PREPARATION_V2_FLOW_STATUSES.length) return null
  const target = PREPARATION_V2_FLOW_STATUSES[nextIndex]
  // Facturado (INVOICED_READY_FOR_ROUTE) solo se alcanza emitiendo la factura real.
  if (target === 'INVOICED_READY_FOR_ROUTE') return null
  const option = getPreparationV2FlowOption(target)
  return { target, label: option?.label ?? target }
}

export function clearsPreparationV2BsaleStateOnTarget(targetStatus: string): boolean {
  const persisted = getPreparationV2PersistedStatusForTarget(targetStatus)
  return persisted === 'PENDING_ROUTE_PREP' || persisted === 'INVOICED_READY_FOR_ROUTE'
}
