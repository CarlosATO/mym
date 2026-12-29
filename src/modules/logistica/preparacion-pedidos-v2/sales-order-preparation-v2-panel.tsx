'use client'

import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import Link from 'next/link'
import { AlertTriangle, ArrowLeft, ArrowUpDown, CheckCircle2, Flag, Loader2, Printer, RefreshCw, RotateCcw, Search, ShieldCheck, SlidersHorizontal, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  getPreparationBoardV2,
  getPreparationCardDetailV2,
  getPreparationPrintDataV2,
  getPreparationProfitabilitySummaryV2,
  getPreparationV2SyncHealth,
  openPreparationCardV2,
  getInvoiceReviewPreviewV2,
  getInvoiceDocumentPreviewV2,
  emitSalesOrderInvoiceV2,
  movePreparationCardV2,
  movePreparationCardsBulkV2,
  syncPreparationV2SalesOrdersFromBsale,
  verifyPreparationV2CommercialVerification,
  type PreparationCardDetailV2,
  type PreparationInvoiceDocumentPreviewV2Document,
  type PreparationInvoiceReviewPreviewV2,
  type PreparationInvoiceReviewPreviewV2Result,
  type PreparationV2SyncHealth,
  type SalesOrderPreparationCardV2,
} from '@/app/actions/logistica/sales-order-preparation-v2'
import { emitSalesOrderCreditNoteV2 } from '@/app/actions/logistica/sales-order-credit-notes-v2'
import { excludeSalesOrderPreparationNv, type SalesOrderPreparationCardInfo } from '@/app/actions/logistica/sales-order-preparation'
import { getSalesOrderPreparationMissingCostLinesV1 } from '@/app/actions/logistica/sales-order-preparation-profitability'
import {
  aggregatePreparationProfitability,
  cacheMissingCostLinesForNvs,
  countPreparationNvsWithMissingCost,
  formatPreparationProfitabilityPercent,
  getCachedMissingCostLinesForNvs,
  getMissingCostLineNvsToLoad,
  sumPreparationMissingCostNet,
  type PreparationMissingCostLineV1,
  type PreparationProfitabilitySummaryV1,
} from '@/modules/logistica/preparacion-pedidos/preparation-profitability'
import { PreparationExclusionDialog, type ExclusionConfirmInput, type ExclusionConfirmResult } from '@/modules/logistica/preparacion-pedidos/preparation-exclusion-dialog'
import { PreparationExclusionsDrawer } from '@/modules/logistica/preparacion-pedidos/preparation-exclusions-drawer'
import { PreparationMissingCostDialog } from '@/modules/logistica/preparacion-pedidos/preparation-missing-cost-dialog'
import {
  InvoiceReviewModal,
  InvoiceDocumentsDetail,
  type InvoiceEmissionUiResult,
  type InvoiceReviewSnapshot,
} from '@/modules/logistica/preparacion-pedidos/invoice-flow-ui'
import {
  buildInvoiceDraftPayload,
  type InvoiceCommercialSelection,
} from '@/modules/logistica/preparacion-pedidos/invoice-commercial'
import {
  openConfirmedInvoicePdf,
  prepareInvoicePrintWindow,
  setInvoicePrintWindowStatus,
  validateBsalePdfUrl,
} from '@/lib/integraciones/invoice-print-assistant'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import {
  PREPARATION_V2_FLOW_OPTIONS,
  PREPARATION_V2_MANUAL_INVOICED_BLOCK_MESSAGE,
  clearsPreparationV2BsaleStateOnTarget,
  getPreparationV2AdjacentMoveTarget,
  getPreparationV2PersistedStatusForTarget,
} from '@/lib/logistica/preparation-v2-movement'
import { BoundedTtlCache } from './preparation-v2-cache'
import { PreparationBoardSkeletonV2 } from './preparation-v2-skeleton'
import {
  buildPreparationComunaOptions,
  buildPreparationSellerOptions,
  formatPreparationClp,
  getPreparationCardAmount,
  getPreparationColumnSelectionIds,
  getPreparationComuna,
  matchesPreparationComunaFilter,
  matchesPreparationSearch,
  matchesPreparationSellerFilter,
  sortPreparationCards,
  sortPreparationColumnCards,
  sortRoutePreparationCards,
  summarizePreparationBoard,
  summarizePreparationSelection,
  type PreparationColumnSort,
} from './preparation-board-utils'
import { generatePreparationOrdersPdf, openPreparationOrdersPdf } from '@/lib/pdf/generate-preparation-orders-pdf'
import { SalesOrderCardV2 } from './sales-order-card-v2'
import { SalesOrderDetailV2 } from './sales-order-detail-v2'
import { BsaleChangeReviewModalV2 } from './bsale-change-review-modal-v2'
import { CreditNoteConfirmationModalV2 } from './credit-note-confirmation-modal-v2'
import { InvoiceConfirmationModalV2 } from './invoice-confirmation-modal-v2'

type KanbanColumn = {
  id: string
  title: string
  colorHeader: string
  colorBody: string
  badge: string
  dot: string
}

const COLUMNS: KanbanColumn[] = [
  {
    id: 'PENDING_ROUTE_PREP',
    title: 'Pendientes',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-amber-500',
  },
  {
    id: 'IN_PREPARATION',
    title: 'En preparación',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-blue-500',
  },
  {
    id: 'IN_AUDIT',
    title: 'En auditoría',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-purple-500',
  },
  {
    id: 'INCIDENTS',
    title: 'Incidencias',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-red-500',
  },
  {
    id: 'BLOCKED',
    title: 'Verificación pendiente',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-orange-500',
  },
  {
    id: 'READY_TO_INVOICE',
    title: 'Pendientes de facturación',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-emerald-500',
  },
  {
    id: 'INVOICED_READY_FOR_ROUTE',
    title: 'Facturado en espera de Guía de Ruta',
    colorHeader: 'bg-theme-base border-slate-300 dark:border-theme-border/80',
    colorBody: 'bg-theme-base/30',
    badge: 'bg-theme-panel border-slate-300 dark:border-theme-border/80 text-theme-text',
    dot: 'bg-sky-500',
  },
]

const BOARD_CACHE_KEY = 'preparation-board-v2'
const BOARD_CACHE_MAX_ENTRIES = 4
const BOARD_CACHE_TTL_MS = 15_000
const CARD_DETAIL_CACHE_MAX_ENTRIES = 12
const CARD_DETAIL_CACHE_TTL_MS = 30_000
const PROFITABILITY_CACHE_MAX_ENTRIES = 512
const PROFITABILITY_CACHE_TTL_MS = 60_000
const INVOICE_PREVIEW_CACHE_MAX_ENTRIES = 16
const INVOICE_PREVIEW_CACHE_TTL_MS = 30_000
const INVOICE_DOCUMENT_CACHE_MAX_ENTRIES = 16
const INVOICE_DOCUMENT_CACHE_TTL_MS = 45_000
const MOVE_NOTICE_DURATION_MS = 4000
const ROUTE_OPEN_PERF_STORAGE_KEY = 'mym.route-open-performance'

function isStaleCardDetailError(message: string | null | undefined): boolean {
  if (!message) return false
  return /tarjeta no encontrada|ya no está disponible en el tablero/i.test(message)
}

function uniquePreparationCardsById(cards: SalesOrderPreparationCardV2[]): SalesOrderPreparationCardV2[] {
  const seen = new Set<string>()
  const deduped: SalesOrderPreparationCardV2[] = []
  for (const card of cards) {
    if (!card.card_id || seen.has(card.card_id)) continue
    seen.add(card.card_id)
    deduped.push(card)
  }
  return deduped
}

function applyPreparationCardDetailToBoardCards(
  current: SalesOrderPreparationCardV2[],
  detail: PreparationCardDetailV2,
): SalesOrderPreparationCardV2[] {
  const detailCardId = detail.card.card_id
  return current.map(card => {
    if (card.card_id !== detailCardId) return card
    return {
      ...card,
      ...detail.card,
      lines_count: detail.lines.length,
      client_commercial_status: card.client_commercial_status,
      client_commercially_blocked: card.client_commercially_blocked,
      client_commercial_verified_at: card.client_commercial_verified_at,
      has_bsale_change: detail.has_bsale_change,
      bsale_change_diff: detail.bsale_change_diff,
      open_commercial_incident_count: card.open_commercial_incident_count,
      invoice_attempt_status: card.invoice_attempt_status,
      credit_note_attempt_status: card.credit_note_attempt_status,
      audit_locked_by_user_id: card.audit_locked_by_user_id,
      audit_locked_by_user_name: card.audit_locked_by_user_name,
      audit_assigned_auditor_user_name: card.audit_assigned_auditor_user_name,
    }
  })
}

type BoardCacheEntry = {
  cards: SalesOrderPreparationCardV2[]
  isOperatorBodega: boolean
  isSuperUsuario: boolean
  canManagePreparation: boolean
  canManageExclusions: boolean
  canViewExclusions: boolean
  viewerUserId: string | null
  savedAt: number
}

function closePrintWindow(target: Window | null) {
  try {
    if (target && !target.closed) target.close()
  } catch {
    // El navegador puede bloquear el cierre; no es un error operacional.
  }
}

function toPreparationPdfCard(card: SalesOrderPreparationCardV2): SalesOrderPreparationCardInfo {
  return {
    card_id: card.card_id,
    company_id: card.company_id,
    status: card.status,
    priority: card.priority,
    assigned_user_id: card.assigned_user_id,
    assigned_user_name: card.assigned_user_name,
    locked_by_user_id: card.locked_by_user_id,
    locked_by_user_name: card.locked_by_user_name,
    locked_at: card.locked_at,
    route_date: card.route_date,
    normalized_city: card.normalized_city,
    nv_bsale_id: card.nv_bsale_id,
    nv_folio: card.nv_folio,
    nv_emission_date: card.nv_emission_date ?? '',
    nv_generation_date: card.nv_generation_date ?? '',
    client_name: card.client_name ?? '',
    city_raw: card.city_raw,
    municipality_raw: card.municipality_raw,
    address_raw: card.address_raw,
    seller_bsale_id: card.seller_bsale_id,
    seller_name: card.seller_name,
    total_quantity: card.total_quantity,
    total_amount: card.total_amount,
    net_amount: card.net_amount,
    tax_amount: card.tax_amount,
    gross_amount: card.gross_amount,
    invoice_folio: card.invoice_folio,
    is_invoiced: card.is_invoiced,
    created_at: card.created_at ?? '',
    updated_at: card.updated_at ?? '',
  }
}

function formatInvoiceBlockerLabel(code: string): string {
  if (code.startsWith('COMMERCIAL_RECONCILIATION_REQUIRED')) {
    const reason = code.includes(':') ? code.slice(code.indexOf(':') + 1) : ''
    if (reason === 'PREPARED_QUANTITY_MISMATCH') return 'Las cantidades preparadas no coinciden con las cantidades de la NV vigente.'
    if (reason === 'PHYSICAL_AUDIT_NOT_CLOSED') return 'La auditoría física de la tarjeta no está cerrada.'
    if (reason === 'OPEN_COMMERCIAL_INCIDENTS') return 'La tarjeta mantiene incidentes comerciales abiertos.'
    if (reason === 'COMMERCIAL_SYNC_NOT_VERIFIED') return 'La sincronización comercial de la NV no está verificada.'
    if (reason === 'COMMERCIAL_VERIFICATION_PENDING') return 'La verificación comercial de la NV vigente contra la auditoría cerrada está pendiente. Pulsa Verificar en la tarjeta para reintentarla.'
    if (reason === 'CANONICAL_IDENTITY_MISMATCH') return 'La identidad canónica de la NV no coincide.'
    if (reason === 'PREPARATION_LINES_NOT_AVAILABLE') return 'No hay líneas de preparación disponibles para validar la NV.'
    if (reason === 'NUMBER_OF_DIFFERENCES') return 'Hay diferencias comerciales sin reconciliar.'
    return reason
      ? `Consistencia comercial pendiente: ${reason.replaceAll('_', ' ').toLowerCase()}.`
      : 'Debe reconciliar la consistencia comercial de la NV antes de facturar.'
  }
  const labels: Record<string, string> = {
    BLOCKED_BY_BSALE_CHANGE: 'Debes aceptar los cambios Bsale antes de facturar.',
    STATUS_NOT_AUDITED: 'La tarjeta no está en estado AUDITED (Pendientes de facturación).',
    CARD_NOT_FOUND: 'No se encontró la tarjeta solicitada.',
    CURRENT_DOCUMENT_NOT_FOUND: 'No se encontró la NV vigente en el espejo Bsale.',
    DOCUMENT_TYPE_NOT_SALES_ORDER: 'El documento vigente no corresponde a una Nota de Venta.',
    BSALE_STATE_NOT_ACTIVE: 'La NV vigente no está activa en Bsale.',
    CLIENT_INVALID: 'El cliente de la NV no es válido.',
    OFFICE_INVALID: 'La oficina de la NV no es válida.',
    NOT_READY_CONTRACT: 'Falta asignar condición de venta en Bsale. Es obligatorio hacerlo antes de facturar.',
    OPEN_COMMERCIAL_INCIDENTS: 'La tarjeta tiene incidentes comerciales abiertos.',
    CLIENT_INVOICE_DATA_MISSING: 'Falta completar la ficha del cliente en Bsale antes de facturar.',
    DETAILS_MISSING: 'La NV vigente no tiene detalle facturable.',
    ZERO_BILLABLE_SALDO: 'La NV no tiene saldo facturable disponible.',
    ALREADY_INVOICED: 'La NV ya registra una factura confirmada.',
    INVOICE_IN_PROGRESS: 'Existe un intento de facturación en curso.',
    RECONCILIATION_REQUIRED: 'Existe un intento de facturación pendiente de conciliación.',
    BSALE_CHANGE_CHECK_FAILED: 'No se pudo verificar el estado de cambios Bsale.',
    PREVALIDATION_UNAVAILABLE: 'No se pudo ejecutar la prevalidación de facturación.',
    PREVALIDATION_NOT_READY: 'La NV no superó la prevalidación de facturación.',
    ATTEMPT_LOOKUP_FAILED: 'No se pudo revisar el estado de intentos de facturación.',
    CURRENT_BSALE_NV_ID_REQUIRED: 'La tarjeta no tiene una NV vigente válida.',
    CURRENT_BSALE_NV_ID_MISMATCH: 'La NV vigente cambió durante la validación.',
    PREVIEW_UNAVAILABLE: 'No se pudo cargar la vista previa de facturación.',
    ERROR: 'Ocurrió un error al preparar la facturación.',
    UNAUTHORIZED: 'No autorizado para facturación.',
    NOT_AUDITED: 'La tarjeta no está en estado AUDITED (Pendientes de facturación).',
  }
  if (labels[code]) return labels[code]
  if (code.startsWith('INVALID_QUANTITY')) return 'La NV tiene una cantidad inválida en una de sus líneas.'
  if (code.startsWith('OVERCONSUMED')) return 'Una línea de la NV ya fue consumida por otra factura.'
  if (code.startsWith('PREVALIDATION_RPC_FAILED')) return 'Falló la consulta de prevalidación de facturación.'
  return 'Bloqueo de prevalidación de facturación.'
}

function formatClientInvoiceDataMissingMessage(labels: string[] | undefined): string {
  const uniqueLabels = [...new Set((labels ?? []).filter(label => typeof label === 'string' && label.trim().length > 0))]
  const detail = uniqueLabels.length > 0
    ? `Falta completar en Bsale: ${uniqueLabels.join(', ')}.`
    : 'Falta completar la ficha del cliente en Bsale.'
  return `${detail} Corrige la ficha del cliente, pulsa Actualizar y vuelve a intentar facturar.`
}

function describeInvoiceAttemptForBlocker(attempt: PreparationInvoiceReviewPreviewV2['attempt'] | null): string | null {
  if (!attempt) return null
  if (!['SUBMITTING', 'UNKNOWN', 'RECONCILIATION_REQUIRED', 'CONFIRMED'].includes(attempt.status)) return null
  const parts = [`Intento ${attempt.id}`, `estado ${attempt.status}`]
  if (attempt.bsale_invoice_number) parts.push(`Factura #${attempt.bsale_invoice_number}`)
  if (attempt.last_error) parts.push(attempt.last_error)
  return parts.join(' · ')
}

function getPreparationV2ColumnId(card: SalesOrderPreparationCardV2): string {
  // En V2 la etapa Pendientes de facturación corresponde al estado físico AUDITED.
  if (card.status === 'AUDITED') return 'READY_TO_INVOICE'
  if (card.status === 'READY_TO_INVOICE') return 'READY_TO_INVOICE'
  return COLUMNS.some(column => column.id === card.status) ? card.status : 'BLOCKED'
}

function getMoveTargetLabel(targetStatus: string): string {
  return PREPARATION_V2_FLOW_OPTIONS.find(option => option.value === targetStatus)?.label ?? targetStatus
}

function getPreparationV2DropTargets(card: SalesOrderPreparationCardV2 | null): Set<string> {
  const targets = new Set<string>()
  if (!card) return targets
  if (
    card.status === 'AUDITED'
    || card.status === 'READY_TO_INVOICE'
    || card.status === 'INVOICED_READY_FOR_ROUTE'
    || card.invoice_cancelled_by_credit_note === true
  ) return targets
  for (const direction of [-1, 1] as const) {
    const move = getPreparationV2AdjacentMoveTarget(card.status, direction)
    if (!move) continue
    // Facturado sólo se alcanza emitiendo factura; Pendientes de facturación
    // (persisted AUDITED) tampoco se mueve por arrastre (backend V2 lo bloquea).
    if (
      move.target === 'INVOICED_READY_FOR_ROUTE'
      || move.target === 'READY_TO_INVOICE'
    ) continue
    targets.add(move.target)
  }
  return targets
}

function isPreparationV2ValidDropTarget(card: SalesOrderPreparationCardV2 | null, targetColumnId: string): boolean {
  return getPreparationV2DropTargets(card).has(targetColumnId)
}

function getConfirmedInvoiceIdsForRouteGuide(
  documents: PreparationInvoiceDocumentPreviewV2Document[],
): number[] {
  return [...new Set(documents
    .filter(document => (
      document.status === 'CONFIRMED'
      && document.document_status !== 'CANCELLED'
      && document.credit_note_cancelled !== true
      && Number.isSafeInteger(Number(document.invoice_bsale_id))
      && Number(document.invoice_bsale_id) > 0
    ))
    .map(document => Number(document.invoice_bsale_id)))]
}

function navigateToRouteGuides(invoiceIds: number[]): void {
  if (invoiceIds.length === 0) return
  if (process.env.NODE_ENV === 'development') {
    try {
      sessionStorage.setItem(ROUTE_OPEN_PERF_STORAGE_KEY, JSON.stringify({ startedAt: Date.now() }))
      console.debug('[route-open] navigation-start')
    } catch {
      // Storage may be unavailable in privacy-restricted browser contexts.
    }
  }
  const params = new URLSearchParams({ tab: 'movimientos', action: 'guias_ruta' })
  invoiceIds.forEach(invoiceId => params.append('invoice_bsale_id', String(invoiceId)))
  window.location.assign(`/dashboard/logistica?${params.toString()}`)
}

function InlineMetric({
  label,
  value,
  title,
  accent = false,
  loading = false,
  onClick,
  ariaLabel,
}: {
  label: string
  value: string | number
  title?: string
  accent?: boolean
  loading?: boolean
  onClick?: () => void
  ariaLabel?: string
}) {
  const content = (
    <>
      <span className="text-[#6B625C]">{label}:</span>
      {loading ? (
        <span className="preparation-skeleton inline-block h-2.5 w-10 rounded align-middle" aria-hidden="true" />
      ) : (
        <span className={`font-semibold ${accent ? 'text-[#72383D]' : 'text-[#322D29]'}`}>{value}</span>
      )}
    </>
  )
  if (onClick && !loading) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title}
        aria-label={ariaLabel}
        className="inline-flex shrink-0 cursor-pointer items-baseline gap-1 whitespace-nowrap rounded text-left tabular-nums hover:text-[#72383D] hover:underline decoration-[#72383D]/40 underline-offset-2 focus:outline-none focus-visible:ring-1 focus-visible:ring-[#72383D]/40"
      >
        {content}
      </button>
    )
  }
  return (
    <span title={title} className="inline-flex shrink-0 items-baseline gap-1 whitespace-nowrap tabular-nums">
      {content}
    </span>
  )
}

function KanbanColumnV2({
  column,
  cards,
  columnAmount,
  activeDragCard,
  columnSort,
  onColumnSortChange,
  selectedCardIds,
  onToggleSelected,
  onSelectAll,
  onOpenCard,
  onReviewBsaleChange,
  onMoveCard,
  movingCardIds,
  viewerUserId,
  isSuperUsuario,
  profitabilityByNv,
  canVerifyClientCommercial,
  onClientCommercialStatusChange,
  canVerifyCommercialVerification,
  verifyingCommercialCardIds,
  onVerifyCommercialVerification,
  canInvoice,
  onInvoice,
  onViewInvoice,
  canManageExclusions,
  onExclude,
  onOpenMissingCost,
}: {
  column: KanbanColumn
  cards: SalesOrderPreparationCardV2[]
  columnAmount: number
  activeDragCard: SalesOrderPreparationCardV2 | null
  columnSort: PreparationColumnSort
  onColumnSortChange: (sort: PreparationColumnSort) => void
  selectedCardIds: Set<string>
  onToggleSelected: (card: SalesOrderPreparationCardV2) => void
  onSelectAll: () => void
  onOpenCard: (card: SalesOrderPreparationCardV2) => void
  onReviewBsaleChange: (card: SalesOrderPreparationCardV2) => void
  onMoveCard: (card: SalesOrderPreparationCardV2, targetStatus: string) => void | Promise<void>
  movingCardIds: Set<string>
  viewerUserId: string | null
  isSuperUsuario: boolean
  profitabilityByNv: Record<string, PreparationProfitabilitySummaryV1>
  canVerifyClientCommercial: boolean
  onClientCommercialStatusChange: (cardId: string, result: {
    status: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
    commerciallyBlocked: boolean | null
    verifiedAt: string
  }) => void
  canVerifyCommercialVerification: boolean
  verifyingCommercialCardIds: Set<string>
  onVerifyCommercialVerification: (card: SalesOrderPreparationCardV2) => void
  canInvoice: boolean
  onInvoice: (card: SalesOrderPreparationCardV2) => void
  onViewInvoice: (card: SalesOrderPreparationCardV2) => void
  canManageExclusions: boolean
  onExclude: (card: SalesOrderPreparationCardV2) => void
  onOpenMissingCost?: () => void
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column.id })
  const isDragging = Boolean(activeDragCard)
  const isValidTarget = isPreparationV2ValidDropTarget(activeDragCard, column.id)
  const isSourceColumn = activeDragCard
    ? getPreparationV2ColumnId(activeDragCard) === column.id
    : false
  const isValidHover = isDragging && isOver && isValidTarget
  const isInvalidHover = isDragging && isOver && !isValidTarget && !isSourceColumn
  const [sortMenuOpen, setSortMenuOpen] = useState(false)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const selectableCards = getPreparationColumnSelectionIds(column.id, cards)
  const selectedCount = selectableCards.filter(cardId => selectedCardIds.has(cardId)).length
  const allSelected = selectableCards.length > 0 && selectedCount === selectableCards.length
  const partiallySelected = selectedCount > 0 && !allSelected

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = partiallySelected
  }, [partiallySelected])
  const sortOptions: Array<{ value: PreparationColumnSort; label: string }> = [
    { value: 'default', label: 'Orden original' },
    { value: 'nvAsc', label: 'NV ascendente' },
    { value: 'nvDesc', label: 'NV descendente' },
    { value: 'dateAsc', label: 'Fecha ascendente' },
    { value: 'dateDesc', label: 'Fecha descendente' },
    { value: 'clientAsc', label: 'Cliente A–Z' },
    { value: 'comunaAsc', label: 'Comuna A–Z' },
    { value: 'amountAsc', label: 'Monto ascendente' },
    { value: 'amountDesc', label: 'Monto descendente' },
    ...(column.id === 'INVOICED_READY_FOR_ROUTE'
      ? [{ value: 'invoiceAsc' as const, label: 'Factura ascendente' }, { value: 'invoiceDesc' as const, label: 'Factura descendente' }]
      : []),
  ]

  return (
    <section
      ref={setNodeRef}
      aria-label={`Columna ${column.title}`}
      className={`flex h-full w-[300px] min-w-[300px] max-w-[300px] shrink-0 flex-col overflow-hidden rounded-lg border transition-[opacity,transform] duration-150 ${
        isValidHover
          ? 'border-[#72383D] bg-[#F3ECE5] ring-2 ring-[#72383D]/25 shadow-md scale-[1.005]'
          : isInvalidHover
            ? 'border-[#B8ABA0] bg-[#EFE9E1] opacity-70'
            : isDragging && isValidTarget
              ? 'border-[#72383D]/45 bg-[#F8F5F1] shadow-xs'
              : 'border-[#DDD4CA] bg-[#F8F5F1] shadow-xs'
      }`}
    >
      <div className="relative sticky top-0 z-10 border-b border-[#DDD4CA] bg-white/90 px-2.5 py-1.5 backdrop-blur-xs">
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`h-2 w-2 shrink-0 rounded-full ${column.dot}`} />
            <h3 className="truncate text-[10px] font-bold uppercase tracking-wider text-[#322D29]">{column.title}</h3>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <span className="flex h-4 min-w-[18px] items-center justify-center rounded-full bg-[#EAE3DA] px-1.5 text-[10px] font-bold tabular-nums text-[#6B625C]">{cards.length}</span>
            {(column.id === 'PENDING_ROUTE_PREP' || column.id === 'INVOICED_READY_FOR_ROUTE') && (
              <label
                className="inline-flex shrink-0 cursor-pointer select-none items-center gap-1 text-[9px] font-semibold text-[#6B625C]"
                title={selectableCards.length === 0 ? 'No hay tarjetas elegibles' : 'Seleccionar tarjetas visibles'}
              >
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  checked={allSelected}
                  disabled={selectableCards.length === 0}
                  aria-checked={partiallySelected ? 'mixed' : allSelected}
                  aria-label={`Seleccionar todas las tarjetas de ${column.title}`}
                  onChange={onSelectAll}
                  className="h-3 w-3 rounded accent-[#72383D]"
                />
                <span>Todos</span>
              </label>
            )}
            <button
              type="button"
              aria-label={`Ordenar columna ${column.title}`}
              aria-expanded={sortMenuOpen}
              title="Ordenar columna"
              onClick={() => setSortMenuOpen(value => !value)}
              className={`inline-flex h-5 w-5 items-center justify-center rounded text-[#6B625C] transition-colors hover:bg-[#F5F0EA] hover:text-[#72383D] ${columnSort !== 'default' ? 'bg-[#F5EDE9] text-[#72383D]' : ''}`}
            >
              <ArrowUpDown className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        </div>
        <p className={`mt-0.5 truncate pl-3.5 text-[10px] font-semibold tabular-nums ${
          isValidHover
            ? 'text-[#72383D]'
            : isInvalidHover
              ? 'text-[#8A6A5A]'
              : 'text-[#6B625C]'
        }`}>
          {isValidHover
            ? 'Soltar aquí'
            : isInvalidHover
              ? 'Destino no permitido'
              : formatPreparationClp(columnAmount)}
        </p>
        {sortMenuOpen && (
          <div role="menu" aria-label={`Orden de ${column.title}`} className="absolute right-2 top-8 z-30 w-44 rounded-md border border-[#D1C7BD] bg-white p-1 shadow-lg">
            {sortOptions.map(option => (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={columnSort === option.value}
                onClick={() => {
                  onColumnSortChange(option.value)
                  setSortMenuOpen(false)
                }}
                className={`flex w-full items-center rounded px-2 py-1.5 text-left text-[10px] font-medium ${
                  columnSort === option.value ? 'bg-[#F5EDE9] font-semibold text-[#72383D]' : 'text-[#322D29] hover:bg-[#F8F5F1]'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-2">
        {cards.length === 0 && (
          <div className="flex min-h-[72px] items-center justify-center rounded-md border border-dashed border-[#DDD4CA] bg-white/40">
            <p className="text-[11px] font-medium text-[#322D29]/40">Sin pedidos</p>
          </div>
        )}
        {cards.map((card, index) => {
          const comuna = getPreparationComuna(card)
          const previousComuna = index > 0 ? getPreparationComuna(cards[index - 1]) : ''
          const showComunaDivider = (columnSort === 'comunaAsc') && comuna !== previousComuna

          return (
            <Fragment key={card.card_id}>
              {showComunaDivider && (
                <div className="flex items-center gap-1.5 pt-1.5 first:pt-0" title={`Comuna: ${comuna}`}>
                  <span className="rounded border border-[#72383D]/20 bg-[#F5EDE9] px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[#72383D]">
                    {comuna}
                  </span>
                  <span className="h-px flex-1 bg-[#DDD4CA]" />
                </div>
              )}
              <SalesOrderCardV2
                card={card}
                selectable={card.status === 'PENDING_ROUTE_PREP' || card.status === 'INVOICED_READY_FOR_ROUTE'}
                selected={selectedCardIds.has(card.card_id)}
                onToggleSelected={onToggleSelected}
                onOpen={() => onOpenCard(card)}
                onReviewBsaleChange={onReviewBsaleChange}
                onMoveCard={onMoveCard}
                isMoving={movingCardIds.has(card.card_id)}
                viewerUserId={viewerUserId}
                isSuperUsuario={isSuperUsuario}
                costStatus={profitabilityByNv[String(card.nv_bsale_id)]?.cost_status ?? null}
                canVerifyClientCommercial={canVerifyClientCommercial}
                onClientCommercialStatusChange={onClientCommercialStatusChange}
                canVerifyCommercialVerification={canVerifyCommercialVerification}
                isVerifyingCommercialVerification={verifyingCommercialCardIds.has(card.card_id)}
                onVerifyCommercialVerification={onVerifyCommercialVerification}
                canInvoice={canInvoice}
                onInvoice={onInvoice}
                onViewInvoice={onViewInvoice}
                canManageExclusions={canManageExclusions}
                onExclude={onExclude}
                onMissingCostClick={onOpenMissingCost}
              />
            </Fragment>
          )
        })}
      </div>
    </section>
  )
}

export function SalesOrderPreparationV2Panel({
  initialCards = null,
  initialError = null,
  initialIsOperatorBodega = false,
  initialIsSuperUsuario = false,
  initialCanManagePreparation = false,
  initialCanManageExclusions = false,
  initialCanViewExclusions = false,
  initialViewerUserId = null,
}: {
  initialCards?: SalesOrderPreparationCardV2[] | null
  initialError?: string | null
  initialIsOperatorBodega?: boolean
  initialIsSuperUsuario?: boolean
  initialCanManagePreparation?: boolean
  initialCanManageExclusions?: boolean
  initialCanViewExclusions?: boolean
  initialViewerUserId?: string | null
} = {}) {
  const hasInitialCards = Array.isArray(initialCards)
  const [cards, setCards] = useState<SalesOrderPreparationCardV2[]>(() => uniquePreparationCardsById(initialCards ?? []))
  const [isOperatorBodega, setIsOperatorBodega] = useState(initialIsOperatorBodega)
  const [isSuperUsuario, setIsSuperUsuario] = useState(initialIsSuperUsuario)
  const [canManagePreparation, setCanManagePreparation] = useState(initialCanManagePreparation)
  const [canManageExclusions, setCanManageExclusions] = useState(initialCanManageExclusions)
  const [canViewExclusions, setCanViewExclusions] = useState(initialCanViewExclusions)
  const [viewerUserId, setViewerUserId] = useState<string | null>(initialViewerUserId ?? null)
  const [boardError, setBoardError] = useState<string | null>(initialError)
  const [loading, setLoading] = useState(!hasInitialCards)
  const [refreshing, setRefreshing] = useState(false)
  const [syncingBsale, setSyncingBsale] = useState(false)
  const [bsaleSyncNotice, setBsaleSyncNotice] = useState<string | null>(null)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null)
  const [syncHealth, setSyncHealth] = useState<PreparationV2SyncHealth | null>(null)

  const [searchTerm, setSearchTerm] = useState('')
  const [selectedComunas, setSelectedComunas] = useState<Set<string>>(new Set())
  const [filterSellerKey, setFilterSellerKey] = useState('')
  const [columnSorts, setColumnSorts] = useState<Record<string, PreparationColumnSort>>({})
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null)
  const [selectedCardDetail, setSelectedCardDetail] = useState<PreparationCardDetailV2 | null>(null)
  const [loadingCardDetail, setLoadingCardDetail] = useState(false)
  const [cardDetailError, setCardDetailError] = useState<string | null>(null)
  const [reviewBsaleChangeCardId, setReviewBsaleChangeCardId] = useState<string | null>(null)
  const [reviewBsaleChangeCardSnapshot, setReviewBsaleChangeCardSnapshot] = useState<SalesOrderPreparationCardV2 | null>(null)
  const [selectedCardIds, setSelectedCardIds] = useState<Set<string>>(new Set())
  const [isBulkPrinting, setIsBulkPrinting] = useState(false)
  const [bulkPrintError, setBulkPrintError] = useState<string | null>(null)
  const [preparingRouteGuide, setPreparingRouteGuide] = useState(false)
  const [movingCardIds, setMovingCardIds] = useState<Set<string>>(new Set())
  const [verifyingCommercialCardIds, setVerifyingCommercialCardIds] = useState<Set<string>>(new Set())
  const [activeDragCard, setActiveDragCard] = useState<SalesOrderPreparationCardV2 | null>(null)
  const [moveNotice, setMoveNotice] = useState<{ tone: 'success' | 'warning' | 'error'; message: string } | null>(null)
  const [profitabilityByNv, setProfitabilityByNv] = useState<Record<string, PreparationProfitabilitySummaryV1>>({})
  const [profitabilityLoading, setProfitabilityLoading] = useState(false)
  const [profitabilityError, setProfitabilityError] = useState<string | null>(null)
  const [profitabilityVersion, setProfitabilityVersion] = useState(0)
  const [missingCostOpen, setMissingCostOpen] = useState(false)
  const [missingCostRows, setMissingCostRows] = useState<PreparationMissingCostLineV1[]>([])
  const [missingCostLoading, setMissingCostLoading] = useState(false)
  const [missingCostError, setMissingCostError] = useState<string | null>(null)
  const [excludeCard, setExcludeCard] = useState<SalesOrderPreparationCardV2 | null>(null)
  const [exclusionsOpen, setExclusionsOpen] = useState(false)
  const [exclusionsVersion, setExclusionsVersion] = useState(0)
  const [invoiceReviewOpen, setInvoiceReviewOpen] = useState(false)
  const [invoiceConfirmationOpen, setInvoiceConfirmationOpen] = useState(false)
  const [invoiceReviewLoading, setInvoiceReviewLoading] = useState(false)
  const [invoiceReviewError, setInvoiceReviewError] = useState<string | null>(null)
  const [invoiceReviewSnapshot, setInvoiceReviewSnapshot] = useState<InvoiceReviewSnapshot | null>(null)
  const [invoiceBlockerOpen, setInvoiceBlockerOpen] = useState(false)
  const [invoiceBlockerTitle, setInvoiceBlockerTitle] = useState('Facturación bloqueada')
  const [invoiceBlockerCodes, setInvoiceBlockerCodes] = useState<string[]>([])
  const [invoiceBlockerDetail, setInvoiceBlockerDetail] = useState<string | null>(null)
  const [invoiceDocumentsOpen, setInvoiceDocumentsOpen] = useState(false)
  const [invoiceDocumentsLoading, setInvoiceDocumentsLoading] = useState(false)
  const [invoiceDocumentsError, setInvoiceDocumentsError] = useState<string | null>(null)
  const [invoiceDocuments, setInvoiceDocuments] = useState<PreparationInvoiceDocumentPreviewV2Document[]>([])
  const [invoiceDocumentsCard, setInvoiceDocumentsCard] = useState<SalesOrderPreparationCardV2 | null>(null)
  const [creditNoteOpen, setCreditNoteOpen] = useState(false)
  const [creditNoteDocument, setCreditNoteDocument] = useState<PreparationInvoiceDocumentPreviewV2Document | null>(null)
  const [openingCreditNoteCardId, setOpeningCreditNoteCardId] = useState<string | null>(null)
  const creditNotePdfUrlRef = useRef<string | null>(null)
  const movingCardIdsRef = useRef<Set<string>>(new Set())
  const verifyingCommercialCardIdsRef = useRef<Set<string>>(new Set())
  const bulkPrintingRef = useRef(false)

  const [cache] = useState(() => new BoundedTtlCache<BoardCacheEntry>({
    maxEntries: BOARD_CACHE_MAX_ENTRIES,
    ttlMs: BOARD_CACHE_TTL_MS,
  }))
  const [detailCache] = useState(() => new BoundedTtlCache<PreparationCardDetailV2>({
    maxEntries: CARD_DETAIL_CACHE_MAX_ENTRIES,
    ttlMs: CARD_DETAIL_CACHE_TTL_MS,
  }))
  const [profitabilityCache] = useState(() => new BoundedTtlCache<PreparationProfitabilitySummaryV1>({
    maxEntries: PROFITABILITY_CACHE_MAX_ENTRIES,
    ttlMs: PROFITABILITY_CACHE_TTL_MS,
  }))
  const [invoicePreviewCache] = useState(() => new BoundedTtlCache<PreparationInvoiceReviewPreviewV2>({
    maxEntries: INVOICE_PREVIEW_CACHE_MAX_ENTRIES,
    ttlMs: INVOICE_PREVIEW_CACHE_TTL_MS,
  }))
  const [invoiceDocumentCache] = useState(() => new BoundedTtlCache<PreparationInvoiceDocumentPreviewV2Document[]>({
    maxEntries: INVOICE_DOCUMENT_CACHE_MAX_ENTRIES,
    ttlMs: INVOICE_DOCUMENT_CACHE_TTL_MS,
  }))
  const requestSeqRef = useRef(0)
  const boardMutationVersionRef = useRef(0)
  const pendingBoardOptimisticRef = useRef(0)
  const openingCreditNoteCardIdsRef = useRef<Set<string>>(new Set())
  const detailRequestSeqRef = useRef(0)
  const profitabilitySeqRef = useRef(0)
  const profitabilityInFlightRef = useRef<Set<string>>(new Set())
  const missingCostSeqRef = useRef(0)
  const invoicePreviewSeqRef = useRef(0)
  const invoiceDocumentSeqRef = useRef(0)
  const invoiceDocumentInFlightRef = useRef(new Map<string, Promise<PreparationInvoiceDocumentPreviewV2Document[]>>())
  const preparingRouteGuideRef = useRef(false)
  const manualSyncInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const dndSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
  )

  const beginBoardOptimisticMutation = useCallback(() => {
    boardMutationVersionRef.current += 1
    cache.delete(BOARD_CACHE_KEY)
  }, [cache])

  const loadBoard = useCallback(async ({ force = false, showSpinner = false }: { force?: boolean; showSpinner?: boolean } = {}) => {
    const seq = ++requestSeqRef.current
    const mutationVersion = boardMutationVersionRef.current
    const pendingOptimisticAtStart = pendingBoardOptimisticRef.current
    const isBoardResponseCurrent = () => (
      mountedRef.current
      && seq === requestSeqRef.current
      && mutationVersion === boardMutationVersionRef.current
      && pendingOptimisticAtStart === 0
      && pendingBoardOptimisticRef.current === 0
    )
    if (force) {
      cache.delete(BOARD_CACHE_KEY)
      detailCache.clear()
      profitabilityCache.clear()
      invoicePreviewCache.clear()
      invoiceDocumentCache.clear()
      setProfitabilityVersion(current => current + 1)
    }
    if (showSpinner) setLoading(true)
    setRefreshing(true)
    try {
      if (!force) {
        const cached = cache.get(BOARD_CACHE_KEY)
        if (cached) {
          if (!isBoardResponseCurrent()) return
          setCards(uniquePreparationCardsById(cached.cards))
          setIsOperatorBodega(cached.isOperatorBodega)
          setIsSuperUsuario(cached.isSuperUsuario)
          setCanManagePreparation(cached.canManagePreparation)
          setCanManageExclusions(cached.canManageExclusions)
          setCanViewExclusions(cached.canViewExclusions)
          setViewerUserId(cached.viewerUserId ?? null)
          setLastUpdatedAt(cached.savedAt)
          setBoardError(null)
          return
        }
      }

      const result = await getPreparationBoardV2()
      if (!isBoardResponseCurrent()) return
      setIsOperatorBodega(result.isOperatorBodega)
      setIsSuperUsuario(result.isSuperUsuario)
      setCanManagePreparation(result.canManagePreparation)
      setCanManageExclusions(result.canManageExclusions)
      setCanViewExclusions(result.canViewExclusions)
      setViewerUserId(result.viewer_user_id ?? null)
      const normalizedCards = uniquePreparationCardsById(result.data)
      if (result.error) {
        setBoardError(result.error)
        if (normalizedCards.length > 0) setCards(normalizedCards)
        return
      }
      const now = Date.now()
      setCards(normalizedCards)
      setSelectedCardIds(current => {
        if (current.size === 0) return current
        const selectableIds = new Set(
          normalizedCards
            .filter(card => card.status === 'PENDING_ROUTE_PREP' || card.status === 'INVOICED_READY_FOR_ROUTE')
            .map(card => card.card_id),
        )
        return new Set([...current].filter(cardId => selectableIds.has(cardId)))
      })
      setBoardError(null)
      setLastUpdatedAt(now)
      cache.set(BOARD_CACHE_KEY, {
        cards: normalizedCards,
        isOperatorBodega: result.isOperatorBodega,
        isSuperUsuario: result.isSuperUsuario,
        canManagePreparation: result.canManagePreparation,
        canManageExclusions: result.canManageExclusions,
        canViewExclusions: result.canViewExclusions,
        viewerUserId: result.viewer_user_id ?? null,
        savedAt: now,
      })
    } catch (error) {
      if (!isBoardResponseCurrent()) return
      setBoardError(error instanceof Error ? error.message : 'No se pudo cargar el tablero de Preparación V2.')
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [cache, detailCache, profitabilityCache, invoicePreviewCache, invoiceDocumentCache])

  const loadSyncHealth = useCallback(async () => {
    try {
      const health = await getPreparationV2SyncHealth()
      if (mountedRef.current) setSyncHealth(health)
    } catch (error) {
      console.error('[loadSyncHealth] error:', error)
      if (mountedRef.current) {
        setSyncHealth({
          label: 'Atrasado',
          tone: 'warning',
          status: null,
          trigger: null,
          startedAt: null,
          completedAt: null,
          ageMinutes: null,
          errorMessage: 'No se pudo consultar el estado del sync de Bsale.',
        })
      }
    }
  }, [])

  // Force-clear the board caches, reload the read model and re-run Bsale change detection.
  const handleManualRefresh = useCallback(async () => {
    if (manualSyncInFlightRef.current) return
    manualSyncInFlightRef.current = true
    setSyncingBsale(true)
    setBsaleSyncNotice(null)
    let syncWarning: string | null = null
    try {
      const result = await syncPreparationV2SalesOrdersFromBsale()
      if (!result.ok) {
        syncWarning = `${result.error ?? 'No se pudo sincronizar con Bsale.'} Se recargó el tablero con los datos locales disponibles.`
      } else if (result.status === 'PARTIAL' && result.error) {
        syncWarning = `${result.error} Se recargó el tablero con los datos disponibles.`
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error desconocido'
      syncWarning = `No se pudo sincronizar con Bsale (${message}). Se recargó el tablero con los datos locales disponibles.`
    } finally {
      try {
        await loadBoard({ force: true })
        await loadSyncHealth()
      } finally {
        manualSyncInFlightRef.current = false
        if (mountedRef.current) {
          setSyncingBsale(false)
          if (syncWarning) {
            setBsaleSyncNotice(syncWarning)
            toast.warning(syncWarning, { id: 'preparation-v2-bsale-sync-warning' })
          }
        }
      }
    }
  }, [loadBoard, loadSyncHealth])

  useEffect(() => {
    mountedRef.current = true
    const healthTimer = window.setTimeout(() => {
      void loadSyncHealth()
    }, 0)
    if (hasInitialCards) {
      cache.set(BOARD_CACHE_KEY, {
        cards: uniquePreparationCardsById(initialCards ?? []),
        isOperatorBodega: initialIsOperatorBodega,
        isSuperUsuario: initialIsSuperUsuario,
        canManagePreparation: initialCanManagePreparation,
        canManageExclusions: initialCanManageExclusions,
        canViewExclusions: initialCanViewExclusions,
        viewerUserId: initialViewerUserId ?? null,
        savedAt: Date.now(),
      })
      return () => {
        window.clearTimeout(healthTimer)
        mountedRef.current = false
      }
    }

    const timer = window.setTimeout(() => {
      void loadBoard({ showSpinner: true })
    }, 0)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(healthTimer)
      mountedRef.current = false
    }
    // La carga inicial sólo debe ejecutarse al montar el panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!moveNotice) return
    const timer = window.setTimeout(() => {
      setMoveNotice(null)
    }, MOVE_NOTICE_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [moveNotice])

  const profitabilityCompanyId = useMemo(
    () => cards.find(card => Boolean(card.company_id))?.company_id ?? '',
    [cards],
  )
  const profitabilityNvKey = useMemo(
    () => [...new Set(cards
      .map(card => Number(card.nv_bsale_id))
      .filter(value => Number.isSafeInteger(value) && value > 0))]
      .sort((a, b) => a - b)
      .join(','),
    [cards],
  )

  useEffect(() => {
    let cancelled = false

    const loadProfitability = async () => {
      if (cancelled || !mountedRef.current) return
      if (!profitabilityCompanyId) {
        setProfitabilityByNv({})
        setProfitabilityLoading(false)
        setProfitabilityError(null)
        return
      }
      const nvIds = profitabilityNvKey ? profitabilityNvKey.split(',').map(value => Number(value)) : []
      if (nvIds.length === 0) {
        setProfitabilityByNv({})
        setProfitabilityLoading(false)
        setProfitabilityError(null)
        return
      }

      const cachedByNv: Record<string, PreparationProfitabilitySummaryV1> = {}
      const missing: number[] = []
      for (const nvId of nvIds) {
        const cached = profitabilityCache.get(`${profitabilityCompanyId}:${nvId}`)
        if (cached) cachedByNv[String(nvId)] = cached
        else missing.push(nvId)
      }
      setProfitabilityByNv(cachedByNv)

      if (missing.length === 0) {
        setProfitabilityLoading(false)
        setProfitabilityError(null)
        return
      }

      const missingToLoad = missing.filter(nvId => !profitabilityInFlightRef.current.has(
        `${profitabilityVersion}:${profitabilityCompanyId}:${nvId}`,
      ))
      if (missingToLoad.length === 0) return

      const seq = ++profitabilitySeqRef.current
      setProfitabilityLoading(true)
      setProfitabilityError(null)
      const requestKeys = missingToLoad.map(nvId => `${profitabilityVersion}:${profitabilityCompanyId}:${nvId}`)
      for (const key of requestKeys) profitabilityInFlightRef.current.add(key)

      try {
        const result = await getPreparationProfitabilitySummaryV2({ companyId: profitabilityCompanyId, nvIds: missingToLoad })
        if (cancelled || !mountedRef.current || seq !== profitabilitySeqRef.current) return
        if (result.error) {
          setProfitabilityError(result.error)
          return
        }
        for (const summary of Object.values(result.data)) {
          const nvId = Number(summary.bsale_nv_id)
          if (Number.isSafeInteger(nvId) && nvId > 0) {
            profitabilityCache.set(`${profitabilityCompanyId}:${nvId}`, summary)
          }
        }
        const nextMap: Record<string, PreparationProfitabilitySummaryV1> = {}
        for (const nvId of nvIds) {
          const cached = profitabilityCache.get(`${profitabilityCompanyId}:${nvId}`)
          if (cached) nextMap[String(nvId)] = cached
        }
        setProfitabilityByNv(nextMap)
        setProfitabilityError(null)
      } catch (error) {
        if (cancelled || !mountedRef.current || seq !== profitabilitySeqRef.current) return
        setProfitabilityError(error instanceof Error ? error.message : 'No se pudo calcular la rentabilidad del tablero.')
      } finally {
        for (const key of requestKeys) profitabilityInFlightRef.current.delete(key)
        if (!cancelled && mountedRef.current && seq === profitabilitySeqRef.current) {
          setProfitabilityLoading(false)
        }
      }
    }

    const timer = window.setTimeout(() => {
      void loadProfitability()
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [profitabilityCompanyId, profitabilityNvKey, profitabilityVersion, profitabilityCache])

  const selectedCard = useMemo(
    () => (selectedCardId ? cards.find(card => card.card_id === selectedCardId) ?? null : null),
    [cards, selectedCardId],
  )

  const selectedCardForDrawer = useMemo(() => {
    if (!selectedCard) return null
    if (!selectedCardDetail || selectedCardDetail.card.card_id !== selectedCard.card_id) return selectedCard
    return {
      ...selectedCard,
      ...selectedCardDetail.card,
      lines_count: selectedCard.lines_count ?? selectedCardDetail.lines.length,
      client_commercial_status: selectedCard.client_commercial_status,
      client_commercially_blocked: selectedCard.client_commercially_blocked,
      client_commercial_verified_at: selectedCard.client_commercial_verified_at,
      has_bsale_change: selectedCardDetail.has_bsale_change,
      bsale_change_diff: selectedCardDetail.bsale_change_diff,
      open_commercial_incident_count: selectedCard.open_commercial_incident_count,
      invoice_attempt_status: selectedCard.invoice_attempt_status,
      credit_note_attempt_status: selectedCard.credit_note_attempt_status,
      audit_locked_by_user_id: selectedCard.audit_locked_by_user_id,
      audit_locked_by_user_name: selectedCard.audit_locked_by_user_name,
      audit_assigned_auditor_user_name: selectedCard.audit_assigned_auditor_user_name,
    }
  }, [selectedCard, selectedCardDetail])

  const reviewingBsaleChangeCard = useMemo(
    () => reviewBsaleChangeCardSnapshot
      ?? (reviewBsaleChangeCardId ? cards.find(card => card.card_id === reviewBsaleChangeCardId) ?? null : null),
    [reviewBsaleChangeCardSnapshot, cards, reviewBsaleChangeCardId],
  )

  const loadCardDetail = useCallback(async (
    card: SalesOrderPreparationCardV2,
    options: { force?: boolean; showLoading?: boolean } = {},
  ) => {
    const force = options.force === true
    const showLoading = options.showLoading !== false
    if (!force) {
      const cached = detailCache.get(card.card_id)
      if (cached) {
        detailRequestSeqRef.current += 1
        setSelectedCardId(card.card_id)
        setSelectedCardDetail(cached)
        setCardDetailError(null)
        setLoadingCardDetail(false)
        return
      }
    }

    const seq = ++detailRequestSeqRef.current
    setSelectedCardId(card.card_id)
    setSelectedCardDetail(null)
    setCardDetailError(null)
    if (showLoading) setLoadingCardDetail(true)
    try {
      const result = await getPreparationCardDetailV2(card.card_id)
      if (!mountedRef.current || seq !== detailRequestSeqRef.current) return
      if (result.error || !result.data) {
        if (isStaleCardDetailError(result.error)) {
          detailCache.delete(card.card_id)
          setSelectedCardDetail(null)
          setCardDetailError('La tarjeta se actualizó en Bsale o cambió de estado. Refrescando el tablero…')
          await loadBoard({ force: true })
          if (!mountedRef.current || seq !== detailRequestSeqRef.current) return
          const retry = await getPreparationCardDetailV2(card.card_id)
          if (!mountedRef.current || seq !== detailRequestSeqRef.current) return
          if (!retry.error && retry.data) {
            detailCache.set(card.card_id, retry.data)
            setSelectedCardDetail(retry.data)
            setCards(current => applyPreparationCardDetailToBoardCards(current, retry.data as PreparationCardDetailV2))
            setCardDetailError(null)
          } else {
            setSelectedCardDetail(null)
            setCardDetailError(retry.error ?? 'La tarjeta ya no está disponible en el tablero. Se actualizó el tablero.')
          }
          return
        }
        setSelectedCardDetail(null)
        setCardDetailError(result.error ?? 'No se pudo cargar el detalle de la tarjeta.')
        return
      }
      detailCache.set(card.card_id, result.data)
      setSelectedCardDetail(result.data)
      setCards(current => applyPreparationCardDetailToBoardCards(current, result.data as PreparationCardDetailV2))
      setCardDetailError(null)
    } catch (error) {
      if (!mountedRef.current || seq !== detailRequestSeqRef.current) return
      setSelectedCardDetail(null)
      setCardDetailError(error instanceof Error ? error.message : 'No se pudo cargar el detalle de la tarjeta.')
    } finally {
      if (mountedRef.current && seq === detailRequestSeqRef.current) {
        setLoadingCardDetail(false)
      }
    }
  }, [detailCache, loadBoard])

  const refreshCardDetailAfterLineChange = useCallback(async (cardId: string) => {
    if (!cardId) return
    const seq = ++detailRequestSeqRef.current
    try {
      const result = await getPreparationCardDetailV2(cardId)
      if (!mountedRef.current || seq !== detailRequestSeqRef.current) return
      if (result.error || !result.data) {
        if (isStaleCardDetailError(result.error)) {
          detailCache.delete(cardId)
          setSelectedCardDetail(null)
          setCardDetailError('La tarjeta se actualizó en Bsale o cambió de estado. Refrescando el tablero…')
          await loadBoard({ force: true })
          if (mountedRef.current && seq === detailRequestSeqRef.current) {
            setCardDetailError('La tarjeta ya no está disponible en el tablero. Se actualizó el tablero.')
          }
        }
        return
      }
      const refreshedDetail = result.data
      detailCache.set(cardId, refreshedDetail)
      cache.delete(BOARD_CACHE_KEY)
      setSelectedCardDetail(refreshedDetail)
      setCardDetailError(null)
      setCards(current => applyPreparationCardDetailToBoardCards(current, refreshedDetail))
    } catch (error) {
      console.error('[refreshCardDetailAfterLineChange] error:', error)
    }
  }, [cache, detailCache, loadBoard])

  const openCardDetail = useCallback((card: SalesOrderPreparationCardV2) => {
    void (async () => {
      if (card.status === 'IN_PREPARATION') {
        try {
          const openResult = await openPreparationCardV2(card.card_id)
          if (openResult.status === 'OWNED') {
            cache.delete(BOARD_CACHE_KEY)
            setCards(current => current.map(item => (
              item.card_id === card.card_id
                ? {
                    ...item,
                    assigned_user_id: openResult.lockedByUserId ?? item.assigned_user_id,
                    assigned_user_name: openResult.lockedByUserName ?? item.assigned_user_name,
                    locked_by_user_id: openResult.lockedByUserId ?? item.locked_by_user_id,
                    locked_by_user_name: openResult.lockedByUserName ?? item.locked_by_user_name,
                    locked_at: openResult.lockedAt ?? item.locked_at,
                  }
                : item
            )))
          } else if (openResult.status === 'LOCKED_BY_OTHER') {
            setMoveNotice({
              tone: 'warning',
              message: openResult.error ?? 'Esta preparación está asignada a otro usuario.',
            })
          } else if (!openResult.ok && openResult.error) {
            setMoveNotice({ tone: 'error', message: openResult.error })
          }
        } catch (error) {
          console.error('[openCardDetail] openPreparationCardV2 error:', error)
        }
        detailCache.delete(card.card_id)
        await loadCardDetail(card, { force: true, showLoading: true })
        return
      }
      void loadCardDetail(card)
    })()
  }, [cache, detailCache, loadCardDetail])

  const closeCardDetail = useCallback(() => {
    detailRequestSeqRef.current += 1
    setSelectedCardId(null)
    setSelectedCardDetail(null)
    setLoadingCardDetail(false)
    setCardDetailError(null)
  }, [])

  const handleAuditFinalized = useCallback(async (
    card: SalesOrderPreparationCardV2,
    commercialVerificationPending = false,
  ) => {
    closeCardDetail()
    await loadBoard({ force: true })
    if (commercialVerificationPending) {
      toast.warning(
        `Auditoría finalizada. La NV #${card.nv_folio} pasó a Pendientes de facturación, pero la verificación comercial quedó pendiente. Pulsa Verificar para reintentarla.`,
        { id: 'preparation-v2-commercial-verification-pending', duration: 7000 },
      )
      return
    }
    toast.success(`Auditoría finalizada. La NV #${card.nv_folio} pasó a Pendientes de facturación.`)
  }, [closeCardDetail, loadBoard])

  const onReviewBsaleChange = useCallback((card: SalesOrderPreparationCardV2) => {
    setReviewBsaleChangeCardId(card.card_id)
    setReviewBsaleChangeCardSnapshot(card)
  }, [])

  const closeBsaleChangeReview = useCallback(() => {
    setReviewBsaleChangeCardId(null)
    setReviewBsaleChangeCardSnapshot(null)
  }, [])

  const canInvoice = canManagePreparation && !isOperatorBodega

  const openInvoiceBlockerDialog = (
    title: string,
    codes: string[],
    detail: string | null,
  ) => {
    setInvoiceBlockerTitle(title)
    setInvoiceBlockerCodes(codes.length > 0 ? [...new Set(codes)] : ['PREVALIDATION_NOT_READY'])
    setInvoiceBlockerDetail(detail)
    setInvoiceBlockerOpen(true)
  }

  const applyInvoicePreviewResult = (
    card: SalesOrderPreparationCardV2,
    result: PreparationInvoiceReviewPreviewV2Result,
  ) => {
    if (result.status === 'BLOCKED_BY_BSALE_CHANGE') {
      setInvoiceReviewOpen(false)
      setInvoiceReviewLoading(false)
      setInvoiceReviewSnapshot(null)
      setCards(current => current.map(item => item.card_id === card.card_id
        ? {
            ...item,
            has_bsale_change: true,
            bsale_change_diff: result.bsale_change_diff ?? item.bsale_change_diff,
          }
        : item))
      setMoveNotice({
        tone: 'warning',
        message: result.error ?? 'Se detectaron cambios en Bsale. Debe aceptar los cambios antes de facturar.',
      })
      setReviewBsaleChangeCardId(card.card_id)
      setReviewBsaleChangeCardSnapshot({
        ...card,
        has_bsale_change: true,
        bsale_change_diff: result.bsale_change_diff ?? card.bsale_change_diff,
      })
      return
    }

    const dataBlockers = result.data?.blockers ?? []
    const blockers = result.blockers.length > 0 ? result.blockers : dataBlockers
    if (result.status === 'OK' && result.data?.snapshot && blockers.length === 0) {
      setInvoiceReviewError(null)
      setInvoiceReviewSnapshot(result.data.snapshot)
      setInvoiceReviewLoading(false)
      setInvoiceReviewOpen(true)
      return
    }

    setInvoiceReviewOpen(false)
    setInvoiceReviewLoading(false)
    setInvoiceReviewSnapshot(null)
    const attemptDetail = describeInvoiceAttemptForBlocker(result.data?.attempt ?? null)
    const missingSaleCondition = blockers.includes('NOT_READY_CONTRACT')
    const detail = [
      missingSaleCondition
        ? 'Falta asignar condición de venta en Bsale para la NV o su cliente. Es obligatorio hacerlo antes de facturar.'
        : result.error,
      attemptDetail,
    ].filter(Boolean).join(' · ') || null
    openInvoiceBlockerDialog(
      `Facturación bloqueada · NV #${card.nv_folio}`,
      blockers.length > 0 ? blockers : [result.status],
      detail,
    )
  }

  const openInvoiceReviewV2 = async (card: SalesOrderPreparationCardV2) => {
    if (!canInvoice) {
      toast.error('No autorizado para facturación.')
      return
    }
    if (card.has_bsale_change === true) {
      toast.warning('Debe aceptar los cambios Bsale antes de facturar esta NV.')
      setReviewBsaleChangeCardId(card.card_id)
      setReviewBsaleChangeCardSnapshot(card)
      return
    }
    if ((card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE') && card.client_invoice_data_missing === true) {
      openInvoiceBlockerDialog(
        `Facturación bloqueada · NV #${card.nv_folio}`,
        ['CLIENT_INVOICE_DATA_MISSING'],
        formatClientInvoiceDataMissingMessage(card.client_invoice_missing_attributes),
      )
      return
    }
    if ((card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE') && card.sale_condition_missing === true) {
      openInvoiceBlockerDialog(
        `Facturación bloqueada · NV #${card.nv_folio}`,
        ['NOT_READY_CONTRACT'],
        'Falta asignar condición de venta en Bsale para la NV o su cliente. Es obligatorio hacerlo antes de facturar.',
      )
      return
    }
    if ((card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE') && card.commercial_verification_pending === true) {
      openInvoiceBlockerDialog(
        `Facturación bloqueada · NV #${card.nv_folio}`,
        ['COMMERCIAL_RECONCILIATION_REQUIRED:COMMERCIAL_VERIFICATION_PENDING'],
        'La verificación comercial de la NV vigente contra la auditoría cerrada está pendiente. Pulsa Verificar en la tarjeta para reintentarla antes de facturar.',
      )
      return
    }

    const cacheKey = `${card.card_id}:${card.nv_bsale_id}`
    const cached = invoicePreviewCache.get(cacheKey)
    if (cached) {
      applyInvoicePreviewResult(card, {
        status: cached.blockers.length > 0 ? 'BLOCKED' : 'OK',
        data: cached,
        error: cached.blockers.length > 0 ? 'La NV tiene bloqueos de prevalidación para facturar.' : null,
        blockers: cached.blockers,
        has_bsale_change: cached.has_bsale_change,
        bsale_change_diff: cached.bsale_change_diff,
      })
      return
    }

    const seq = ++invoicePreviewSeqRef.current
    setInvoiceReviewOpen(true)
    setInvoiceReviewSnapshot(null)
    setInvoiceReviewError(null)
    setInvoiceReviewLoading(true)

    try {
      const result = await getInvoiceReviewPreviewV2(card.card_id)
      if (!mountedRef.current || seq !== invoicePreviewSeqRef.current) return
      if (result.data && result.status !== 'BLOCKED_BY_BSALE_CHANGE') {
        invoicePreviewCache.set(cacheKey, result.data)
      } else if (result.status === 'BLOCKED_BY_BSALE_CHANGE') {
        invoicePreviewCache.delete(cacheKey)
      }
      applyInvoicePreviewResult(card, result)
    } catch (error) {
      if (!mountedRef.current || seq !== invoicePreviewSeqRef.current) return
      setInvoiceReviewOpen(false)
      setInvoiceReviewLoading(false)
      setInvoiceReviewSnapshot(null)
      openInvoiceBlockerDialog(
        `Facturación bloqueada · NV #${card.nv_folio}`,
        ['ERROR'],
        error instanceof Error ? error.message : 'No se pudo cargar la vista previa de facturación.',
      )
    }
  }

  const loadInvoiceDocumentsForCard = useCallback(async (card: SalesOrderPreparationCardV2): Promise<PreparationInvoiceDocumentPreviewV2Document[]> => {
    const cacheKey = `${card.card_id}:${card.nv_bsale_id}`
    const cached = invoiceDocumentCache.get(cacheKey)
    if (cached) return cached
    const inFlight = invoiceDocumentInFlightRef.current.get(cacheKey)
    if (inFlight) return inFlight
    const request = (async () => {
      const result = await getInvoiceDocumentPreviewV2(card.card_id)
      if (result.status !== 'OK' || result.error) {
        throw new Error(result.error ?? 'No se pudieron cargar las facturas de la tarjeta.')
      }
      invoiceDocumentCache.set(cacheKey, result.documents)
      return result.documents
    })()
    invoiceDocumentInFlightRef.current.set(cacheKey, request)
    try {
      return await request
    } finally {
      invoiceDocumentInFlightRef.current.delete(cacheKey)
    }
  }, [invoiceDocumentCache])

  const handlePrepareRouteGuide = useCallback(async (targetCards: SalesOrderPreparationCardV2[]) => {
    if (!canInvoice) {
      toast.error('No autorizado para preparar Guía de Ruta.')
      return
    }
    if (preparingRouteGuideRef.current) return
    const eligibleCards = targetCards.filter(card => (
      card.status === 'INVOICED_READY_FOR_ROUTE'
      && card.invoice_cancelled_by_credit_note !== true
      && Boolean(card.invoice_folio)
    ))
    if (eligibleCards.length === 0) {
      toast.error('No hay facturas confirmadas disponibles para Guía de Ruta.')
      return
    }
    preparingRouteGuideRef.current = true
    setPreparingRouteGuide(true)
    try {
      const documentsByCard = await Promise.all(eligibleCards.map(card => loadInvoiceDocumentsForCard(card)))
      const invoiceIds: number[] = []
      for (let index = 0; index < eligibleCards.length; index += 1) {
        const card = eligibleCards[index]
        const ids = getConfirmedInvoiceIdsForRouteGuide(documentsByCard[index] ?? [])
        if (ids.length === 0) {
          toast.error(`No se encontró una factura confirmada vigente para la NV #${card.nv_folio}.`)
          return
        }
        for (const id of ids) {
          if (!invoiceIds.includes(id)) invoiceIds.push(id)
        }
      }
      if (invoiceIds.length === 0) {
        toast.error('No se encontraron facturas confirmadas para preparar la Guía de Ruta.')
        return
      }
      navigateToRouteGuides(invoiceIds)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'No se pudo preparar la Guía de Ruta.')
    } finally {
      preparingRouteGuideRef.current = false
      setPreparingRouteGuide(false)
    }
  }, [canInvoice, loadInvoiceDocumentsForCard])

  const openInvoiceDocumentsV2 = async (card: SalesOrderPreparationCardV2) => {
    if (!canInvoice) {
      toast.error('No autorizado para consultar información de facturación.')
      return
    }

    const cacheKey = `${card.card_id}:${card.nv_bsale_id}`
    const cached = invoiceDocumentCache.get(cacheKey)
    setInvoiceDocumentsCard(card)
    setInvoiceDocumentsOpen(true)
    if (cached) {
      setInvoiceDocuments(cached)
      setInvoiceDocumentsError(null)
      setInvoiceDocumentsLoading(false)
      return
    }

    const seq = ++invoiceDocumentSeqRef.current
    setInvoiceDocuments([])
    setInvoiceDocumentsError(null)
    setInvoiceDocumentsLoading(true)
    try {
      const documents = await loadInvoiceDocumentsForCard(card)
      if (!mountedRef.current || seq !== invoiceDocumentSeqRef.current) return
      setInvoiceDocuments(documents)
    } catch (error) {
      if (!mountedRef.current || seq !== invoiceDocumentSeqRef.current) return
      setInvoiceDocumentsError(error instanceof Error ? error.message : 'No se pudieron cargar las facturas de la tarjeta.')
    } finally {
      if (mountedRef.current && seq === invoiceDocumentSeqRef.current) {
        setInvoiceDocumentsLoading(false)
      }
    }
  }

  const openCreditNoteFromCard = async (card: SalesOrderPreparationCardV2) => {
    if (!canInvoice) {
      toast.error('No autorizado para emitir Notas de Crédito.')
      return
    }
    if (card.invoice_cancelled_by_credit_note === true) {
      toast.warning('La factura ya está anulada con Nota de Crédito.')
      return
    }
    if (!card.invoice_folio) {
      toast.error('La tarjeta no tiene una factura confirmada para anular.')
      return
    }
    if (openingCreditNoteCardIdsRef.current.has(card.card_id)) return
    openingCreditNoteCardIdsRef.current.add(card.card_id)
    setOpeningCreditNoteCardId(card.card_id)
    try {
      const documents = await loadInvoiceDocumentsForCard(card)
      const document = documents.find(item => (
        item.document_status !== 'CANCELLED'
        && item.status !== 'CANCELLED'
        && item.credit_note_cancelled !== true
      )) ?? documents[0] ?? null
      if (!document) {
        toast.error('No se encontró una factura vinculada a la tarjeta.')
        return
      }
      if (
        document.document_status === 'CANCELLED'
        || document.status === 'CANCELLED'
        || document.credit_note_cancelled === true
      ) {
        toast.warning('La factura ya está anulada con Nota de Crédito.')
        return
      }
      setInvoiceDocumentsCard(card)
      setCreditNoteDocument(document)
      setCreditNoteOpen(true)
      setInvoiceDocumentsOpen(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'No se pudo cargar la factura de la tarjeta.')
    } finally {
      openingCreditNoteCardIdsRef.current.delete(card.card_id)
      setOpeningCreditNoteCardId(current => current === card.card_id ? null : current)
    }
  }

  const handleConfirmCreditNote = async (input: { motive: string; returnStock: boolean }) => {
    const card = invoiceDocumentsCard
    const document = creditNoteDocument
    if (!card || !document) {
      return { ok: false, error: 'No hay una factura seleccionada para anular.' }
    }
    const result = await emitSalesOrderCreditNoteV2({
      cardId: card.card_id,
      motive: input.motive,
      returnStock: input.returnStock,
    })
    if (!result.ok) {
      const message = result.error ?? 'No se pudo emitir la Nota de Crédito.'
      toast.error(message, { id: 'preparation-v2-credit-note-error' })
      return { ok: false, error: message }
    }

    const creditNoteFolio = result.creditNoteNumber ?? (result.creditNoteId != null ? String(result.creditNoteId) : '')
    const pdfUrl = validateBsalePdfUrl(result.pdfUrl)
    const targetUrl = pdfUrl ?? (result.publicViewUrl && /^https:\/\//i.test(result.publicViewUrl) ? result.publicViewUrl : null)
    creditNotePdfUrlRef.current = targetUrl
    setCreditNoteOpen(false)
    setCreditNoteDocument(null)
    setInvoiceDocumentsOpen(false)
    setInvoiceDocuments([])
    setInvoiceDocumentsCard(null)
    closeCardDetail()
    invoiceDocumentCache.delete(`${card.card_id}:${card.nv_bsale_id}`)
    invoicePreviewCache.delete(`${card.card_id}:${card.nv_bsale_id}`)
    beginBoardOptimisticMutation()
    setCards(current => current.filter(item => item.card_id !== card.card_id))
    setSelectedCardDetail(current => current && current.card.card_id === card.card_id ? null : current)
    toast.success(
      `Nota de Crédito N° ${creditNoteFolio || '—'} emitida. La NV #${card.nv_folio} quedó cerrada definitivamente y fue retirada del tablero.`,
      {
        id: 'preparation-v2-credit-note-confirmed',
        duration: 9000,
        ...(targetUrl
          ? {
              action: {
                label: 'Abrir PDF NC',
                onClick: () => {
                  window.open(targetUrl, '_blank', 'noopener,noreferrer')
                },
              },
            }
          : {}),
      },
    )
    if (!targetUrl) {
      toast.info('La Nota de Crédito fue emitida, pero no se recibió una URL oficial para abrir el PDF.', {
        id: 'preparation-v2-credit-note-pdf-missing',
        duration: 7000,
      })
    }
    void loadBoard({ force: true })
    return { ok: true, error: null, pdfUrl: targetUrl }
  }

  const confirmInvoiceEmission = async (): Promise<InvoiceEmissionUiResult> => {
    const snapshot = invoiceReviewSnapshot
    if (!snapshot) {
      return { status: 'PREVALIDATION_FAILED', error: 'No hay una revisión de facturación activa.' }
    }

    // La ventana se abre en el gesto del operador; la URL oficial sólo se asigna tras CONFIRMED.
    const printWindow = prepareInvoicePrintWindow(url => window.open(url, '_blank'))
    setInvoicePrintWindowStatus(printWindow, 'Esperando confirmación de la factura', 'La ventana permanecerá abierta hasta que Bsale y el registro interno confirmen el documento.')

    let result: Awaited<ReturnType<typeof emitSalesOrderInvoiceV2>>
    try {
      result = await emitSalesOrderInvoiceV2(snapshot.card_id, snapshot.commercial_selection)
    } catch (error) {
      setInvoicePrintWindowStatus(printWindow, 'No se pudo confirmar la factura', error instanceof Error ? error.message : 'La emisión terminó con un error inesperado.')
      closePrintWindow(printWindow)
      throw error
    }

    if (result.status === 'CONFIRMED') {
      const urls = 'urls' in result ? result.urls : undefined
      invoicePreviewSeqRef.current += 1
      invoicePreviewCache.clear()
      invoiceDocumentCache.clear()
      setInvoiceReviewSnapshot(null)
      setInvoiceConfirmationOpen(false)
      if (selectedCardId === snapshot.card_id) closeCardDetail()
      toast.success(`Factura emitida para NV #${snapshot.folio}.`)

      const printResult = openConfirmedInvoicePdf(printWindow, urls?.pdf, undefined, message => {
        toast.info(`Chrome no abrió automáticamente el diálogo de impresión: ${message}`)
      })
      const validatedPdfUrl = validateBsalePdfUrl(urls?.pdf)
      if (!validatedPdfUrl) closePrintWindow(printWindow)
      if (!printResult.opened || !validatedPdfUrl) {
        toast.info(validatedPdfUrl
          ? 'Factura confirmada. El navegador bloqueó la ventana del PDF.'
          : 'Factura confirmada, pero Bsale no entregó una URL PDF HTTPS válida.')
        if (validatedPdfUrl) {
          toast.info('Puedes abrir e imprimir el PDF oficial desde esta misma vista.', {
            action: {
              label: 'Imprimir factura',
              onClick: () => {
                const manualWindow = window.open(validatedPdfUrl, '_blank')
                if (manualWindow) openConfirmedInvoicePdf(manualWindow, validatedPdfUrl)
              },
            },
          })
        }
      } else {
        toast.info('PDF oficial abierto. Chrome puede requerir confirmar la impresión.', {
          action: {
            label: 'Imprimir factura',
            onClick: () => openConfirmedInvoicePdf(printWindow, validatedPdfUrl),
          },
        })
      }

      void loadBoard({ force: true })
      return result
    }

    setInvoicePrintWindowStatus(printWindow, 'No se inició la impresión', result.error ?? `La emisión terminó con estado ${result.status}.`)
    closePrintWindow(printWindow)

    if (result.status === 'BLOCKED_BY_BSALE_CHANGE') {
      const diff = 'bsale_change_diff' in result ? result.bsale_change_diff ?? null : null
      setCards(current => current.map(item => item.card_id === snapshot.card_id
        ? {
            ...item,
            has_bsale_change: true,
            bsale_change_diff: diff ?? item.bsale_change_diff,
          }
        : item))
      invoicePreviewCache.clear()
      setInvoiceConfirmationOpen(false)
      setInvoiceReviewSnapshot(null)
      const liveReviewCard = cards.find(card => card.card_id === snapshot.card_id) ?? null
      setReviewBsaleChangeCardId(snapshot.card_id)
      setReviewBsaleChangeCardSnapshot(
        liveReviewCard
          ? {
              ...liveReviewCard,
              has_bsale_change: true,
              bsale_change_diff: diff ?? liveReviewCard.bsale_change_diff,
            }
          : null,
      )
      setMoveNotice({
        tone: 'warning',
        message: result.error ?? 'Debe aceptar los cambios Bsale antes de facturar.',
      })
    }

    return result
  }

  const handleToggleSelected = (card: SalesOrderPreparationCardV2) => {
    if (card.status !== 'PENDING_ROUTE_PREP' && card.status !== 'INVOICED_READY_FOR_ROUTE') return
    setSelectedCardIds(current => {
      const next = new Set(current)
      if (next.has(card.card_id)) next.delete(card.card_id)
      else next.add(card.card_id)
      return next
    })
  }

  const clearSelection = () => {
    setSelectedCardIds(new Set())
    setBulkPrintError(null)
  }

  const handleClientCommercialStatusChange = useCallback((cardId: string, result: {
    status: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
    commerciallyBlocked: boolean | null
    verifiedAt: string
  }) => {
    setCards(currentCards => currentCards.map(card => {
      if (card.card_id !== cardId) return card
      if (card.client_commercial_verified_at && new Date(card.client_commercial_verified_at).getTime() > new Date(result.verifiedAt).getTime()) {
        return card
      }
      return {
        ...card,
        client_commercial_status: result.status,
        client_commercially_blocked: result.commerciallyBlocked,
        client_commercial_verified_at: result.verifiedAt,
      }
    }))
  }, [])

  const handleVerifyCommercialVerification = useCallback(async (card: SalesOrderPreparationCardV2) => {
    if (verifyingCommercialCardIdsRef.current.has(card.card_id)) return
    verifyingCommercialCardIdsRef.current.add(card.card_id)
    setVerifyingCommercialCardIds(current => new Set(current).add(card.card_id))
    try {
      const result = await verifyPreparationV2CommercialVerification(card.card_id)
      if (!result.ok) {
        toast.error(result.error ?? 'No se pudo registrar la verificación comercial.')
        return
      }
      invoicePreviewCache.delete(`${card.card_id}:${card.nv_bsale_id}`)
      setCards(current => current.map(item => item.card_id === card.card_id
        ? { ...item, commercial_verification_pending: false }
        : item))
      setSelectedCardDetail(current => current && current.card.card_id === card.card_id
        ? { ...current, card: { ...current.card, commercial_verification_pending: false } }
        : current)
      toast.success(result.status === 'ALREADY_VERIFIED'
        ? `La NV #${card.nv_folio} ya tenía la verificación comercial vigente.`
        : `Verificación comercial registrada para NV #${card.nv_folio}.`)
      await loadBoard({ force: true })
      if (selectedCardId === card.card_id) {
        await loadCardDetail({ ...card, commercial_verification_pending: false }, { force: true, showLoading: false })
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'No se pudo registrar la verificación comercial.')
    } finally {
      verifyingCommercialCardIdsRef.current.delete(card.card_id)
      setVerifyingCommercialCardIds(current => {
        if (!current.has(card.card_id)) return current
        const next = new Set(current)
        next.delete(card.card_id)
        return next
      })
    }
  }, [invoicePreviewCache, loadBoard, loadCardDetail, selectedCardId])

  const handleMoveCard = async (
    card: SalesOrderPreparationCardV2,
    targetStatus: string,
    options?: { optimistic?: boolean },
  ) => {
    const optimistic = options?.optimistic !== false
    if (movingCardIdsRef.current.has(card.card_id)) return
    if (targetStatus === 'INVOICED_READY_FOR_ROUTE') {
      setMoveNotice({ tone: 'error', message: PREPARATION_V2_MANUAL_INVOICED_BLOCK_MESSAGE })
      return
    }
    if (card.status === 'INVOICED_READY_FOR_ROUTE' || card.invoice_cancelled_by_credit_note === true) {
      setMoveNotice({
        tone: 'error',
        message: 'Una tarjeta facturada o anulada con Nota de Crédito no puede volver a un estado operativo.',
      })
      return
    }
    const persistedTarget = getPreparationV2PersistedStatusForTarget(targetStatus)
    if (!persistedTarget) {
      setMoveNotice({ tone: 'error', message: 'Transición de estado no permitida.' })
      return
    }

    movingCardIdsRef.current.add(card.card_id)
    setMovingCardIds(current => new Set(current).add(card.card_id))
    setMoveNotice(null)
    let optimisticReleased = !optimistic
    const releaseOptimistic = () => {
      if (optimisticReleased) return
      optimisticReleased = true
      pendingBoardOptimisticRef.current = Math.max(0, pendingBoardOptimisticRef.current - 1)
    }

    const clearsBsaleState = clearsPreparationV2BsaleStateOnTarget(targetStatus)
    if (optimistic) {
      pendingBoardOptimisticRef.current += 1
      beginBoardOptimisticMutation()
      setCards(current => current.map(item => (
        item.card_id === card.card_id
          ? {
              ...item,
              status: persistedTarget,
              has_bsale_change: clearsBsaleState ? false : item.has_bsale_change,
              bsale_change_diff: clearsBsaleState ? null : item.bsale_change_diff,
            }
          : item
      )))
    }

    try {
      const result = await movePreparationCardV2(card.card_id, targetStatus)
      if (!result.ok) {
        // Rollback optimista al estado previo capturado. En DnD el arrastre
        // no aplica cambio optimista: la tarjeta permanece en su origen.
        if (optimistic) {
          setCards(current => current.map(item => item.card_id === card.card_id ? card : item))
        }
        releaseOptimistic()
        setMoveNotice({
          tone: result.status === 'BLOCKED_BY_BSALE_CHANGE' ? 'warning' : 'error',
          message: result.error ?? 'No se pudo mover la tarjeta.',
        })
        if (result.status === 'BLOCKED_BY_BSALE_CHANGE') {
          if (selectedCardId === card.card_id) closeCardDetail()
          setReviewBsaleChangeCardId(card.card_id)
          setReviewBsaleChangeCardSnapshot({
            ...card,
            has_bsale_change: true,
          })
        }
        return
      }
      const movedToReadyToInvoice = targetStatus === 'READY_TO_INVOICE'
        || targetStatus === 'AUDITED'
        || result.persistedStatus === 'AUDITED'
      releaseOptimistic()
      if (movedToReadyToInvoice) {
        if (selectedCardId === card.card_id) closeCardDetail()
        await loadBoard({ force: true })
        toast.success(
          card.status === 'IN_AUDIT'
            ? `Auditoría finalizada. La NV #${card.nv_folio} pasó a Pendientes de facturación.`
            : `La NV #${card.nv_folio} pasó a Pendientes de facturación.`,
        )
        return
      }
      await loadBoard({ force: true })
      if (selectedCardId === card.card_id) {
        await loadCardDetail(
          {
            ...card,
            status: result.persistedStatus ?? card.status,
            has_bsale_change: result.hasBsaleChange,
            bsale_change_diff: result.hasBsaleChange ? card.bsale_change_diff : null,
          },
          { force: true, showLoading: false },
        )
      }
      setMoveNotice({
        tone: 'success',
        message: `NV #${card.nv_folio} movida a ${getMoveTargetLabel(targetStatus)}.`,
      })
    } catch (error) {
      if (optimistic) {
        setCards(current => current.map(item => item.card_id === card.card_id ? card : item))
      }
      releaseOptimistic()
      setMoveNotice({
        tone: 'error',
        message: error instanceof Error ? error.message : 'No se pudo mover la tarjeta.',
      })
    } finally {
      releaseOptimistic()
      movingCardIdsRef.current.delete(card.card_id)
      setMovingCardIds(current => {
        if (!current.has(card.card_id)) return current
        const next = new Set(current)
        next.delete(card.card_id)
        return next
      })
    }
  }

  const handleDragStart = (event: DragStartEvent) => {
    const card = event.active.data.current?.card as SalesOrderPreparationCardV2 | undefined
    if (!card || movingCardIdsRef.current.has(card.card_id)) return
    setMoveNotice(null)
    setActiveDragCard(card)
  }

  const handleDragCancel = () => {
    setActiveDragCard(null)
  }

  const handleDragEnd = (event: DragEndEvent) => {
    const card = (event.active.data.current?.card as SalesOrderPreparationCardV2 | undefined) ?? activeDragCard
    setActiveDragCard(null)
    if (!card) return
    const overId = event.over?.id
    if (typeof overId !== 'string') return
    if (overId === getPreparationV2ColumnId(card)) return
    if (!isPreparationV2ValidDropTarget(card, overId)) {
      setMoveNotice({
        tone: 'warning',
        message: 'Movimiento no permitido. Arrastra la tarjeta sólo a una columna adyacente válida.',
      })
      return
    }
    void handleMoveCard(card, overId, { optimistic: false })
  }

  const handleBulkPrint = async (mode: 'prepare' | 'print') => {
    if (bulkPrintingRef.current) return
    const targets = cards.filter(card => (
      selectedCardIds.has(card.card_id) && card.status === 'PENDING_ROUTE_PREP'
    ))
    const companyId = targets[0]?.company_id
    if (!companyId || targets.length === 0) return

    const printWindow = window.open('', '_blank')
    bulkPrintingRef.current = true
    setIsBulkPrinting(true)
    setBulkPrintError(null)

    let movedCardsCount = 0
    try {
      let movedCards: SalesOrderPreparationCardV2[] = targets
      let failures: Array<{ card: SalesOrderPreparationCardV2; error: string }> = []

      if (mode === 'prepare') {
        const moveResult = await movePreparationCardsBulkV2(
          targets.map(card => card.card_id),
          'IN_PREPARATION',
        )
        const movedIds = new Set(moveResult.moved)
        const failedById = new Map<string, string>()
        for (const entry of moveResult.blocked) failedById.set(entry.cardId, entry.error)
        for (const entry of moveResult.failed) failedById.set(entry.cardId, entry.error)
        movedCards = targets.filter(card => movedIds.has(card.card_id))
        failures = targets
          .filter(card => !movedIds.has(card.card_id))
          .map(card => ({
            card,
            error: failedById.get(card.card_id) ?? moveResult.error ?? 'No se pudo mover la tarjeta.',
          }))
        movedCardsCount = movedCards.length
        if (movedCards.length > 0) {
          const movedSet = new Set(movedCards.map(card => card.card_id))
          setSelectedCardIds(current => {
            const next = new Set(current)
            for (const cardId of movedSet) next.delete(cardId)
            return next
          })
        }
      }

      if (movedCards.length === 0) {
        closePrintWindow(printWindow)
        if (failures.length > 0) {
          const message = failures
            .map(failure => `NV #${failure.card.nv_folio}: ${failure.error}`)
            .join(' · ')
          setBulkPrintError(message)
        }
        return
      }

      const printData = await getPreparationPrintDataV2(
        companyId,
        movedCards.map(card => card.nv_bsale_id),
      )
      if (printData.error || !printData.data) {
        throw new Error(printData.error || 'No se pudieron cargar los datos de impresión.')
      }

      const entries = movedCards.map(card => ({
        card: toPreparationPdfCard(card),
        items: printData.data?.itemsByNv[String(card.nv_bsale_id)] ?? [],
        clientData: printData.data?.clientByNv[String(card.nv_bsale_id)] ?? null,
      }))

      const blob = generatePreparationOrdersPdf(entries)
      openPreparationOrdersPdf(
        blob,
        printWindow,
        movedCards.length === 1
          ? `preparacion-nv-${movedCards[0].nv_folio}.pdf`
          : `preparacion-${movedCards.length}-notas-venta.pdf`,
      )

      if (failures.length > 0) {
        const message = failures
          .map(failure => `NV #${failure.card.nv_folio}: ${failure.error}`)
          .join(' · ')
        setBulkPrintError(message)
      } else if (mode === 'prepare') {
        toast.success(
          movedCards.length === 1
            ? `NV #${movedCards[0].nv_folio} impresa y en preparación`
            : `${movedCards.length} Notas de Venta impresas y en preparación`,
        )
      } else {
        toast.success(
          movedCards.length === 1
            ? `NV #${movedCards[0].nv_folio} impresa sin cambiar estado`
            : `${movedCards.length} Notas de Venta impresas sin cambiar estado`,
        )
      }
    } catch (err) {
      closePrintWindow(printWindow)
      const baseMsg = err instanceof Error ? err.message : 'No se pudo generar el documento de preparación.'
      const message = mode === 'prepare' && movedCardsCount > 0
        ? `${movedCardsCount} NV pasaron a En preparación, pero falló la impresión (${baseMsg}). Puedes reimprimir desde cada tarjeta sin reiniciar la preparación.`
        : baseMsg
      setBulkPrintError(message)
      toast.error(message)
    } finally {
      bulkPrintingRef.current = false
      setIsBulkPrinting(false)
      if (mode === 'prepare' && movedCardsCount > 0) {
        void loadBoard({ force: true })
      }
    }
  }

  const comunaOptions = useMemo(() => buildPreparationComunaOptions(cards), [cards])
  const sellerOptions = useMemo(() => buildPreparationSellerOptions(cards), [cards])
  const effectiveSelectedComunas = useMemo(() => {
    const validKeys = new Set(comunaOptions.map(option => option.key))
    return new Set([...selectedComunas].filter(key => validKeys.has(key)))
  }, [selectedComunas, comunaOptions])
  const effectiveSellerKey = useMemo(
    () => (sellerOptions.some(option => option.key === filterSellerKey) ? filterSellerKey : ''),
    [sellerOptions, filterSellerKey],
  )

  const baseFilteredCards = useMemo(() => cards.filter(card => {
    if (!matchesPreparationSearch(card, searchTerm)) return false
    if (!matchesPreparationComunaFilter(card, effectiveSelectedComunas)) return false
    if (!matchesPreparationSellerFilter(card, effectiveSellerKey)) return false
    return true
  }), [cards, searchTerm, effectiveSelectedComunas, effectiveSellerKey])

  const filteredCards = useMemo(
    () => sortPreparationCards(baseFilteredCards, 'default'),
    [baseFilteredCards],
  )

  const columnData = useMemo(() => {
    const data: Record<string, { cards: SalesOrderPreparationCardV2[]; amount: number }> = Object.fromEntries(
      COLUMNS.map(column => [column.id, { cards: [], amount: 0 }]),
    )

    for (const card of filteredCards) {
      const columnId = getPreparationV2ColumnId(card)
      const column = data[columnId]
      if (!column) continue
      column.cards.push(card)
      column.amount += getPreparationCardAmount(card) ?? 0
    }

    for (const column of COLUMNS) {
      const target = data[column.id]
      if (!target) continue
      const explicitSort = columnSorts[column.id] ?? 'default'
      if (column.id === 'INVOICED_READY_FOR_ROUTE' && explicitSort === 'default') {
        target.cards = sortRoutePreparationCards(target.cards)
      } else {
        target.cards = sortPreparationColumnCards(target.cards, explicitSort)
      }
    }

    return data
  }, [filteredCards, columnSorts])

  const toggleColumnSelection = (columnId: string) => {
    const visibleIds = getPreparationColumnSelectionIds(columnId, columnData[columnId]?.cards ?? [])
    if (visibleIds.length === 0) return

    const visibleIdSet = new Set(visibleIds)
    const hasIncompatibleSelection = [...selectedCardIds].some(cardId => {
      if (visibleIdSet.has(cardId)) return false
      const selectedCard = cards.find(card => card.card_id === cardId)
      return selectedCard?.status === 'PENDING_ROUTE_PREP' || selectedCard?.status === 'INVOICED_READY_FOR_ROUTE'
    })
    if (hasIncompatibleSelection) {
      setBulkPrintError('Limpia la selección de la otra etapa antes de seleccionar todas estas tarjetas.')
      return
    }

    const allSelected = visibleIds.every(cardId => selectedCardIds.has(cardId))
    setSelectedCardIds(current => {
      const next = new Set(current)
      for (const cardId of visibleIds) {
        if (allSelected) next.delete(cardId)
        else next.add(cardId)
      }
      return next
    })
    setBulkPrintError(null)
  }

  const selectedPendingCards = useMemo(
    () => (columnData['PENDING_ROUTE_PREP']?.cards ?? []).filter(card => selectedCardIds.has(card.card_id)),
    [columnData, selectedCardIds],
  )
  const selectedRouteCards = useMemo(
    () => (columnData['INVOICED_READY_FOR_ROUTE']?.cards ?? []).filter(card => selectedCardIds.has(card.card_id)),
    [columnData, selectedCardIds],
  )
  const selectedCards = useMemo(
    () => [...selectedPendingCards, ...selectedRouteCards],
    [selectedPendingCards, selectedRouteCards],
  )
  const selectedInvoicedCards = useMemo(
    () => selectedRouteCards.filter(card => (
      card.status === 'INVOICED_READY_FOR_ROUTE'
      && card.invoice_cancelled_by_credit_note !== true
      && Boolean(card.invoice_folio)
    )),
    [selectedRouteCards],
  )
  const isMixedStageSelection = selectedPendingCards.length > 0 && selectedRouteCards.length > 0
  const canPrepareOrders = selectedCards.length > 0 && selectedPendingCards.length === selectedCards.length
  const canPrepareRouteGuide = canInvoice
    && selectedCards.length > 0
    && selectedRouteCards.length === selectedCards.length
    && selectedInvoicedCards.length === selectedRouteCards.length
  const selectionSummary = useMemo(() => summarizePreparationSelection(selectedCards), [selectedCards])
  const boardSummary = useMemo(() => summarizePreparationBoard(filteredCards), [filteredCards])
  const profitabilitySummary = useMemo(
    () => aggregatePreparationProfitability(filteredCards, profitabilityByNv),
    [filteredCards, profitabilityByNv],
  )
  const profitabilityUtilityLabel = profitabilitySummary
    ? formatPreparationClp(profitabilitySummary.estimatedGrossProfit)
    : '—'
  const profitabilityMarginLabel = profitabilitySummary
    ? formatPreparationProfitabilityPercent(profitabilitySummary.estimatedMarginPct)
    : '—'
  const visibleProfitabilityNvIds = useMemo(
    () => [...new Set(filteredCards.map(card => Number(card.nv_bsale_id)).filter(value => Number.isSafeInteger(value) && value > 0))],
    [filteredCards],
  )
  const missingCostNvCount = useMemo(
    () => countPreparationNvsWithMissingCost(visibleProfitabilityNvIds, profitabilityByNv),
    [visibleProfitabilityNvIds, profitabilityByNv],
  )
  const profitabilityCoverageValue = profitabilitySummary
    ? formatPreparationProfitabilityPercent(profitabilitySummary.costCoveragePct)
    : '—'
  const profitabilityCostSub = missingCostNvCount > 0
    ? `${missingCostNvCount} NV pendiente${missingCostNvCount === 1 ? '' : 's'}`
    : profitabilitySummary
      ? 'Costo completo'
      : profitabilityError
        ? 'No disponible'
        : profitabilityLoading
          ? 'Calculando…'
          : ''
  const missingCostNetAmount = useMemo(
    () => sumPreparationMissingCostNet(visibleProfitabilityNvIds, profitabilityByNv),
    [visibleProfitabilityNvIds, profitabilityByNv],
  )
  const canOpenMissingCostDetail = canViewExclusions
    && missingCostNvCount > 0
    && !profitabilityLoading
    && !profitabilityError
    && Boolean(profitabilityCompanyId)

  const openMissingCostDetail = async () => {
    if (!profitabilityCompanyId || !canOpenMissingCostDetail) return
    const nvIds = visibleProfitabilityNvIds
    setMissingCostOpen(true)
    setMissingCostError(null)
    const toLoad = getMissingCostLineNvsToLoad(nvIds)
    if (toLoad.length === 0) {
      setMissingCostRows(getCachedMissingCostLinesForNvs(nvIds))
      setMissingCostLoading(false)
      return
    }
    const seq = ++missingCostSeqRef.current
    setMissingCostLoading(true)
    try {
      const result = await getSalesOrderPreparationMissingCostLinesV1({ companyId: profitabilityCompanyId, nvIds: toLoad })
      if (seq !== missingCostSeqRef.current) return
      if (result.error) {
        setMissingCostError(result.error)
        setMissingCostRows(getCachedMissingCostLinesForNvs(nvIds))
        return
      }
      cacheMissingCostLinesForNvs(toLoad, result.data)
      setMissingCostRows(getCachedMissingCostLinesForNvs(nvIds))
      setMissingCostError(null)
    } catch (error) {
      if (seq !== missingCostSeqRef.current) return
      setMissingCostError(error instanceof Error ? error.message : 'No se pudo cargar el detalle de costos.')
      setMissingCostRows(getCachedMissingCostLinesForNvs(nvIds))
    } finally {
      if (seq === missingCostSeqRef.current) setMissingCostLoading(false)
    }
  }

  const handleExclusionConfirm = async ({ reason, observation }: ExclusionConfirmInput): Promise<ExclusionConfirmResult> => {
    const card = excludeCard
    if (!card) return { ok: false, error: 'No hay Nota de Venta seleccionada.' }
    if (!canManageExclusions || !canViewExclusions) return { ok: false, error: 'No autorizado para excluir Notas de Venta.' }
    const result = await excludeSalesOrderPreparationNv({
      bsaleNvId: card.nv_bsale_id,
      reason,
      observation,
    })
    if (!result.ok && result.status !== 'already_exists') {
      return { ok: false, error: result.error ?? 'No se pudo excluir la Nota de Venta.' }
    }
    if (result.status === 'already_exists') {
      toast.info(`La NV #${card.nv_folio} ya estaba excluida de preparación.`)
    } else {
      toast.success(`NV #${card.nv_folio} excluida de preparación`)
    }
    setExclusionsVersion(current => current + 1)
    await loadBoard({ force: true })
    return { ok: true }
  }

  const showInitialSkeleton = loading && cards.length === 0 && !boardError
  const backgroundProgressActive = !showInitialSkeleton && (
    refreshing
    || syncingBsale
    || (profitabilityLoading && cards.length > 0)
  )
  const canVerifyClientCommercial = !isOperatorBodega
  const activeFilterCount = effectiveSelectedComunas.size + (effectiveSellerKey ? 1 : 0)
  const hasFilters = Boolean(searchTerm || activeFilterCount > 0)
  const profitabilityLoadingInline = !profitabilitySummary && profitabilityLoading
  const profitabilityCoverageLabel = missingCostNvCount > 0
    ? `${profitabilityCoverageValue} (${missingCostNvCount} NV)`
    : profitabilityCoverageValue

  const toggleComunaFilter = (key: string) => {
    setSelectedComunas(current => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleSellerFilter = (key: string) => setFilterSellerKey(key)
  const clearFilters = () => {
    setSearchTerm('')
    setSelectedComunas(new Set())
    setFilterSellerKey('')
  }

  const updatedTimeLabel = lastUpdatedAt
    ? new Date(lastUpdatedAt).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })
    : null
  const syncHealthTimeLabel = syncHealth?.completedAt
    ? new Date(syncHealth.completedAt).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })
    : null
  const updatedLabel = boardError
    ? 'Con error'
    : loading || !syncHealth
      ? '—'
      : syncHealth.label
  const roleLabel = isOperatorBodega ? 'Operador Bodega · precios visibles' : 'Preparación de Pedidos V2'
  const updatedTitle = [
    syncHealth
      ? `Sync Bsale: ${syncHealth.label}${syncHealthTimeLabel ? ` (${syncHealthTimeLabel})` : ''}`
      : null,
    syncHealth?.errorMessage ? `Último error: ${syncHealth.errorMessage}` : null,
    updatedTimeLabel ? `Tablero actualizado ${updatedTimeLabel}` : null,
    roleLabel,
  ].filter(Boolean).join(' · ')
  const syncHealthTone = boardError ? 'error' : (syncHealth?.tone ?? 'warning')
  const syncStatusDotClass = refreshing || syncingBsale
    ? 'animate-spin border border-current border-t-transparent'
    : syncHealthTone === 'error'
      ? 'bg-red-500'
      : syncHealthTone === 'warning'
        ? 'bg-amber-500'
        : 'bg-emerald-500'

  return (
    <div className="flex h-[calc(100vh-110px)] w-full flex-col overflow-hidden bg-[#EFE9E1] text-[#322D29]">
      {/* Header / Toolbar */}
      <div className="flex-none border-b border-[#D1C7BD] bg-[#FCFBF9] shadow-xs">
        <div className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1 sm:px-3">
          <Link
            href="/dashboard"
            aria-label="Volver a Bodega"
            title="Volver a Bodega"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-transparent px-1.5 text-[11px] font-medium text-[#6B625C] transition-colors hover:border-[#D1C7BD]/70 hover:bg-[#F5F0EA] hover:text-[#322D29]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="whitespace-nowrap">Bodega</span>
          </Link>

          <div
            role="status"
            aria-label={`Actualizado ${updatedLabel}`}
            title={updatedTitle}
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap px-0.5 text-[11px] font-medium tabular-nums text-[#6B625C]"
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${syncStatusDotClass}`} aria-hidden="true" />
            <span>{syncingBsale ? 'Sincronizando Bsale...' : `Actu: ${updatedLabel}`}</span>
          </div>

          <button
            type="button"
            aria-label="Actualizar tablero y sincronizar Bsale"
            title="Actualizar tablero y sincronizar Bsale"
            onClick={() => void handleManualRefresh()}
            disabled={refreshing || syncingBsale}
            aria-busy={refreshing || syncingBsale}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-transparent px-1.5 text-[11px] font-medium text-[#6B625C] transition-colors hover:border-[#D1C7BD]/70 hover:bg-[#F5F0EA] hover:text-[#322D29] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${refreshing || syncingBsale ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{syncingBsale ? 'Sincronizando…' : refreshing ? 'Actualizando…' : 'Actualizar'}</span>
          </button>

          {canViewExclusions && (
            <button
              type="button"
              aria-label="Exclusiones"
              title="Exclusiones"
              onClick={() => setExclusionsOpen(true)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-transparent px-1.5 text-[11px] font-medium text-[#6B625C] transition-colors hover:border-[#D1C7BD]/70 hover:bg-[#F5F0EA] hover:text-[#322D29] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#72383D]/30"
            >
              <ShieldCheck className="h-3 w-3" />
              <span className="hidden sm:inline">Exclusiones</span>
            </button>
          )}

          <span className="h-4 w-px shrink-0 bg-[#D1C7BD]" aria-hidden="true" />

          <div className="flex min-w-[260px] flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-none text-[#6B625C]">
            <InlineMetric
              label="Pedidos"
              value={boardSummary.nvCount}
              title="Notas de venta visibles en el tablero"
            />
            <span className="text-[#C9BFB4]" aria-hidden="true">·</span>
            <InlineMetric
              label="Unidades"
              value={boardSummary.units.toLocaleString('es-CL')}
              title="Unidades totales solicitadas en las NV visibles"
            />
            <span className="text-[#C9BFB4]" aria-hidden="true">·</span>
            <InlineMetric
              label="Comunas"
              value={boardSummary.comunas.length}
              title={boardSummary.comunas.length > 0 ? `Comunas: ${boardSummary.comunas.join(' · ')}` : 'Sin comunas en las NV visibles'}
            />
            <span className="text-[#C9BFB4]" aria-hidden="true">·</span>
            <InlineMetric
              label="Monto"
              value={formatPreparationClp(boardSummary.amount)}
              accent
              title={hasFilters ? `Monto bruto filtrado de ${cards.length} NV` : 'Monto bruto de las Notas de Venta visibles (gross_amount ?? total_amount)'}
            />
            <span className="text-[#C9BFB4]" aria-hidden="true">·</span>
            <InlineMetric
              label="Utilidad est."
              value={profitabilityUtilityLabel}
              accent
              loading={profitabilityLoadingInline}
              title={profitabilityLoading ? 'Calculando rentabilidad…' : 'Venta neta cubierta menos último costo válido de recepción.'}
            />
            <span className="text-[#C9BFB4]" aria-hidden="true">·</span>
            <InlineMetric
              label="Margen"
              value={profitabilityMarginLabel}
              loading={profitabilityLoadingInline}
              title="Margen estimado sobre venta cubierta."
            />
            <span className="text-[#C9BFB4]" aria-hidden="true">·</span>
            <InlineMetric
              label="Costo id."
              value={profitabilityCoverageLabel}
              loading={profitabilityLoadingInline}
              title={canOpenMissingCostDetail
                ? `${profitabilityCostSub} · Clic para ver artículos sin costo.`
                : profitabilityCostSub
                  ? `${profitabilityCostSub} · Porcentaje de la venta neta con costo de compra identificado.`
                  : 'Porcentaje de la venta neta con costo de compra identificado.'}
              onClick={canOpenMissingCostDetail ? () => { void openMissingCostDetail() } : undefined}
              ariaLabel={canOpenMissingCostDetail ? `Ver ${missingCostNvCount} NV con costos faltantes` : undefined}
            />
          </div>

          <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">
            <div className="relative w-36 min-w-[112px] sm:w-44">
              <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[#322D29]/45" />
              <input
                type="text"
                aria-label="Buscar NV, cliente, comuna o fecha"
                placeholder="Buscar NV, cliente..."
                value={searchTerm}
                onChange={event => setSearchTerm(event.target.value)}
                className="h-7 w-full rounded-md border border-[#D1C7BD]/80 bg-white pl-7 pr-2 text-[11px] font-medium text-[#322D29] shadow-xs transition-colors placeholder:text-[#322D29]/40 focus:border-[#72383D] focus:outline-none focus:ring-2 focus:ring-[#72383D]/20"
              />
            </div>

            <button
              type="button"
              aria-label="Filtros"
              aria-pressed={showAdvanced}
              title="Filtros"
              onClick={() => setShowAdvanced(value => !value)}
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-semibold shadow-xs transition-colors ${
                showAdvanced ? 'border-[#72383D]/40 bg-[#F5EDE9] text-[#72383D]' : 'border-[#D1C7BD]/80 bg-white text-[#322D29]/70 hover:bg-[#F5F0EA]'
              }`}
            >
              <SlidersHorizontal className="h-3 w-3" />
              <span className="hidden sm:inline">Filtros</span>
              {activeFilterCount > 0 && (
                <span
                  className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#72383D] px-1 text-[9px] font-bold tabular-nums text-white"
                  aria-hidden="true"
                >
                  {activeFilterCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {showAdvanced && (
          <div
            aria-label="Opciones de filtros"
            className="flex min-w-0 flex-nowrap items-center gap-2 overflow-x-auto whitespace-nowrap border-t border-[#D1C7BD]/70 px-2.5 py-1.5 text-xs sm:px-3"
          >
            <div className="flex shrink-0 items-center gap-1.5" title="Sólo vendedores presentes en las NV del board.">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">Vendedor</span>
              <select
                aria-label="Filtrar por vendedor"
                value={effectiveSellerKey}
                onChange={event => toggleSellerFilter(event.target.value)}
                className="h-7 w-36 rounded-md border border-[#D1C7BD]/80 bg-white px-2 text-xs font-medium text-[#322D29] shadow-xs focus:border-[#72383D] focus:outline-none focus:ring-2 focus:ring-[#72383D]/20"
              >
                <option value="">Todos</option>
                {sellerOptions.map(option => (
                  <option key={option.key} value={option.key}>{option.label} ({option.count})</option>
                ))}
              </select>
            </div>

            <span className="h-4 w-px shrink-0 bg-[#D1C7BD]" aria-hidden="true" />

            <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">Comunas ({comunaOptions.length})</span>
              <button
                type="button"
                onClick={() => setSelectedComunas(new Set(comunaOptions.map(option => option.key)))}
                disabled={comunaOptions.length === 0}
                className="h-6 shrink-0 rounded px-1.5 text-xs font-semibold text-[#72383D] hover:bg-[#F5EDE9] disabled:opacity-40"
              >
                Todas
              </button>
              <span className="text-[#D1C7BD]" aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => setSelectedComunas(new Set())}
                disabled={selectedComunas.size === 0}
                className="h-6 shrink-0 rounded px-1.5 text-xs font-semibold text-[#322D29]/60 hover:bg-[#F5F0EA] hover:text-[#322D29] disabled:opacity-40"
              >
                Limpiar
              </button>

              {comunaOptions.length === 0 ? (
                <span className="px-1 text-xs italic text-[#322D29]/40">Sin comunas en el board</span>
              ) : (
                comunaOptions.map(option => {
                  const checked = effectiveSelectedComunas.has(option.key)
                  return (
                    <label
                      key={option.key}
                      className={`inline-flex h-6 shrink-0 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 text-xs transition-colors ${
                        checked ? 'bg-[#72383D] font-semibold text-white shadow-xs' : 'border border-[#DDD4CA] bg-white font-medium text-[#322D29]/75 hover:bg-[#F5F0EA]'
                      }`}
                    >
                      <input type="checkbox" checked={checked} onChange={() => toggleComunaFilter(option.key)} className="h-2.5 w-2.5 shrink-0 rounded accent-[#72383D]" />
                      <span>{option.label}</span>
                      <span className={`text-[9px] font-bold tabular-nums ${checked ? 'text-white/80' : 'text-[#322D29]/50'}`}>{option.count}</span>
                    </label>
                  )
                })
              )}

              {hasFilters && (
                <>
                  <span className="h-4 w-px shrink-0 bg-[#D1C7BD]" aria-hidden="true" />
                  <button
                    type="button"
                    aria-label="Limpiar filtros"
                    title="Limpiar filtros"
                    onClick={clearFilters}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-xs font-semibold text-[#322D29]/65 hover:bg-[#F5F0EA] hover:text-[#322D29]"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" /> Limpiar filtros
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {boardError && cards.length > 0 && (
        <div role="alert" className="flex-none border-b border-red-300/60 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-800">
          No se pudo actualizar el tablero: {boardError}
        </div>
      )}

      {bsaleSyncNotice && (
        <div role="alert" className="flex flex-none items-start justify-between gap-2 border-b border-amber-300/70 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900">
          <span>{bsaleSyncNotice}</span>
          <button
            type="button"
            onClick={() => setBsaleSyncNotice(null)}
            aria-label="Cerrar aviso de sincronización Bsale"
            className="shrink-0 rounded p-0.5 text-amber-800 hover:bg-amber-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {selectionSummary.nvCount > 0 && (
        <div className="flex-none border-b border-[#72383D]/20 bg-[#FBF6F3] px-4 py-2.5 transition-all">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="font-bold text-[#72383D]">
                {selectionSummary.nvCount} NV seleccionada{selectionSummary.nvCount === 1 ? '' : 's'}
              </span>
              {selectionSummary.amount > 0 && (
                <span className="font-semibold text-[#322D29]/80">· {formatPreparationClp(selectionSummary.amount)}</span>
              )}
              <span className="text-[#322D29]/65">· {selectionSummary.units} unidades</span>
              {selectionSummary.comunas.length > 0 && (
                <span className="text-[#322D29]/65">· {selectionSummary.comunas.join(' / ')}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {canPrepareRouteGuide && (
                <button
                  type="button"
                  onClick={() => void handlePrepareRouteGuide(selectedInvoicedCards)}
                  disabled={preparingRouteGuide}
                  aria-busy={preparingRouteGuide}
                  title="Abrir Guías de Ruta con las facturas confirmadas seleccionadas"
                  className="flex items-center gap-1.5 rounded-lg bg-[#72383D] px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#5F2F33] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {preparingRouteGuide && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {preparingRouteGuide ? 'Preparando guía…' : `Preparar Guía de Ruta (${selectedInvoicedCards.length})`}
                </button>
              )}
              {canPrepareOrders && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleBulkPrint('prepare')}
                    disabled={isBulkPrinting || movingCardIds.size > 0}
                    className="flex items-center gap-1.5 rounded-lg bg-[#72383D] px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-white shadow-xs transition-colors hover:bg-[#612F34] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isBulkPrinting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Printer className="h-3.5 w-3.5" />}
                    {isBulkPrinting ? 'Procesando…' : `Imprimir y preparar (${selectionSummary.nvCount})`}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleBulkPrint('print')}
                    disabled={isBulkPrinting || movingCardIds.size > 0}
                    className="flex items-center gap-1.5 rounded-lg border border-[#D1C7BD] bg-white px-3 py-1.5 text-xs font-semibold text-[#322D29]/80 shadow-xs transition-colors hover:bg-[#F5F0EA] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    Imprimir sin mover
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={clearSelection}
                disabled={isBulkPrinting || movingCardIds.size > 0}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-[#322D29]/60 hover:text-[#322D29] hover:bg-black/5 disabled:opacity-50 transition-colors"
              >
                <X className="w-3.5 h-3.5" /> Limpiar selección
              </button>
            </div>
          </div>
          {isMixedStageSelection && (
            <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800">
              Selecciona únicamente pedidos pendientes o facturas en espera de Guía de Ruta; no se pueden operar etapas mezcladas.
            </p>
          )}
          {bulkPrintError && (
            <p className="mt-2 rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2.5 py-1 text-xs font-medium text-[#8A4B4B]">
              {bulkPrintError}
            </p>
          )}
        </div>
      )}

      {/* Kanban Board */}
      <div className="relative flex-1 overflow-x-auto overflow-y-hidden bg-[#EFE9E1]">
        {backgroundProgressActive && (
          <div
            role="progressbar"
            aria-label="Actualizando tablero"
            aria-valuetext="Cargando datos"
            className="pointer-events-none absolute inset-x-0 top-0 z-40 h-[3px] overflow-hidden bg-[#72383D]/10"
          >
            <div className="preparation-progress-bar h-full rounded-full bg-[#72383D]" />
          </div>
        )}
        {showInitialSkeleton ? (
          <PreparationBoardSkeletonV2 />
        ) : boardError && cards.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
            <p className="text-sm font-medium text-[#8A4B4B]">{boardError}</p>
            <button
              type="button"
              onClick={() => void loadBoard({ force: true, showSpinner: true })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#72383D] px-3 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#5F2F33]"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Reintentar
            </button>
          </div>
        ) : (
          <DndContext
            sensors={dndSensors}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
            <div className="relative h-full px-2 pb-2 pr-1 pt-1.5">
              {activeDragCard && (
                <div
                  aria-hidden="true"
                  className="preparation-drag-backdrop pointer-events-none absolute inset-0 z-20 bg-[#322D29]/20"
                />
              )}
              <div className="relative z-10 flex h-full w-max min-w-full items-stretch gap-2 pr-3">
                {COLUMNS.map(column => {
                  const data = columnData[column.id]
                  return (
                    <KanbanColumnV2
                      key={column.id}
                      column={column}
                      cards={data?.cards ?? []}
                      columnAmount={data?.amount ?? 0}
                      activeDragCard={activeDragCard}
                      columnSort={columnSorts[column.id] ?? 'default'}
                      onColumnSortChange={sort => setColumnSorts(current => ({ ...current, [column.id]: sort }))}
                      selectedCardIds={selectedCardIds}
                      onToggleSelected={handleToggleSelected}
                      onSelectAll={() => toggleColumnSelection(column.id)}
                      onOpenCard={openCardDetail}
                      onReviewBsaleChange={onReviewBsaleChange}
                      onMoveCard={handleMoveCard}
                      movingCardIds={movingCardIds}
                      viewerUserId={viewerUserId}
                      isSuperUsuario={isSuperUsuario}
                      profitabilityByNv={profitabilityByNv}
                      canVerifyClientCommercial={canVerifyClientCommercial}
                      onClientCommercialStatusChange={handleClientCommercialStatusChange}
                      canVerifyCommercialVerification={canInvoice}
                      verifyingCommercialCardIds={verifyingCommercialCardIds}
                      onVerifyCommercialVerification={card => { void handleVerifyCommercialVerification(card) }}
                      canInvoice={canInvoice}
                      onInvoice={card => { void openInvoiceReviewV2(card) }}
                      onViewInvoice={card => { void openInvoiceDocumentsV2(card) }}
                      canManageExclusions={canManageExclusions && canViewExclusions}
                      onExclude={setExcludeCard}
                      onOpenMissingCost={canOpenMissingCostDetail ? () => { void openMissingCostDetail() } : undefined}
                    />
                  )
                })}
              </div>
            </div>
            <DragOverlay
              zIndex={9999}
              dropAnimation={{ duration: 180, easing: 'cubic-bezier(0.2, 0, 0, 1)' }}
            >
              {activeDragCard ? (
                <div className="w-[300px]">
                  <SalesOrderCardV2
                    card={activeDragCard}
                    isDragOverlay
                    onOpen={() => {}}
                    isMoving={movingCardIds.has(activeDragCard.card_id)}
                    viewerUserId={viewerUserId}
                    isSuperUsuario={isSuperUsuario}
                    costStatus={profitabilityByNv[String(activeDragCard.nv_bsale_id)]?.cost_status ?? null}
                    canInvoice={false}
                  />
                </div>
              ) : null}
            </DragOverlay>
          </DndContext>
        )}
      </div>

      {selectedCardForDrawer && (
        <SalesOrderDetailV2
          key={`detail-${selectedCardForDrawer.card_id}`}
          card={selectedCardForDrawer}
          detail={selectedCardDetail?.card.card_id === selectedCardForDrawer.card_id ? selectedCardDetail : null}
          loadingDetail={loadingCardDetail}
          detailError={cardDetailError}
          onClose={closeCardDetail}
          onMoveCard={handleMoveCard}
          isMoving={movingCardIds.has(selectedCardForDrawer.card_id)}
          onReviewBsaleChange={onReviewBsaleChange}
          onRefreshDetail={refreshCardDetailAfterLineChange}
          onAuditFinalized={handleAuditFinalized}
          isSuperUsuario={isSuperUsuario}
          canInvoice={canInvoice}
          onInvoice={card => { void openInvoiceReviewV2(card) }}
          onViewInvoice={card => { void openInvoiceDocumentsV2(card) }}
          onPrepareRouteGuide={canInvoice ? card => { void handlePrepareRouteGuide([card]) } : undefined}
          isPreparingRouteGuide={preparingRouteGuide}
          canVerifyClientCommercial={canVerifyClientCommercial}
          onClientCommercialStatusChange={handleClientCommercialStatusChange}
          canVerifyCommercialVerification={canInvoice}
          isVerifyingCommercialVerification={verifyingCommercialCardIds.has(selectedCardForDrawer.card_id)}
          onVerifyCommercialVerification={card => { void handleVerifyCommercialVerification(card) }}
          onCreditNote={card => { void openCreditNoteFromCard(card) }}
          isOpeningCreditNote={openingCreditNoteCardId === selectedCardForDrawer.card_id}
        />
      )}

      {reviewingBsaleChangeCard && (
        <BsaleChangeReviewModalV2
          key={`bsale-review-${reviewingBsaleChangeCard.card_id}`}
          card={reviewingBsaleChangeCard}
          diff={reviewingBsaleChangeCard.bsale_change_diff ?? null}
          previousLines={reviewingBsaleChangeCard.bsale_change_previous_lines ?? null}
          currentLines={reviewingBsaleChangeCard.bsale_change_current_lines ?? null}
          onClose={closeBsaleChangeReview}
          onAccepted={async result => {
            const openCardId = selectedCard?.card_id ?? null
            const sourceCard = selectedCard ?? reviewingBsaleChangeCard
            await loadBoard({ force: true })
            if (openCardId && sourceCard) {
              await loadCardDetail(
                { ...sourceCard, has_bsale_change: false, bsale_change_diff: null },
                { force: true, showLoading: true },
              )
            }
            if (result.reopenedToAudit) {
              toast.warning(
                `La NV #${sourceCard?.nv_folio ?? reviewingBsaleChangeCard.nv_folio} volvió a En auditoría por cambios de Bsale. Debes re-auditar cantidades y bultos antes de facturar.`,
                { id: 'preparation-v2-bsale-reopened-audit', duration: 7000 },
              )
            } else {
              toast.success(
                `Cambios de Bsale aceptados para NV #${sourceCard?.nv_folio ?? reviewingBsaleChangeCard.nv_folio}.`,
                { id: 'preparation-v2-bsale-accepted' },
              )
            }
            setMoveNotice(null)
          }}
        />
      )}

      <InvoiceReviewModal
        open={invoiceReviewOpen}
        snapshot={invoiceReviewSnapshot}
        loading={invoiceReviewLoading}
        error={invoiceReviewError}
        onOpenChange={nextOpen => {
          setInvoiceReviewOpen(nextOpen)
          if (!nextOpen) {
            setInvoiceReviewLoading(false)
            invoicePreviewSeqRef.current += 1
          }
        }}
        onContinue={(selection: InvoiceCommercialSelection) => {
          if (invoiceReviewSnapshot) {
            setInvoiceReviewSnapshot({
              ...invoiceReviewSnapshot,
              commercial_selection: selection,
              draft_payload: buildInvoiceDraftPayload(
                selection,
                invoiceReviewSnapshot.total_amount,
                invoiceReviewSnapshot.invoice_emission_date ?? invoiceReviewSnapshot.emission_date,
              ),
            })
          }
          setInvoiceReviewOpen(false)
          setInvoiceConfirmationOpen(true)
        }}
        onConfigureClient={() => toast.info('Configure la forma de pago predeterminada desde Cliente 360.')}
      />

      <InvoiceConfirmationModalV2
        key={`invoice-confirmation-${invoiceReviewSnapshot?.card_id ?? 'none'}`}
        open={invoiceConfirmationOpen}
        snapshot={invoiceReviewSnapshot}
        onOpenChange={setInvoiceConfirmationOpen}
        onConfirm={confirmInvoiceEmission}
        onEmissionBlocked={() => toast.error('La emisión real está deshabilitada: contrato Bsale aún no habilitado.')}
      />

      <Dialog open={invoiceBlockerOpen} onOpenChange={setInvoiceBlockerOpen}>
        <DialogContent className="w-[calc(100vw-2rem)] max-w-xl border-[#DDD4CA] bg-[#FCFAF7] text-[#322D29]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base font-semibold">
              <Flag className="h-4 w-4 shrink-0 fill-red-600 text-red-600" aria-hidden="true" />
              {invoiceBlockerTitle}
            </DialogTitle>
            <DialogDescription>
              No se inició ningún intento de facturación ni se envió información a Bsale.
            </DialogDescription>
          </DialogHeader>
          {invoiceBlockerDetail && (
            <p className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-950">
              {invoiceBlockerDetail}
            </p>
          )}
          <div className="space-y-2">
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">Bloqueos detectados</p>
            <ul className="max-h-[45vh] space-y-1.5 overflow-y-auto">
              {invoiceBlockerCodes.map(code => (
                <li key={code} className="rounded-md border border-[#E5DDD5] bg-white px-3 py-2">
                  <p className="text-xs font-semibold text-[#322D29]">{formatInvoiceBlockerLabel(code)}</p>
                  <p className="mt-0.5 break-all font-mono text-[10px] text-[#6B625C]">{code}</p>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setInvoiceBlockerOpen(false)}
              className="rounded-md bg-[#72383D] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#612F34]"
            >
              Cerrar
            </button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={invoiceDocumentsOpen}
        onOpenChange={nextOpen => {
          setInvoiceDocumentsOpen(nextOpen)
          if (!nextOpen) {
            invoiceDocumentSeqRef.current += 1
            setInvoiceDocumentsLoading(false)
            setInvoiceDocumentsCard(null)
          }
        }}
      >
        <DialogContent className="max-h-[88vh] w-[calc(100vw-2rem)] overflow-y-auto border-[#DDD4CA] bg-[#FCFAF7] text-[#322D29] sm:!max-w-[1100px]">
          <DialogHeader>
            <DialogTitle>Documento tributario</DialogTitle>
            <DialogDescription>
              Datos del documento y acceso a la representación oficial Bsale. Vista de solo lectura.
            </DialogDescription>
          </DialogHeader>
          {invoiceDocumentsLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-[#6B625C]">
              <Loader2 className="h-4 w-4 animate-spin text-[#72383D]" /> Cargando factura…
            </div>
          ) : invoiceDocumentsError ? (
            <p role="alert" className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-3 py-2 text-xs text-[#8A4B4B]">
              {invoiceDocumentsError}
            </p>
          ) : invoiceDocuments.length > 0 ? (
            <InvoiceDocumentsDetail
              documents={invoiceDocuments}
              onCreditNote={document => {
                const card = invoiceDocumentsCard
                if (!card) {
                  toast.error('No se encontró la tarjeta de la factura.')
                  return
                }
                if (
                  card.invoice_cancelled_by_credit_note === true
                  || document.document_status === 'CANCELLED'
                  || document.status === 'CANCELLED'
                ) {
                  toast.warning('La factura ya está anulada con Nota de Crédito.')
                  return
                }
                setCreditNoteDocument(document as PreparationInvoiceDocumentPreviewV2Document)
                setCreditNoteOpen(true)
                setInvoiceDocumentsOpen(false)
                invoiceDocumentSeqRef.current += 1
                setInvoiceDocumentsLoading(false)
              }}
            />
          ) : (
            <p className="py-8 text-center text-xs text-[#6B625C]">No se encontraron facturas vinculadas a esta tarjeta.</p>
          )}
        </DialogContent>
      </Dialog>

      {creditNoteOpen && invoiceDocumentsCard && creditNoteDocument && (
        <CreditNoteConfirmationModalV2
          key={`${invoiceDocumentsCard.card_id}:${creditNoteDocument.invoice_bsale_id ?? creditNoteDocument.invoice_folio}`}
          open={creditNoteOpen}
          nvFolio={invoiceDocumentsCard.nv_folio}
          invoiceFolio={creditNoteDocument.invoice_folio}
          clientName={creditNoteDocument.client_name ?? invoiceDocumentsCard.client_name ?? ''}
          totalAmount={creditNoteDocument.total_amount}
          lines={(creditNoteDocument.credit_note_lines ?? []).map(line => ({
            sku: line.sku,
            quantity: line.quantity,
          }))}
          onOpenChange={nextOpen => {
            setCreditNoteOpen(nextOpen)
            if (!nextOpen) {
              setCreditNoteDocument(null)
              setInvoiceDocumentsCard(null)
            }
          }}
          onConfirm={handleConfirmCreditNote}
          onPdfPopupBlocked={() => {
            const url = creditNotePdfUrlRef.current
            toast.warning(
              'El navegador bloqueó la apertura automática del PDF de la Nota de Crédito. Usa el botón de respaldo para abrirlo e imprimirlo.',
              {
                id: 'preparation-v2-credit-note-pdf-blocked',
                duration: 9000,
                ...(url
                  ? {
                      action: {
                        label: 'Abrir PDF NC',
                        onClick: () => {
                          window.open(url, '_blank', 'noopener,noreferrer')
                        },
                      },
                    }
                  : {}),
              },
            )
          }}
        />
      )}

      <PreparationExclusionDialog
        card={excludeCard}
        open={!!excludeCard}
        onOpenChange={next => { if (!next) setExcludeCard(null) }}
        onConfirm={handleExclusionConfirm}
      />

      {canViewExclusions && (
        <PreparationExclusionsDrawer
          open={exclusionsOpen}
          onOpenChange={setExclusionsOpen}
          canRevoke={canManageExclusions && canViewExclusions}
          refreshToken={exclusionsVersion}
          onChanged={async () => { await loadBoard({ force: true }) }}
        />
      )}

      <PreparationMissingCostDialog
        open={missingCostOpen}
        loading={missingCostLoading}
        error={missingCostError}
        rows={missingCostRows}
        missingNvCount={missingCostNvCount}
        missingNetAmount={missingCostNetAmount}
        onOpenChange={next => { if (!missingCostLoading) setMissingCostOpen(next) }}
      />

      {moveNotice && (
        <div className="pointer-events-none fixed inset-x-0 top-5 z-[80] flex justify-center px-4">
          <div
            role={moveNotice.tone === 'error' ? 'alert' : 'status'}
            aria-live={moveNotice.tone === 'error' ? 'assertive' : 'polite'}
            className={`pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-xl border bg-white px-4 py-3 shadow-2xl ${
              moveNotice.tone === 'success'
                ? 'border-emerald-300'
                : moveNotice.tone === 'warning'
                  ? 'border-amber-300'
                  : 'border-red-300'
            }`}
          >
            <span
              className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                moveNotice.tone === 'success'
                  ? 'bg-emerald-100 text-emerald-700'
                  : moveNotice.tone === 'warning'
                    ? 'bg-amber-100 text-amber-700'
                    : 'bg-red-100 text-red-700'
              }`}
            >
              {moveNotice.tone === 'success'
                ? <CheckCircle2 className="h-4 w-4" />
                : <AlertTriangle className="h-4 w-4" />}
            </span>
            <div className="min-w-0 flex-1">
              <p
                className={`text-[11px] font-bold uppercase tracking-wider ${
                  moveNotice.tone === 'success'
                    ? 'text-emerald-800'
                    : moveNotice.tone === 'warning'
                      ? 'text-amber-900'
                      : 'text-red-800'
                }`}
              >
                {moveNotice.tone === 'success'
                  ? 'Movimiento exitoso'
                  : moveNotice.tone === 'warning'
                    ? 'Atención'
                    : 'No se pudo completar'}
              </p>
              <p className="mt-0.5 break-words text-xs font-medium leading-snug text-[#322D29]">
                {moveNotice.message}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setMoveNotice(null)}
              className="shrink-0 rounded-full p-1 text-[#6B625C] transition-colors hover:bg-[#F5F0EA] hover:text-[#322D29]"
              aria-label="Cerrar aviso"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
