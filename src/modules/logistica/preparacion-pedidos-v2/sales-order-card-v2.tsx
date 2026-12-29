'use client'

import { AlertTriangle, ArrowLeft, ArrowRight, Ban, FileText, Flag, Loader2, RefreshCw, ShieldAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import { useDraggable } from '@dnd-kit/core'
import { toast } from 'sonner'
import type { SalesOrderPreparationCardV2 } from '@/app/actions/logistica/sales-order-preparation-v2'
import { verifyCardClientCommercialStatus } from '@/app/actions/logistica/sales-order-client-commercial-verification'
import { getPreparationV2AdjacentMoveTarget } from '@/lib/logistica/preparation-v2-movement'
import { formatPreparationClp, getPreparationCardAmount, getPreparationComuna, parseDateOnly } from './preparation-board-utils'

function formatShortDate(value: string | null): string | null {
  if (!value) return null
  const date = parseDateOnly(value)
  if (!date) return null
  return date
    .toLocaleDateString('es-CL', { day: '2-digit', month: 'short' })
    .replace('.', '')
}

function formatFullDate(value: string | null): string | null {
  if (!value) return null
  const date = parseDateOnly(value)
  if (!date) return null
  return date.toLocaleDateString('es-CL', { day: '2-digit', month: 'long', year: 'numeric' })
}

function lockLabel(card: SalesOrderPreparationCardV2, viewerUserId: string | null): string | null {
  if (card.status !== 'IN_PREPARATION') return null
  if (!card.locked_by_user_id) return 'Sin responsable asignado'
  if (viewerUserId && card.locked_by_user_id === viewerUserId) return 'Tu preparación'
  return `Por ${card.locked_by_user_name || 'otro usuario'}`
}

function auditLabel(card: SalesOrderPreparationCardV2, viewerUserId: string | null): string | null {
  if (card.status !== 'IN_AUDIT') return null
  if (card.audit_locked_by_user_id && viewerUserId && card.audit_locked_by_user_id === viewerUserId) return 'Tu auditoría'
  const auditorName = card.audit_locked_by_user_name
    || card.audit_assigned_auditor_user_name
    || null
  if (card.audit_locked_by_user_id && !auditorName) return 'Audita: otro usuario'
  return auditorName ? `Audita: ${auditorName}` : 'Sin auditor'
}

function attemptAlertMeta(card: SalesOrderPreparationCardV2): {
  label: string
  title: string
  tone: 'reconciliation' | 'submitting'
} | null {
  const statuses = [card.invoice_attempt_status, card.credit_note_attempt_status]
    .filter((status): status is string => typeof status === 'string' && status.length > 0)
  if (statuses.length === 0) return null
  if (statuses.some(status => status === 'UNKNOWN' || status === 'RECONCILIATION_REQUIRED')) {
    return {
      label: 'Reconciliación requerida',
      title: 'Existe un intento de emisión pendiente de conciliación. Revísalo antes de reintentar.',
      tone: 'reconciliation',
    }
  }
  if (statuses.includes('SUBMITTING')) {
    return {
      label: 'Emisión en curso',
      title: 'Existe una emisión en curso para esta tarjeta. Espera su confirmación antes de reintentar.',
      tone: 'submitting',
    }
  }
  return null
}

function statusLabel(status: string): string {
  if (status === 'AUDITED' || status === 'READY_TO_INVOICE') return 'Por facturar'
  if (status === 'INVOICED_READY_FOR_ROUTE') return 'Factura confirmada'
  return ''
}

export function SalesOrderCardV2({
  card,
  onOpen,
  onReviewBsaleChange,
  onMoveCard,
  isMoving = false,
  selectable = false,
  selected = false,
  onToggleSelected,
  canVerifyClientCommercial = false,
  onClientCommercialStatusChange,
  canVerifyCommercialVerification = false,
  isVerifyingCommercialVerification = false,
  onVerifyCommercialVerification,
  canInvoice = false,
  onInvoice,
  onViewInvoice,
  canManageExclusions = false,
  onExclude,
  onMissingCostClick,
  isDragOverlay = false,
  dragDisabled = false,
  viewerUserId = null,
  isSuperUsuario = false,
  costStatus = null,
}: {
  card: SalesOrderPreparationCardV2
  viewerUserId?: string | null
  isSuperUsuario?: boolean
  costStatus?: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE' | null
  onOpen: () => void
  onReviewBsaleChange?: (card: SalesOrderPreparationCardV2) => void
  onMoveCard?: (card: SalesOrderPreparationCardV2, targetStatus: string) => void | Promise<void>
  isMoving?: boolean
  isDragOverlay?: boolean
  dragDisabled?: boolean
  selectable?: boolean
  selected?: boolean
  onToggleSelected?: (card: SalesOrderPreparationCardV2) => void
  canVerifyClientCommercial?: boolean
  onClientCommercialStatusChange?: (cardId: string, result: {
    status: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
    commerciallyBlocked: boolean | null
    verifiedAt: string
  }) => void
  canVerifyCommercialVerification?: boolean
  isVerifyingCommercialVerification?: boolean
  onVerifyCommercialVerification?: (card: SalesOrderPreparationCardV2) => void
  canInvoice?: boolean
  onInvoice?: (card: SalesOrderPreparationCardV2) => void
  onViewInvoice?: (card: SalesOrderPreparationCardV2) => void
  canManageExclusions?: boolean
  onExclude?: (card: SalesOrderPreparationCardV2) => void
  onMissingCostClick?: () => void
}) {
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null)
  const [isVerifyingCommercial, setIsVerifyingCommercial] = useState(false)
  const previousMove = getPreparationV2AdjacentMoveTarget(card.status, -1)
  const nextMove = getPreparationV2AdjacentMoveTarget(card.status, 1)
  const isLockedByOther = card.status === 'IN_PREPARATION'
    && Boolean(card.locked_by_user_id)
    && Boolean(viewerUserId)
    && card.locked_by_user_id !== viewerUserId
    && !isSuperUsuario
  const isAuditLockedByOther = card.status === 'IN_AUDIT'
    && Boolean(card.audit_locked_by_user_id)
    && Boolean(viewerUserId)
    && card.audit_locked_by_user_id !== viewerUserId
  const canDrag = !isDragOverlay
    && !dragDisabled
    && !isMoving
    && !isLockedByOther
    && !isAuditLockedByOther
    && card.status !== 'AUDITED'
    && card.status !== 'READY_TO_INVOICE'
    && card.status !== 'INVOICED_READY_FOR_ROUTE'
    && card.invoice_cancelled_by_credit_note !== true
    && Boolean(previousMove || nextMove)
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: isDragOverlay ? `preparation-v2-overlay-${card.card_id}` : `preparation-v2-card-${card.card_id}`,
    data: { card },
    disabled: !canDrag || isLockedByOther || isAuditLockedByOther,
  })
  const style = transform && !isDragOverlay ? {
    transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`,
  } : undefined
  const routeDate = formatShortDate(card.route_date)
  const routeFullDate = formatFullDate(card.route_date)
  const emissionDate = formatShortDate(card.nv_emission_date)
  const emissionFullDate = formatFullDate(card.nv_emission_date)
  const primaryDate = routeDate
    ? { value: routeDate, title: `Fecha de ruta: ${routeFullDate ?? '—'}` }
    : { value: emissionDate ?? '—', title: `Fecha de emisión: ${emissionFullDate ?? '—'}` }
  const comuna = getPreparationComuna(card)
  const amount = getPreparationCardAmount(card)
  const isInvoiced = card.status === 'INVOICED_READY_FOR_ROUTE'
  const isFinalized = card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE'
  const isReadyToInvoice = card.status === 'AUDITED'
  const hasBsaleChange = card.has_bsale_change === true
  const linesCount = card.lines_count ?? null
  const linesLabel = linesCount == null ? null : `${linesCount} ${linesCount === 1 ? 'línea' : 'líneas'}`
  const openCommercialIncidentCount = Math.max(0, Number(card.open_commercial_incident_count ?? 0) || 0)
  const attemptAlert = attemptAlertMeta(card)
  const isCostUnavailable = costStatus === 'UNAVAILABLE'
  const isCostPartial = costStatus === 'PARTIAL'
  const hasCostWarning = isCostUnavailable || isCostPartial
  const canExcludeNv = canManageExclusions && card.status === 'PENDING_ROUTE_PREP' && !isDragOverlay && Boolean(onExclude)
  const isClientBlocked = card.client_commercially_blocked === true || card.client_commercial_status === 'BLOCKED'
  const isClientUnknown = !card.client_commercial_status || card.client_commercial_status === 'UNKNOWN'
  const isPendingInvoice = card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE'
  const isSaleConditionMissing = isPendingInvoice && card.sale_condition_missing === true
  const isCommercialVerificationPending = isPendingInvoice && card.commercial_verification_pending === true
  const isClientInvoiceDataMissing = isPendingInvoice && card.client_invoice_data_missing === true
  const isCancelledByCreditNote = isInvoiced && card.invoice_cancelled_by_credit_note === true
  const clientInvoiceMissingAttributes = Array.isArray(card.client_invoice_missing_attributes)
    ? card.client_invoice_missing_attributes
    : []
  const clientInvoiceMissingLabel = clientInvoiceMissingAttributes.length > 0
    ? `Falta en cliente Bsale: ${clientInvoiceMissingAttributes.join(', ')}`
    : 'Falta completar ficha del cliente en Bsale'
  const clientInvoiceMissingTitle = clientInvoiceMissingAttributes.length > 0
    ? `Falta completar en Bsale la ficha del cliente: ${clientInvoiceMissingAttributes.join(', ')}. Luego pulsa Actualizar y vuelve a intentar facturar.`
    : 'Falta completar la ficha del cliente en Bsale. Luego pulsa Actualizar y vuelve a intentar facturar.'
  const responsibility = isInvoiced
    ? (card.invoice_folio ? `Factura #${card.invoice_folio}` : 'Factura disponible')
    : isFinalized
      ? 'Pendiente de facturación'
      : card.status === 'IN_AUDIT'
        ? auditLabel(card, viewerUserId)
        : lockLabel(card, viewerUserId)
  const responsibilityTone = isInvoiced
    ? 'text-emerald-700'
    : isFinalized
      ? 'text-[#806238]'
      : 'text-[#806238]'

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('[data-card-action]')) return
    const start = pointerStartRef.current
    if (start) {
      const moved = Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y)
      if (moved > 6) return
    }
    onOpen()
  }

  const handleInvoiceClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.preventDefault()
    if (hasBsaleChange) {
      toast.warning('Debe aceptar los cambios Bsale antes de facturar esta NV.')
      onReviewBsaleChange?.(card)
      return
    }
    if (isSaleConditionMissing || isCommercialVerificationPending || isClientInvoiceDataMissing) {
      onInvoice?.(card)
      return
    }
    onInvoice?.(card)
  }

  const handleViewInvoiceClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.preventDefault()
    onViewInvoice?.(card)
  }

  const handleVerifyClientCommercial = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.preventDefault()
    if (isVerifyingCommercial) return
    setIsVerifyingCommercial(true)
    try {
      const result = await verifyCardClientCommercialStatus(card.card_id)
      if (result.data?.applied === false) {
        toast.warning(result.error ?? 'La verificación fue descartada: existe un estado más reciente en la base de datos.')
        if (result.data.status && result.data.status !== 'UNKNOWN') {
          onClientCommercialStatusChange?.(card.card_id, {
            status: result.data.status,
            commerciallyBlocked: result.data.commerciallyBlocked,
            verifiedAt: result.data.verifiedAt,
          })
        }
      } else if (result.data?.status === 'UNBLOCKED') {
        toast.success(`Cliente desbloqueado en Bsale para NV #${card.nv_folio}`)
        onClientCommercialStatusChange?.(card.card_id, {
          status: 'UNBLOCKED',
          commerciallyBlocked: false,
          verifiedAt: result.data.verifiedAt,
        })
      } else if (result.data?.status === 'BLOCKED') {
        toast.warning(`Cliente continúa bloqueado en Bsale para NV #${card.nv_folio}`)
        onClientCommercialStatusChange?.(card.card_id, {
          status: 'BLOCKED',
          commerciallyBlocked: true,
          verifiedAt: result.data.verifiedAt,
        })
      } else {
        toast.error(result.error ?? 'No fue posible verificar el cliente en Bsale.')
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Error al verificar en Bsale'
      toast.error(message)
    } finally {
      setIsVerifyingCommercial(false)
    }
  }

  const wrapperClasses = `group relative w-full select-none rounded-md border bg-white px-2.5 py-2 text-left transition-[opacity,transform] duration-150 ${
    isDragOverlay
      ? 'pointer-events-none z-[9999] cursor-grabbing border-[#72383D]/60 bg-white shadow-2xl ring-2 ring-[#72383D]/30 scale-[1.02]'
      : isDragging
        ? 'cursor-grabbing border-dashed border-[#72383D]/35 bg-white opacity-20 shadow-none'
        : isMoving
          ? 'cursor-wait opacity-60 border-[#D8CFC5] shadow-xs'
          : selected
            ? 'cursor-pointer border-[#72383D] bg-[#FCF8F5] ring-1 ring-[#72383D]/40 shadow-xs'
            : hasBsaleChange
              ? 'cursor-pointer border-red-300 bg-[#FFF7F5] shadow-xs hover:border-red-400 hover:shadow-sm'
              : isFinalized
                ? 'cursor-pointer border-emerald-200 bg-[#F7FBF7] shadow-xs hover:border-emerald-300 hover:shadow-sm'
                : `${canDrag ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'} border-[#D8CFC5] shadow-xs hover:border-[#72383D]/70 hover:shadow-sm`
  }`

  return (
    <div
      ref={!isDragOverlay ? setNodeRef : undefined}
      style={style}
      {...(!isDragOverlay && canDrag ? listeners : {})}
      {...(!isDragOverlay && canDrag ? attributes : {})}
      onPointerDownCapture={event => {
        pointerStartRef.current = { x: event.clientX, y: event.clientY }
      }}
      onClick={isDragOverlay ? undefined : handleClick}
      onKeyDown={isDragOverlay ? undefined : event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
      role={isDragOverlay ? undefined : 'button'}
      tabIndex={isDragOverlay ? -1 : 0}
      aria-hidden={isDragOverlay || undefined}
      aria-label={isDragOverlay ? undefined : `Abrir detalle de NV ${card.nv_folio}`}
      className={wrapperClasses}
    >
      <div className="flex items-center gap-1.5">
        {selectable && (
          <button
            type="button"
            data-card-action
            role="checkbox"
            aria-checked={selected}
            aria-label={`${selected ? 'Quitar' : 'Agregar'} NV ${card.nv_folio} de la selección`}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation()
              onToggleSelected?.(card)
            }}
            onDoubleClick={event => event.stopPropagation()}
            className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
              selected
                ? 'border-[#72383D] bg-[#72383D] text-white'
                : 'border-[#B8ABA0] bg-white text-transparent hover:border-[#72383D] hover:bg-[#F5F0EA]'
            }`}
          >
            <svg viewBox="0 0 16 16" className="h-2.5 w-2.5" fill="none" aria-hidden="true">
              <path d="M3.5 8.5l3 3 6-6" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
        <span className="min-w-0 flex-1 truncate text-[12px] font-bold tracking-tight text-[#322D29]" title={`NV #${card.nv_folio}`}>
          NV #{card.nv_folio}
        </span>
        {linesLabel && (
          <span
            className={`shrink-0 text-[9px] tabular-nums ${
              linesCount != null && linesCount >= 17
                ? 'font-bold text-red-600'
                : 'font-semibold text-[#322D29]/55'
            }`}
            title={linesLabel}
          >
            {linesLabel}
          </span>
        )}
        {statusLabel(card.status) && (
          <span className={`shrink-0 rounded px-1 py-0.5 text-[8px] font-bold uppercase tracking-wider ${
            isInvoiced ? 'bg-emerald-50 text-emerald-800' : 'bg-[#F5EDE9] text-[#72383D]'
          }`}>
            {statusLabel(card.status)}
          </span>
        )}
      </div>

      {(hasBsaleChange || openCommercialIncidentCount > 0 || attemptAlert || hasCostWarning) && (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {hasBsaleChange && (
            <button
              type="button"
              data-card-action
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation()
                onReviewBsaleChange?.(card)
              }}
              onDoubleClick={event => event.stopPropagation()}
              title={card.bsale_change_diff?.summary?.length
                ? `Cambios detectados en Bsale: ${card.bsale_change_diff.summary.slice(0, 2).join(' · ')}`
                : 'Cambios detectados en Bsale. Revisar.'}
              aria-label={`Revisar cambios detectados en Bsale de NV ${card.nv_folio}`}
              className="inline-flex max-w-full items-center gap-1 rounded border border-red-300 bg-red-50 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-red-700 transition-colors hover:bg-red-100 focus:outline-none focus:ring-1 focus:ring-red-500"
            >
              <Flag className="h-2.5 w-2.5 shrink-0 fill-red-600 text-red-600" aria-hidden="true" />
              <span className="truncate">Cambios Bsale</span>
            </button>
          )}
          {openCommercialIncidentCount > 0 && (
            <span
              data-testid={`card-open-commercial-incidents-${card.card_id}`}
              title={`${openCommercialIncidentCount} incidencia${openCommercialIncidentCount === 1 ? '' : 's'} comercial${openCommercialIncidentCount === 1 ? '' : 'es'} abierta${openCommercialIncidentCount === 1 ? '' : 's'}`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-red-300 bg-red-50 px-1.5 py-0.5 text-[10px] font-bold leading-none text-red-700"
            >
              <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              {openCommercialIncidentCount} inc.
            </span>
          )}
          {attemptAlert && (
            <span
              data-testid={`card-attempt-alert-${card.card_id}`}
              title={attemptAlert.title}
              className={`inline-flex shrink-0 items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                attemptAlert.tone === 'reconciliation'
                  ? 'border-rose-300 bg-rose-50 text-rose-800'
                  : 'border-amber-300 bg-amber-50 text-amber-900'
              }`}
            >
              <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              {attemptAlert.label}
            </span>
          )}
          {hasCostWarning && (
            onMissingCostClick && !isDragOverlay ? (
              <button
                type="button"
                data-testid={`card-cost-status-${card.card_id}`}
                data-card-action
                onPointerDown={event => event.stopPropagation()}
                onClick={event => {
                  event.stopPropagation()
                  onMissingCostClick()
                }}
                onDoubleClick={event => event.stopPropagation()}
                title={isCostUnavailable
                  ? 'Ver líneas sin costo de compra identificado.'
                  : 'Ver líneas sin costo de compra identificado.'}
                className="inline-flex shrink-0 cursor-pointer items-center rounded border border-amber-200 bg-amber-50/70 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[#806238] transition-colors hover:bg-amber-100 focus:outline-none focus:ring-1 focus:ring-amber-500"
              >
                {isCostUnavailable ? 'Sin costo' : 'Costo parcial'}
              </button>
            ) : (
              <span
                data-testid={`card-cost-status-${card.card_id}`}
                title={isCostUnavailable
                  ? 'Esta NV no tiene costo de compra identificado para sus líneas.'
                  : 'Esta NV tiene parte de sus líneas sin costo de compra identificado.'}
                className="inline-flex shrink-0 items-center rounded border border-amber-200 bg-amber-50/70 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[#806238]"
              >
                {isCostUnavailable ? 'Sin costo' : 'Costo parcial'}
              </span>
            )
          )}
        </div>
      )}

      <p
        className={`mt-0.5 truncate text-[11.5px] leading-snug transition-colors ${
          isClientBlocked
            ? 'font-bold text-red-700 group-hover:text-red-800'
            : 'font-semibold text-[#322D29] group-hover:text-[#72383D]'
        }`}
        title={isClientBlocked
          ? `${card.client_name || 'Cliente no disponible'} (Cliente bloqueado)`
          : card.client_name ?? undefined}
      >
        {card.client_name || 'Cliente no disponible'}
      </p>

      {isClientBlocked && (
        <div className="mt-0.5 flex items-center justify-between gap-1.5" data-testid={`card-client-blocked-${card.card_id}`}>
          <span className="inline-flex items-center gap-1 text-[10px] font-bold text-red-700">
            <ShieldAlert className="h-3 w-3 shrink-0 text-red-600" aria-hidden="true" />
            Cliente bloqueado
          </span>
          {canVerifyClientCommercial && (
            <button
              type="button"
              data-card-action
              disabled={isVerifyingCommercial}
              onPointerDown={event => event.stopPropagation()}
              onClick={handleVerifyClientCommercial}
              onDoubleClick={event => event.stopPropagation()}
              className="inline-flex items-center gap-1 rounded border border-red-300 bg-red-50 px-1.5 py-0.5 text-[9px] font-bold text-red-800 transition-colors hover:bg-red-100 disabled:opacity-60"
              title="Consultar bloqueo de cliente en Bsale"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${isVerifyingCommercial ? 'animate-spin' : ''}`} aria-hidden="true" />
              {isVerifyingCommercial ? 'Verificando…' : 'Verificar en Bsale'}
            </button>
          )}
        </div>
      )}

      {!isClientBlocked && isClientUnknown && canVerifyClientCommercial && (
        <div className="mt-0.5 flex items-center justify-between gap-1.5 text-[9px] text-[#322D29]/60">
          <span className="italic">Estado no verificado</span>
          <button
            type="button"
            data-card-action
            disabled={isVerifyingCommercial}
            onPointerDown={event => event.stopPropagation()}
            onClick={handleVerifyClientCommercial}
            onDoubleClick={event => event.stopPropagation()}
            className="inline-flex items-center gap-0.5 rounded border border-[#B8ABA0]/40 bg-[#F5EDE9]/60 px-1 py-0.5 font-semibold text-[#72383D] transition-colors hover:bg-[#F5EDE9] disabled:opacity-60"
            title="Verificar estado de cliente en Bsale"
          >
            <RefreshCw className={`h-2 w-2 ${isVerifyingCommercial ? 'animate-spin' : ''}`} aria-hidden="true" />
            {isVerifyingCommercial ? 'Verificando…' : 'Verificar en Bsale'}
          </button>
        </div>
      )}

      {isSaleConditionMissing && (
        <div className="mt-0.5" data-testid={`card-sale-condition-missing-${card.card_id}`}>
          <span
            className="inline-flex max-w-full items-center gap-1 rounded border border-amber-300/70 bg-amber-50 px-1.5 py-0.5 text-[9px] font-bold text-amber-900"
            title="Falta asignar condición de venta en Bsale. Es obligatorio antes de facturar."
          >
            <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Falta condición de venta en Bsale</span>
          </span>
        </div>
      )}

      {isClientInvoiceDataMissing && (
        <div className="mt-0.5" data-testid={`card-client-invoice-data-missing-${card.card_id}`}>
          <span
            className="inline-flex max-w-full items-center gap-1 rounded border border-amber-300/70 bg-amber-50 px-1.5 py-0.5 text-[9px] font-bold text-amber-900"
            title={clientInvoiceMissingTitle}
          >
            <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{clientInvoiceMissingLabel}</span>
          </span>
        </div>
      )}

      {isCancelledByCreditNote && (
        <div className="mt-0.5" data-testid={`card-invoice-cancelled-by-credit-note-${card.card_id}`}>
          <span
            className="inline-flex max-w-full items-center gap-1 rounded border border-rose-300/70 bg-rose-50 px-1.5 py-0.5 text-[9px] font-bold text-rose-900"
            title="La factura de esta tarjeta fue anulada con Nota de Crédito."
          >
            <ShieldAlert className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Anulada con NC</span>
          </span>
        </div>
      )}

      {isCommercialVerificationPending && (
        <div className="mt-0.5 flex items-center gap-1" data-testid={`card-commercial-verification-pending-${card.card_id}`}>
          <span
            className="inline-flex min-w-0 max-w-full items-center gap-1 rounded border border-purple-300/70 bg-purple-50 px-1.5 py-0.5 text-[9px] font-bold text-purple-900"
            title="La verificación comercial de la NV vigente contra la auditoría cerrada está pendiente. Pulsa Verificar para reintentarla."
          >
            <ShieldAlert className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Verificación comercial pendiente</span>
          </span>
          {canVerifyCommercialVerification && onVerifyCommercialVerification && (
            <button
              type="button"
              data-card-action
              disabled={isVerifyingCommercialVerification}
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation()
                event.preventDefault()
                onVerifyCommercialVerification(card)
              }}
              onDoubleClick={event => event.stopPropagation()}
              title="Reintentar verificación comercial de la NV contra Bsale"
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-purple-300 bg-white px-1 py-0.5 text-[9px] font-bold text-purple-900 transition-colors hover:bg-purple-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw className={`h-2 w-2 ${isVerifyingCommercialVerification ? 'animate-spin' : ''}`} aria-hidden="true" />
              {isVerifyingCommercialVerification ? 'Verificando…' : 'Verificar'}
            </button>
          )}
        </div>
      )}

      <div className="mt-1 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[10px] font-medium text-[#322D29]/55" title={`${comuna} · ${primaryDate.title}`}>
          {comuna}
          <span className="px-0.5 text-[#322D29]/30">·</span>
          {primaryDate.value}
        </span>
        {amount != null && (
          <span className="shrink-0 text-[11px] font-bold tabular-nums leading-none text-[#322D29]" title={isInvoiced ? 'Monto de la Nota de Venta facturada' : 'Monto total de la Nota de Venta'}>
            {formatPreparationClp(amount)}
          </span>
        )}
      </div>

      {(responsibility || card.locked_by_user_id || (isReadyToInvoice && canInvoice && onInvoice) || (isInvoiced && canInvoice && onViewInvoice) || canExcludeNv) && (
        <div className="mt-1 flex min-h-[15px] items-center justify-between gap-2">
          <span className={`min-w-0 truncate text-[9.5px] font-semibold ${responsibilityTone}`} title={responsibility ?? undefined}>
            {responsibility}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {isReadyToInvoice && canInvoice && onInvoice && (
              <button
                type="button"
                data-card-action
                onPointerDown={event => event.stopPropagation()}
                onClick={handleInvoiceClick}
                onDoubleClick={event => event.stopPropagation()}
                title={hasBsaleChange
                  ? 'Debe aceptar los cambios Bsale en la banderita roja antes de facturar'
                  : isSaleConditionMissing
                    ? 'Falta asignar condición de venta en Bsale antes de facturar'
                    : isClientInvoiceDataMissing
                      ? clientInvoiceMissingTitle
                      : isCommercialVerificationPending
                        ? 'La verificación comercial de la NV vigente contra la auditoría cerrada está pendiente. Pulsa Verificar para reintentarla.'
                        : 'Revisar y emitir factura real'}
                className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider transition-colors ${
                  hasBsaleChange
                    ? 'border border-red-300 bg-red-50 text-red-700 hover:bg-red-100'
                    : isSaleConditionMissing || isClientInvoiceDataMissing
                      ? 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                      : isCommercialVerificationPending
                        ? 'border border-purple-300 bg-purple-50 text-purple-900 hover:bg-purple-100'
                        : 'bg-[#72383D] text-white hover:bg-[#612F34]'
                }`}
              >
                <FileText className="h-2.5 w-2.5" aria-hidden="true" /> Facturar
              </button>
            )}
            {isInvoiced && canInvoice && onViewInvoice && (
              <button
                type="button"
                data-card-action
                onPointerDown={event => event.stopPropagation()}
                onClick={handleViewInvoiceClick}
                onDoubleClick={event => event.stopPropagation()}
                title="Ver factura emitida"
                className="inline-flex items-center gap-0.5 rounded border border-[#72383D]/35 bg-white px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[#72383D] hover:bg-[#F5EDE9]"
              >
                <FileText className="h-2.5 w-2.5" aria-hidden="true" /> Ver factura
              </button>
            )}
            {canExcludeNv && (
              <button
                type="button"
                data-card-action
                title="Excluir de preparación"
                onPointerDown={event => event.stopPropagation()}
                onClick={event => {
                  event.stopPropagation()
                  onExclude?.(card)
                }}
                onDoubleClick={event => event.stopPropagation()}
                className="inline-flex w-fit items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-[#8A4B4B] transition-colors hover:bg-[#8A4B4B]/10 hover:text-[#72383D]"
              >
                <Ban className="h-2.5 w-2.5" aria-hidden="true" /> Excluir
              </button>
            )}
          </div>
        </div>
      )}

      {(previousMove || nextMove) && (
        <div className="mt-1.5 flex items-center justify-between gap-1.5 border-t border-[#E8DFD5]/80 pt-1.5" data-card-action>
          {previousMove && (
            <button
              type="button"
              data-card-action
              disabled={isMoving}
              aria-label={`Mover NV ${card.nv_folio} a ${previousMove.label}`}
              title={`Mover a ${previousMove.label}`}
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation()
                void onMoveCard?.(card, previousMove.target)
              }}
              onDoubleClick={event => event.stopPropagation()}
              className="inline-flex items-center gap-1 rounded border border-[#DDD4CA] bg-white px-1.5 py-0.5 text-[9px] font-semibold text-[#6B625C] transition-colors hover:border-[#72383D]/40 hover:bg-[#F5EDE9] hover:text-[#72383D] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowLeft className="h-2.5 w-2.5" aria-hidden="true" />
              Anterior
            </button>
          )}
          {nextMove && (
            <button
              type="button"
              data-card-action
              disabled={isMoving}
              aria-label={`Mover NV ${card.nv_folio} a ${nextMove.label}`}
              title={`Mover a ${nextMove.label}`}
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation()
                void onMoveCard?.(card, nextMove.target)
              }}
              onDoubleClick={event => event.stopPropagation()}
              className="inline-flex items-center gap-1 rounded border border-[#DDD4CA] bg-white px-1.5 py-0.5 text-[9px] font-semibold text-[#6B625C] transition-colors hover:border-[#72383D]/40 hover:bg-[#F5EDE9] hover:text-[#72383D] disabled:cursor-not-allowed disabled:opacity-35"
            >
              {isMoving ? (
                <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />
              ) : (
                <>
                  Siguiente <ArrowRight className="h-2.5 w-2.5" aria-hidden="true" />
                </>
              )}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
