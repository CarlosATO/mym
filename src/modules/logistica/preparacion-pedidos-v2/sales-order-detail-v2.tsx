'use client'

import { Fragment, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeft, ArrowRight, Building2, CheckCheck, CheckCircle2, ClipboardCheck, FileMinus, FileText, Flag, Hash, Loader2, MapPin, Package, Phone, Printer, RefreshCw, Route, ShieldAlert, ShieldCheck, User, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  confirmPreparationAuditLineV2,
  excludePreparationLineV2,
  finalizePreparationAuditV2,
  registerAllPreparationAuditLinesV2,
  registerAllPreparationLinesV2,
  resolvePreparationAuditIncidentV2,
  savePreparationLineQuantityV2,
  setPreparationAuditPackageCountV2,
  takePreparationAuditV2,
  type PreparationAuditDetailV2,
  type PreparationAuditIncidentTypeV2,
  type PreparationCardDetailV2,
  type SalesOrderPreparationCardV2,
} from '@/app/actions/logistica/sales-order-preparation-v2'
import { verifyCardClientCommercialStatus } from '@/app/actions/logistica/sales-order-client-commercial-verification'
import type {
  SalesOrderPreparationCardInfo,
  SalesOrderPreparationItem,
  SalesOrderPreparationLine,
} from '@/app/actions/logistica/sales-order-preparation'
import {
  getPreparationV2AdjacentMoveTarget,
  getPreparationV2FlowStatusForCardStatus,
} from '@/lib/logistica/preparation-v2-movement'
import { generatePreparationOrdersPdf, openPreparationOrdersPdf } from '@/lib/pdf/generate-preparation-orders-pdf'
import { formatPreparationClp, parseDateOnly } from './preparation-board-utils'

function statusLabel(status: string): string {
  if (status === 'PENDING_ROUTE_PREP') return 'Pendiente'
  if (status === 'IN_PREPARATION') return 'En preparación'
  if (status === 'IN_AUDIT') return 'En auditoría'
  if (status === 'AUDITED' || status === 'READY_TO_INVOICE') return 'Pendiente de facturación'
  if (status === 'INVOICED_READY_FOR_ROUTE') return 'Facturada'
  return status || 'Estado operativo'
}

function statusBadgeClasses(status: string): string {
  if (status === 'PENDING_ROUTE_PREP') return 'border-[#AC9C8D]/40 bg-[#F5F0EA] text-[#6B625C]'
  if (status === 'IN_PREPARATION') return 'border-[#B38A55]/40 bg-[#F6EFE2] text-[#806238]'
  if (status === 'IN_AUDIT') return 'border-[#72383D]/30 bg-[#F5EDE9] text-[#72383D]'
  if (status === 'AUDITED' || status === 'READY_TO_INVOICE') return 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
  if (status === 'INVOICED_READY_FOR_ROUTE') return 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
  return 'border-[#D1C7BD] bg-white text-[#6B625C]'
}

function formatMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return formatPreparationClp(Number(value))
}

function formatQuantity(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('es-CL', { maximumFractionDigits: 3 })
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('es-CL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function getAuditExpectedQuantity(line: {
  requested_quantity_snapshot?: number | null
  prepared_quantity_snapshot?: number | null
}): number {
  const requestedRaw = Number(line.requested_quantity_snapshot)
  const preparedRaw = Number(line.prepared_quantity_snapshot)
  const requested = Number.isFinite(requestedRaw) ? requestedRaw : 0
  const prepared = Number.isFinite(preparedRaw) ? preparedRaw : 0
  return requested !== prepared ? requested : prepared
}

function formatLongDate(value: string | null): string {
  if (!value) return '—'
  const date = parseDateOnly(value)
  if (!date) return '—'
  return date.toLocaleDateString('es-CL', { day: 'numeric', month: 'long', year: 'numeric' })
}

type AttemptAlertMeta = {
  tone: 'reconciliation' | 'submitting'
  label: string
  message: string
}

function getAttemptAlertMeta(
  status: string | null | undefined,
  kind: 'invoice' | 'credit_note',
): AttemptAlertMeta | null {
  if (!status) return null
  const subject = kind === 'invoice' ? 'facturación' : 'Nota de Crédito'
  if (status === 'SUBMITTING') {
    return {
      tone: 'submitting',
      label: 'Emisión en curso',
      message: `Existe una emisión de ${subject} en curso para esta tarjeta.`,
    }
  }
  if (status === 'UNKNOWN' || status === 'RECONCILIATION_REQUIRED') {
    return {
      tone: 'reconciliation',
      label: 'Reconciliación requerida',
      message: `La emisión de ${subject} quedó en estado ${status} y requiere reconciliación antes de reintentar.`,
    }
  }
  return null
}

function DetailSkeletonBlock({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`preparation-skeleton block rounded-md ${className}`} />
}

function HeaderStat({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">{label}</p>
      <p className={`truncate text-[11px] font-bold ${accent ? 'text-[#72383D]' : 'text-theme-text'}`} title={value}>{value}</p>
    </div>
  )
}

function SideStat({ label, value, accent = false }: { label: string; value: string | number; accent?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">{label}</p>
      <p className={`truncate text-[11px] font-bold tabular-nums ${accent ? 'text-[#72383D]' : 'text-theme-text'}`} title={String(value)}>{value}</p>
    </div>
  )
}

type PreparationLineOperationalState = 'PENDIENTE' | 'OK' | 'PARCIAL' | 'EXCLUIDA'

function getLineOperationalState(line: PreparationCardDetailV2['lines'][number]): PreparationLineOperationalState {
  if (line.excluded_from_dispatch) return 'EXCLUIDA'
  if (line.line_status === 'PENDING' || line.prepared_quantity == null) return 'PENDIENTE'
  if (line.prepared_quantity <= 0) return 'EXCLUIDA'
  if (line.prepared_quantity >= line.requested_quantity && line.line_status === 'CONFIRMED') return 'OK'
  if (line.prepared_quantity >= line.requested_quantity && line.line_status !== 'INCIDENT') return 'OK'
  return 'PARCIAL'
}

function lineStatusClasses(state: PreparationLineOperationalState): string {
  if (state === 'PENDIENTE') return 'border-[#D1C7BD] bg-[#F8F5F1] text-[#6B625C]'
  if (state === 'PARCIAL') return 'border-amber-300/70 bg-amber-50 text-amber-800'
  if (state === 'EXCLUIDA') return 'border-[#D1C7BD] bg-[#F4F0EC] text-[#6B625C]'
  return 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
}

type PreparationAuditLineItem = NonNullable<PreparationAuditDetailV2['lines'][number]>
type PreparationAuditIncidentItem = PreparationAuditDetailV2['incidents'][number]

const AUDIT_INCIDENT_LABELS: Record<PreparationAuditIncidentTypeV2, string> = {
  QUANTITY_LOWER_THAN_PREPARED: 'Cantidad menor a la preparada',
  QUANTITY_GREATER_THAN_PREPARED: 'Cantidad mayor a la preparada',
  WRONG_PRODUCT: 'Producto incorrecto',
  DAMAGED_PRODUCT: 'Producto dañado',
  PRODUCT_NOT_FOUND: 'Producto no encontrado',
  OTHER: 'Otro',
}

const AUDIT_MANUAL_INCIDENT_OPTIONS: Array<{ value: PreparationAuditIncidentTypeV2; label: string }> = [
  { value: 'WRONG_PRODUCT', label: 'Producto incorrecto' },
  { value: 'DAMAGED_PRODUCT', label: 'Producto dañado' },
  { value: 'PRODUCT_NOT_FOUND', label: 'Producto no encontrado' },
  { value: 'OTHER', label: 'Otro' },
]

function getAuditLineResultLabel(
  line: PreparationAuditLineItem,
  openIncident: PreparationAuditIncidentItem | null,
): string {
  if (line.line_status === 'PENDING') return 'PENDIENTE'
  if (line.line_status === 'CONFIRMED') return 'OK'
  if (openIncident) return AUDIT_INCIDENT_LABELS[openIncident.incident_type] ?? 'INCIDENCIA'
  return 'INCIDENCIA'
}

function getAuditLineResultClasses(line: PreparationAuditLineItem): string {
  if (line.line_status === 'PENDING') return 'border-[#D1C7BD] bg-[#F8F5F1] text-[#6B625C]'
  if (line.line_status === 'CONFIRMED') return 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
  return 'border-red-300/70 bg-red-50 text-red-800'
}

function openBlankPdfWindow(): Window | null {
  try {
    return window.open('', '_blank')
  } catch {
    return null
  }
}

function closePdfWindow(target: Window | null) {
  try {
    if (target && !target.closed) target.close()
  } catch {
    // El navegador puede bloquear el cierre; no es un error operacional.
  }
}

const NEXT_ACTION_LABEL: Record<string, string> = {
  IN_PREPARATION: 'Iniciar preparación',
  IN_AUDIT: 'Enviar a auditoría',
  READY_TO_INVOICE: 'Avanzar a Pendientes de facturación',
}

const PREVIOUS_ACTION_LABEL: Record<string, string> = {
  PENDING_ROUTE_PREP: 'Volver a Pendiente',
  IN_PREPARATION: 'Retroceder a En preparación',
  IN_AUDIT: 'Retroceder a En auditoría',
  READY_TO_INVOICE: 'Retroceder a Pendientes de facturación',
}

export function SalesOrderDetailV2({
  card,
  detail,
  loadingDetail,
  detailError,
  onClose,
  onMoveCard,
  isMoving = false,
  onReviewBsaleChange,
  onRefreshDetail,
  onAuditFinalized,
  feedback = null,
  canInvoice = false,
  onInvoice,
  onViewInvoice,
  onPrepareRouteGuide,
  isPreparingRouteGuide = false,
  canVerifyClientCommercial = false,
  onClientCommercialStatusChange,
  canVerifyCommercialVerification = false,
  isVerifyingCommercialVerification = false,
  onVerifyCommercialVerification,
  onCreditNote,
  isOpeningCreditNote = false,
  isSuperUsuario = false,
}: {
  card: SalesOrderPreparationCardV2
  detail: PreparationCardDetailV2 | null
  isSuperUsuario?: boolean
  loadingDetail: boolean
  detailError: string | null
  onClose: () => void
  onMoveCard?: (card: SalesOrderPreparationCardV2, targetStatus: string) => void | Promise<void>
  isMoving?: boolean
  onReviewBsaleChange?: (card: SalesOrderPreparationCardV2) => void
  onRefreshDetail?: (cardId: string) => Promise<void> | void
  onAuditFinalized?: (card: SalesOrderPreparationCardV2, commercialVerificationPending?: boolean) => Promise<void> | void
  feedback?: { tone: 'success' | 'warning' | 'error'; message: string } | null
  canInvoice?: boolean
  onInvoice?: (card: SalesOrderPreparationCardV2) => void
  onViewInvoice?: (card: SalesOrderPreparationCardV2) => void
  onPrepareRouteGuide?: (card: SalesOrderPreparationCardV2) => void | Promise<void>
  isPreparingRouteGuide?: boolean
  canVerifyClientCommercial?: boolean
  onClientCommercialStatusChange?: (cardId: string, result: {
    status: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
    commerciallyBlocked: boolean | null
    verifiedAt: string
  }) => void
  canVerifyCommercialVerification?: boolean
  isVerifyingCommercialVerification?: boolean
  onVerifyCommercialVerification?: (card: SalesOrderPreparationCardV2) => void
  onCreditNote?: (card: SalesOrderPreparationCardV2) => void | Promise<void>
  isOpeningCreditNote?: boolean
}) {
  const [isVerifyingClientCommercial, setIsVerifyingClientCommercial] = useState(false)
  const [isPrinting, setIsPrinting] = useState(false)
  const [printError, setPrintError] = useState<string | null>(null)
  const [lineDrafts, setLineDrafts] = useState<Record<string, string>>({})
  const [lineErrors, setLineErrors] = useState<Record<string, string>>({})
  const [lineError, setLineError] = useState<string | null>(null)
  const [savingLineIds, setSavingLineIds] = useState<Record<string, boolean>>({})
  const [isRegisteringAll, setIsRegisteringAll] = useState(false)
  const inFlightLineIdsRef = useRef<Set<string>>(new Set())
  const [auditDrafts, setAuditDrafts] = useState<Record<string, string>>({})
  const [auditErrors, setAuditErrors] = useState<Record<string, string>>({})
  const [auditError, setAuditError] = useState<string | null>(null)
  const [auditSavingLineId, setAuditSavingLineId] = useState<string | null>(null)
  const [auditBulkProgress, setAuditBulkProgress] = useState<{ done: number; total: number } | null>(null)
  const [takingAudit, setTakingAudit] = useState(false)
  const [packageDraft, setPackageDraft] = useState<string | null>(null)
  const [savingPackage, setSavingPackage] = useState(false)
  const [packageError, setPackageError] = useState<string | null>(null)
  const [finalizingAudit, setFinalizingAudit] = useState(false)
  const [finalizeAuditError, setFinalizeAuditError] = useState<string | null>(null)
  const [auditIncidentDialog, setAuditIncidentDialog] = useState<{
    line: PreparationAuditLineItem
    auditQuantity: number
    mode: 'AUTO' | 'MANUAL'
    incidentType: PreparationAuditIncidentTypeV2 | ''
    automaticType: PreparationAuditIncidentTypeV2 | null
  } | null>(null)
  const [auditIncidentObservation, setAuditIncidentObservation] = useState('')
  const [auditIncidentError, setAuditIncidentError] = useState<string | null>(null)
  const [auditResolveDialog, setAuditResolveDialog] = useState<{
    line: PreparationAuditLineItem
    incident: PreparationAuditIncidentItem
  } | null>(null)
  const [auditResolutionNote, setAuditResolutionNote] = useState('')
  const [auditResolveError, setAuditResolveError] = useState<string | null>(null)
  const [resolvingAuditIncident, setResolvingAuditIncident] = useState(false)
  const auditInFlightRef = useRef<Set<string>>(new Set())
  const auditBulkRef = useRef(false)

  const lines = useMemo(() => detail?.lines ?? [], [detail])
  const client = detail?.client ?? null
  const movements = detail?.movements ?? []
  const auditDetail = detail?.audit ?? null
  const audit = auditDetail?.audit ?? null
  const auditLines = useMemo(() => auditDetail?.lines ?? [], [auditDetail])
  const auditIncidents = useMemo(() => auditDetail?.incidents ?? [], [auditDetail])
  const isPreparation = card.status === 'IN_PREPARATION'
  const isAudit = card.status === 'IN_AUDIT'
  const isReadyToInvoice = card.status === 'AUDITED'
  const isInvoiced = card.status === 'INVOICED_READY_FOR_ROUTE'
  const viewerUserId = detail?.viewer_user_id ?? null
  const isPreparationReadOnly = Boolean(
    isPreparation
    && detail
    && !isSuperUsuario
    && (!card.locked_by_user_id || !viewerUserId || card.locked_by_user_id !== viewerUserId),
  )
  const auditViewerId = auditDetail?.viewer_user_id ?? null
  const canWriteAudit = Boolean(
    isAudit
    && audit?.status === 'OPEN'
    && audit.locked_by_user_id
    && auditViewerId
    && audit.locked_by_user_id === auditViewerId,
  )
  const isAuditLockedByOther = Boolean(
    audit?.locked_by_user_id
    && auditViewerId
    && audit.locked_by_user_id !== auditViewerId,
  )
  const auditPackageCount = audit?.package_count ?? null
  const auditPackageCountValid = auditPackageCount != null
    && Number.isInteger(Number(auditPackageCount))
    && Number(auditPackageCount) >= 1
  const packageDraftValue = packageDraft ?? (auditPackageCount == null ? '' : String(auditPackageCount))
  const auditAuditorName = audit?.locked_by_name || audit?.auditor_name || 'Sin auditor'
  const auditPreparerName = audit?.preparer_name || card.locked_by_user_name || card.assigned_user_name || '—'
  const hasBsaleChange = detail ? detail.has_bsale_change : card.has_bsale_change === true
  const isClientBlocked = card.client_commercially_blocked === true || card.client_commercial_status === 'BLOCKED'
  const isClientUnknown = !isClientBlocked
    && (!card.client_commercial_status || card.client_commercial_status === 'UNKNOWN')
  const openCommercialIncidentCount = Math.max(0, Number(card.open_commercial_incident_count ?? 0) || 0)
  const attemptAlerts = [
    getAttemptAlertMeta(card.invoice_attempt_status, 'invoice'),
    getAttemptAlertMeta(card.credit_note_attempt_status, 'credit_note'),
  ].filter((alert): alert is AttemptAlertMeta => alert !== null)
  const attemptAlertTone = attemptAlerts.some(alert => alert.tone === 'reconciliation')
    ? 'reconciliation'
    : attemptAlerts.length > 0
      ? 'submitting'
      : null
  const isPendingInvoice = card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE'
  const isSaleConditionMissing = isPendingInvoice && card.sale_condition_missing === true
  const isCommercialVerificationPending = isPendingInvoice && card.commercial_verification_pending === true
  const isClientInvoiceDataMissing = isPendingInvoice && card.client_invoice_data_missing === true
  const isCancelledByCreditNote = isInvoiced && card.invoice_cancelled_by_credit_note === true
  const clientInvoiceMissingAttributes = Array.isArray(card.client_invoice_missing_attributes)
    ? card.client_invoice_missing_attributes
    : []
  const clientInvoiceMissingLabel = clientInvoiceMissingAttributes.length > 0
    ? clientInvoiceMissingAttributes.join(', ')
    : 'datos del cliente'
  const currentFlowStatus = getPreparationV2FlowStatusForCardStatus(card.status)
  const previousMove = isInvoiced || isCancelledByCreditNote
    ? null
    : getPreparationV2AdjacentMoveTarget(card.status, -1)
  const nextMove = getPreparationV2AdjacentMoveTarget(card.status, 1)
  const canOpenCreditNote = isInvoiced
    && card.invoice_cancelled_by_credit_note !== true
    && Boolean(card.invoice_folio)
    && canInvoice
    && Boolean(onCreditNote)

  const comuna = card.normalized_city
    || client?.commune
    || card.municipality_raw
    || client?.city
    || card.city_raw
    || 'Sin comuna'
  const address = card.address_raw || client?.address || 'Sin dirección registrada'
  const city = card.city_raw || client?.city || 'Sin ciudad'
  const preparerName = card.locked_by_user_name || card.assigned_user_name || '—'
  const netLabel = card.net_amount != null ? formatPreparationClp(card.net_amount) : '—'
  const billingLabel = card.is_invoiced ? `Factura ${card.invoice_folio ?? '—'}` : 'No facturada'
  const dateStr = formatLongDate(card.nv_emission_date)
  const productCount = detail ? (isAudit && auditLines.length > 0 ? auditLines.length : lines.length) : null
  const requestedUnits = lines.reduce((sum, line) => sum + Number(line.requested_quantity ?? 0), 0)
  const preparedUnits = lines.reduce((sum, line) => sum + Number(line.prepared_quantity ?? 0), 0)
  const pendingLines = lines.filter(line => line.prepared_quantity == null || line.line_status === 'PENDING').length
  const incidentLines = lines.filter(line => {
    const state = getLineOperationalState(line)
    return state === 'PARCIAL' || state === 'EXCLUIDA'
  }).length
  const nextMoveBlockedReason = nextMove?.target === 'IN_AUDIT' && isPreparation
    ? isPreparationReadOnly
      ? 'Esta preparación está asignada a otro usuario.'
      : lines.length === 0
        ? 'La Nota de Venta no tiene líneas de preparación.'
        : pendingLines > 0
          ? `No se puede enviar a auditoría: faltan ${pendingLines} producto${pendingLines === 1 ? '' : 's'} por confirmar cantidades.`
          : null
    : nextMove?.target === 'READY_TO_INVOICE' && isAudit
      ? !audit
        ? 'Toma la auditoría e ingresa la cantidad final de bultos para continuar.'
        : !auditPackageCountValid
          ? 'Ingresa y guarda la cantidad de bultos para continuar.'
          : 'Finaliza la auditoría para avanzar a Pendientes de facturación.'
      : null
  const previousMoveBlockedReason = previousMove && isPreparation && isPreparationReadOnly
    ? 'Esta preparación está asignada a otro usuario.'
    : null

  const auditSummary = useMemo(() => {
    const totalLines = auditLines.length
    const auditedLines = auditLines.filter(line => line.audit_quantity != null).length
    const conformingLines = auditLines.filter(line => line.line_status === 'CONFIRMED').length
    const auditIncidentLines = auditLines.filter(line => line.line_status === 'INCIDENT').length
    const openIncidents = auditIncidents.filter(incident => incident.status === 'OPEN').length
    const requested = auditLines.reduce((sum, line) => sum + Number(line.requested_quantity_snapshot ?? 0), 0)
    const prepared = auditLines.reduce((sum, line) => sum + Number(line.prepared_quantity_snapshot ?? 0), 0)
    const audited = auditLines.reduce((sum, line) => sum + Number(line.audit_quantity ?? 0), 0)
    return {
      totalLines,
      auditedLines,
      conformingLines,
      incidentLines: auditIncidentLines,
      openIncidents,
      requested,
      prepared,
      audited,
    }
  }, [auditLines, auditIncidents])

  const pendingAuditLinesToRegister = useMemo(() => {
    if (!isAudit || !audit || audit.status !== 'OPEN') return []
    const openIncidentLineIds = new Set(
      auditIncidents
        .filter(incident => incident.status === 'OPEN')
        .map(incident => incident.audit_line_id),
    )
    return auditLines.filter(line => {
      if (line.line_status !== 'PENDING' || line.audit_quantity != null) return false
      if (openIncidentLineIds.has(line.id)) return false
      if (auditSavingLineId === line.id) return false
      const draft = auditDrafts[line.id]
      if (draft !== undefined && draft.trim() !== '') return false
      return true
    })
  }, [isAudit, audit, auditIncidents, auditLines, auditSavingLineId, auditDrafts])

  const pendingLinesToRegister = useMemo(() => {
    if (!isPreparation || isPreparationReadOnly) return []
    return lines.filter(line => {
      if (!line.id || line.excluded_from_dispatch) return false
      if (line.line_status !== 'PENDING' && line.prepared_quantity != null) return false
      if (savingLineIds[line.id]) return false
      const draft = lineDrafts[line.id]
      if (draft !== undefined && draft.trim() !== '') return false
      return true
    })
  }, [isPreparation, isPreparationReadOnly, lines, savingLineIds, lineDrafts])

  const setLineSaving = (lineId: string, saving: boolean) => {
    setSavingLineIds(current => {
      const next = { ...current }
      if (saving) next[lineId] = true
      else delete next[lineId]
      return next
    })
  }

  const clearLineError = (lineId: string) => {
    setLineErrors(current => {
      if (!(lineId in current)) return current
      const next = { ...current }
      delete next[lineId]
      return next
    })
  }

  const clearLineDraft = (lineId: string) => {
    setLineDrafts(current => {
      if (!(lineId in current)) return current
      const next = { ...current }
      delete next[lineId]
      return next
    })
  }

  const saveLineQuantity = async (
    line: PreparationCardDetailV2['lines'][number],
    quantity: number,
  ) => {
    const lineId = line.id
    if (!isPreparation || !lineId) return
    if (isPreparationReadOnly) {
      setLineError('Esta preparación está asignada a otro usuario.')
      return
    }
    if (inFlightLineIdsRef.current.has(lineId) || isRegisteringAll) return
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > line.requested_quantity) {
      const message = 'La cantidad debe estar entre 0 y la cantidad solicitada.'
      setLineErrors(current => ({ ...current, [lineId]: message }))
      return
    }
    if (
      !line.excluded_from_dispatch
      && line.line_status === 'CONFIRMED'
      && line.prepared_quantity === quantity
    ) {
      clearLineDraft(lineId)
      clearLineError(lineId)
      return
    }

    inFlightLineIdsRef.current.add(lineId)
    setLineSaving(lineId, true)
    setLineError(null)
    clearLineError(lineId)
    try {
      const result = await savePreparationLineQuantityV2(card.card_id, lineId, quantity)
      if (!result.ok) {
        setLineErrors(current => ({
          ...current,
          [lineId]: result.error ?? 'No se pudo guardar la cantidad.',
        }))
        return
      }
      clearLineDraft(lineId)
      clearLineError(lineId)
      await onRefreshDetail?.(card.card_id)
    } catch (error) {
      setLineErrors(current => ({
        ...current,
        [lineId]: error instanceof Error ? error.message : 'No se pudo guardar la cantidad.',
      }))
    } finally {
      inFlightLineIdsRef.current.delete(lineId)
      setLineSaving(lineId, false)
    }
  }

  const confirmLineInput = (
    line: PreparationCardDetailV2['lines'][number],
    explicitRaw?: string,
  ) => {
    const lineId = line.id
    if (!isPreparation || !lineId || line.excluded_from_dispatch) return
    if (isPreparationReadOnly) {
      setLineError('Esta preparación está asignada a otro usuario.')
      return
    }
    if (inFlightLineIdsRef.current.has(lineId) || isRegisteringAll) return
    const raw = explicitRaw !== undefined
      ? explicitRaw
      : (lineDrafts[lineId] ?? (line.prepared_quantity == null ? '' : String(line.prepared_quantity)))
    if (raw.trim() === '') return
    const quantity = Number(raw)
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > line.requested_quantity) {
      setLineErrors(current => ({
        ...current,
        [lineId]: 'La cantidad debe estar entre 0 y la cantidad solicitada.',
      }))
      return
    }
    void saveLineQuantity(line, quantity)
  }

  const handleExcludeLine = async (line: PreparationCardDetailV2['lines'][number]) => {
    const lineId = line.id
    if (!isPreparation || !lineId || line.excluded_from_dispatch) return
    if (isPreparationReadOnly) {
      setLineError('Esta preparación está asignada a otro usuario.')
      return
    }
    if (inFlightLineIdsRef.current.has(lineId) || isRegisteringAll) return
    inFlightLineIdsRef.current.add(lineId)
    setLineSaving(lineId, true)
    setLineError(null)
    clearLineError(lineId)
    try {
      const result = await excludePreparationLineV2(card.card_id, lineId)
      if (!result.ok) {
        setLineErrors(current => ({
          ...current,
          [lineId]: result.error ?? 'No se pudo excluir la línea.',
        }))
        return
      }
      clearLineDraft(lineId)
      clearLineError(lineId)
      await onRefreshDetail?.(card.card_id)
    } catch (error) {
      setLineErrors(current => ({
        ...current,
        [lineId]: error instanceof Error ? error.message : 'No se pudo excluir la línea.',
      }))
    } finally {
      inFlightLineIdsRef.current.delete(lineId)
      setLineSaving(lineId, false)
    }
  }

  const handleRegisterAll = async () => {
    if (!isPreparation || isRegisteringAll || pendingLinesToRegister.length === 0) return
    if (isPreparationReadOnly) {
      setLineError('Esta preparación está asignada a otro usuario.')
      return
    }
    setIsRegisteringAll(true)
    setLineError(null)
    try {
      const result = await registerAllPreparationLinesV2(card.card_id)
      if (!result.ok) {
        setLineError(result.error ?? 'No se pudieron registrar todas las líneas pendientes.')
        return
      }
      setLineDrafts({})
      setLineErrors({})
      await onRefreshDetail?.(card.card_id)
    } catch (error) {
      setLineError(error instanceof Error ? error.message : 'No se pudieron registrar todas las líneas pendientes.')
    } finally {
      setIsRegisteringAll(false)
    }
  }

  const clearAuditDraft = (lineId: string) => {
    setAuditDrafts(current => {
      if (!(lineId in current)) return current
      const next = { ...current }
      delete next[lineId]
      return next
    })
  }

  const clearAuditError = (lineId: string) => {
    setAuditErrors(current => {
      if (!(lineId in current)) return current
      const next = { ...current }
      delete next[lineId]
      return next
    })
  }

  const persistAuditLine = async (
    line: PreparationAuditLineItem,
    auditQuantity: number,
    incidentType: PreparationAuditIncidentTypeV2 | null,
    observation: string | null,
  ): Promise<{ ok: boolean; error: string | null }> => {
    if (!isAudit || !audit || !canWriteAudit) {
      const message = canWriteAudit
        ? 'La auditoría no está disponible para escritura.'
        : 'Esta auditoría está asignada a otro usuario o no tiene responsable. Tómala antes de registrar.'
      setAuditError(message)
      return { ok: false, error: message }
    }
    if (auditInFlightRef.current.has(line.id) || auditBulkRef.current) {
      return { ok: false, error: 'Hay otra operación de auditoría en curso.' }
    }
    auditInFlightRef.current.add(line.id)
    setAuditSavingLineId(line.id)
    setAuditError(null)
    clearAuditError(line.id)
    try {
      const result = await confirmPreparationAuditLineV2({
        cardId: card.card_id,
        auditLineId: line.id,
        auditQuantity,
        incidentType,
        observation,
      })
      if (!result.ok) {
        const message = result.error ?? 'No se pudo confirmar la línea de auditoría.'
        setAuditErrors(current => ({ ...current, [line.id]: message }))
        return { ok: false, error: message }
      }
      clearAuditDraft(line.id)
      clearAuditError(line.id)
      await onRefreshDetail?.(card.card_id)
      return { ok: true, error: null }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'No se pudo confirmar la línea de auditoría.'
      setAuditErrors(current => ({ ...current, [line.id]: message }))
      return { ok: false, error: message }
    } finally {
      auditInFlightRef.current.delete(line.id)
      setAuditSavingLineId(null)
    }
  }

  const handleTakeAudit = async () => {
    if (!isAudit || takingAudit) return
    setTakingAudit(true)
    setAuditError(null)
    setFinalizeAuditError(null)
    try {
      const result = await takePreparationAuditV2(card.card_id)
      if (!result.ok) {
        setAuditError(result.error ?? 'No se pudo tomar la auditoría.')
        return
      }
      await onRefreshDetail?.(card.card_id)
    } catch (error) {
      setAuditError(error instanceof Error ? error.message : 'No se pudo tomar la auditoría.')
    } finally {
      setTakingAudit(false)
    }
  }

  const confirmAuditLine = (line: PreparationAuditLineItem, explicitRaw?: string) => {
    if (!isAudit || !audit || audit.status !== 'OPEN') return
    if (!canWriteAudit) {
      setAuditError('Esta auditoría está asignada a otro usuario o no tiene responsable. Tómala antes de registrar.')
      return
    }
    if (
      auditInFlightRef.current.has(line.id)
      || auditBulkRef.current
      || auditIncidentDialog
    ) {
      return
    }
    const raw = explicitRaw !== undefined
      ? explicitRaw
      : (auditDrafts[line.id] ?? (line.audit_quantity == null ? '' : String(line.audit_quantity)))
    if (raw.trim() === '') return
    const quantity = Number(raw)
    if (!Number.isFinite(quantity) || quantity < 0) {
      setAuditErrors(current => ({
        ...current,
        [line.id]: 'La cantidad auditada debe ser mayor o igual a 0.',
      }))
      return
    }
    if (
      line.audit_quantity != null
      && quantity === Number(line.audit_quantity)
      && !(line.id in auditDrafts)
      && line.line_status !== 'PENDING'
    ) {
      return
    }

    const expectedQuantity = getAuditExpectedQuantity(line)
    const difference = quantity - expectedQuantity
    if (difference !== 0) {
      const automaticType: PreparationAuditIncidentTypeV2 = difference < 0
        ? 'QUANTITY_LOWER_THAN_PREPARED'
        : 'QUANTITY_GREATER_THAN_PREPARED'
      const existingIncident = auditIncidents.find(
        incident => incident.audit_line_id === line.id && incident.status === 'OPEN',
      ) ?? null
      setAuditIncidentDialog({
        line,
        auditQuantity: quantity,
        mode: 'AUTO',
        incidentType: automaticType,
        automaticType,
      })
      setAuditIncidentObservation(
        existingIncident && existingIncident.incident_type === automaticType
          ? existingIncident.observation ?? ''
          : '',
      )
      setAuditIncidentError(null)
      return
    }
    void persistAuditLine(line, quantity, null, null)
  }

  const handleReportAuditIncident = (line: PreparationAuditLineItem) => {
    if (!isAudit || !audit || !canWriteAudit) {
      setAuditError('Esta auditoría está asignada a otro usuario o no tiene responsable. Tómala antes de registrar.')
      return
    }
    const raw = auditDrafts[line.id] ?? (line.audit_quantity == null ? '' : String(line.audit_quantity))
    if (raw.trim() === '') {
      setAuditError('Primero registra la cantidad auditada.')
      return
    }
    const quantity = Number(raw)
    if (!Number.isFinite(quantity) || quantity < 0) {
      setAuditError('La cantidad auditada debe ser mayor o igual a 0.')
      return
    }
    const existingIncident = auditIncidents.find(
      incident => incident.audit_line_id === line.id && incident.status === 'OPEN',
    ) ?? null
    const existingManualType = existingIncident
      && (existingIncident.incident_type === 'WRONG_PRODUCT'
        || existingIncident.incident_type === 'DAMAGED_PRODUCT'
        || existingIncident.incident_type === 'PRODUCT_NOT_FOUND'
        || existingIncident.incident_type === 'OTHER')
      ? existingIncident.incident_type
      : ''
    setAuditIncidentDialog({
      line,
      auditQuantity: quantity,
      mode: 'MANUAL',
      incidentType: existingManualType,
      automaticType: null,
    })
    setAuditIncidentObservation(existingIncident?.observation ?? '')
    setAuditIncidentError(null)
  }

  const handleAuditIncidentConfirm = async () => {
    const dialog = auditIncidentDialog
    if (!dialog || auditSavingLineId) return
    if (!dialog.incidentType) {
      setAuditIncidentError('Selecciona un tipo de incidencia.')
      return
    }
    if (dialog.incidentType === 'PRODUCT_NOT_FOUND' && dialog.auditQuantity > 0) {
      setAuditIncidentError('Producto no encontrado sólo es válido cuando la cantidad auditada es 0.')
      return
    }
    if (dialog.incidentType === 'OTHER' && !auditIncidentObservation.trim()) {
      setAuditIncidentError('La observación es obligatoria para la incidencia Otro.')
      return
    }
    setAuditIncidentError(null)
    const result = await persistAuditLine(
      dialog.line,
      dialog.auditQuantity,
      dialog.incidentType,
      auditIncidentObservation.trim() || null,
    )
    if (!result.ok) {
      setAuditIncidentError(result.error ?? 'No se pudo confirmar la incidencia.')
      return
    }
    setAuditIncidentDialog(null)
    setAuditIncidentObservation('')
    setAuditIncidentError(null)
  }

  const handleRegisterAllAuditLines = async () => {
    if (!isAudit || !audit || !canWriteAudit) return
    if (auditBulkRef.current || auditSavingLineId || auditIncidentDialog) return
    const pending = pendingAuditLinesToRegister
    if (pending.length === 0) return
    auditBulkRef.current = true
    const ids = pending.map(line => line.id)
    setAuditBulkProgress({ done: 0, total: ids.length })
    setAuditError(null)
    try {
      const result = await registerAllPreparationAuditLinesV2(card.card_id, ids)
      if (!result.ok) {
        setAuditError(result.error ?? 'No se pudieron registrar las líneas pendientes de auditoría.')
        if (result.updatedCount > 0) await onRefreshDetail?.(card.card_id)
        return
      }
      setAuditDrafts(current => {
        const next = { ...current }
        for (const id of ids) delete next[id]
        return next
      })
      setAuditErrors(current => {
        const next = { ...current }
        for (const id of ids) delete next[id]
        return next
      })
      await onRefreshDetail?.(card.card_id)
    } catch (error) {
      setAuditError(error instanceof Error ? error.message : 'No se pudieron registrar las líneas pendientes de auditoría.')
    } finally {
      auditBulkRef.current = false
      setAuditBulkProgress(null)
    }
  }

  const openAuditResolveDialog = (
    line: PreparationAuditLineItem,
    incident: PreparationAuditIncidentItem,
  ) => {
    if (!canWriteAudit || resolvingAuditIncident) return
    setAuditResolveDialog({ line, incident })
    setAuditResolutionNote('')
    setAuditResolveError(null)
  }

  const handleConfirmResolveAuditIncident = async () => {
    if (!audit || !auditResolveDialog || !canWriteAudit || resolvingAuditIncident) return
    const note = auditResolutionNote.trim()
    if (!note) {
      setAuditResolveError('La observación de resolución es obligatoria.')
      return
    }
    setResolvingAuditIncident(true)
    setAuditResolveError(null)
    try {
      const result = await resolvePreparationAuditIncidentV2({
        cardId: card.card_id,
        auditId: audit.id,
        incidentId: auditResolveDialog.incident.id,
        resolutionNote: note,
      })
      if (!result.ok) {
        setAuditResolveError(result.error ?? 'No se pudo resolver la incidencia.')
        return
      }
      setAuditResolveDialog(null)
      setAuditResolutionNote('')
      setAuditResolveError(null)
      await onRefreshDetail?.(card.card_id)
    } catch (error) {
      setAuditResolveError(error instanceof Error ? error.message : 'No se pudo resolver la incidencia.')
    } finally {
      setResolvingAuditIncident(false)
    }
  }

  const handleSaveAuditPackage = async () => {
    if (!isAudit || !audit || !canWriteAudit) {
      setPackageError('No tienes permiso de escritura sobre esta auditoría.')
      return
    }
    if (savingPackage) return
    const raw = packageDraftValue.trim()
    if (raw === '') {
      setPackageError('Ingresa la cantidad final de bultos.')
      return
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 0) {
      setPackageError('La cantidad de bultos no puede ser negativa.')
      return
    }
    setSavingPackage(true)
    setPackageError(null)
    try {
      const result = await setPreparationAuditPackageCountV2({
        cardId: card.card_id,
        auditId: audit.id,
        packageCount: value,
      })
      if (!result.ok) {
        setPackageError(result.error ?? 'No se pudo guardar la cantidad de bultos.')
        return
      }
      setPackageDraft(String(value))
      await onRefreshDetail?.(card.card_id)
      setPackageDraft(null)
    } catch (error) {
      setPackageError(error instanceof Error ? error.message : 'No se pudo guardar la cantidad de bultos.')
    } finally {
      setSavingPackage(false)
    }
  }

  const handleFinalizeAudit = async () => {
    if (!isAudit || !audit || !canWriteAudit) {
      setFinalizeAuditError('Toma la auditoría antes de cerrarla.')
      return
    }
    if (finalizingAudit) return
    setFinalizingAudit(true)
    setFinalizeAuditError(null)
    try {
      const result = await finalizePreparationAuditV2(card.card_id, audit.id)
      if (!result.ok) {
        setFinalizeAuditError(result.error ?? 'No se pudo finalizar la auditoría.')
        return
      }
      setAuditDrafts({})
      setAuditErrors({})
      setAuditError(null)
      if (onAuditFinalized) {
        await onAuditFinalized(card, result.commercialVerificationPending === true)
      } else {
        await onRefreshDetail?.(card.card_id)
      }
    } catch (error) {
      setFinalizeAuditError(error instanceof Error ? error.message : 'No se pudo finalizar la auditoría.')
    } finally {
      setFinalizingAudit(false)
    }
  }

  const handleVerifyClientCommercial = async () => {
    if (isVerifyingClientCommercial) return
    setIsVerifyingClientCommercial(true)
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
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Error al verificar en Bsale')
    } finally {
      setIsVerifyingClientCommercial(false)
    }
  }

  const handlePrint = () => {
    if (isPrinting || loadingDetail || !detail) return
    const printWindow = openBlankPdfWindow()
    setIsPrinting(true)
    setPrintError(null)
    try {
      const pdfCard: SalesOrderPreparationCardInfo = {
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
      const items: SalesOrderPreparationItem[] = lines.map(line => ({
        detail_id: line.detail_id,
        company_id: card.company_id,
        nv_bsale_id: card.nv_bsale_id,
        nv_folio: Number(card.nv_folio) || 0,
        variant_id: line.variant_id,
        sku: line.sku,
        product_name: line.product_name,
        quantity: line.requested_quantity,
        unit_value: line.unit_net_value,
        total_amount: line.line_net_amount,
        unit_net_value: line.unit_net_value,
        line_net_amount: line.line_net_amount,
        line_tax_amount: line.line_tax_amount,
        line_gross_amount: line.line_gross_amount,
      }))
      const preparationLines: SalesOrderPreparationLine[] = lines.map(line => ({
        id: line.id ?? `${line.detail_id}`,
        company_id: card.company_id,
        card_id: card.card_id,
        bsale_nv_id: card.nv_bsale_id,
        bsale_detail_id: line.detail_id,
        bsale_variant_id: line.variant_id,
        sku: line.sku,
        product_name: line.product_name,
        requested_quantity: line.requested_quantity,
        prepared_quantity: line.prepared_quantity,
        line_status: line.line_status === 'CONFIRMED' || line.line_status === 'INCIDENT' ? line.line_status : 'PENDING',
        excluded_from_dispatch: line.excluded_from_dispatch,
        confirmed_by: null,
        confirmed_at: null,
        source_snapshot: null,
        created_at: card.created_at ?? '',
        updated_at: card.updated_at ?? '',
      }))
      const blob = generatePreparationOrdersPdf([{
        card: pdfCard,
        items,
        preparationLines,
        clientData: {
          rut: client?.rut ?? null,
          phone: client?.phone ?? null,
          email: client?.email ?? null,
        },
      }])
      openPreparationOrdersPdf(blob, printWindow, `preparacion-nv-${card.nv_folio}.pdf`)
    } catch (error) {
      closePdfWindow(printWindow)
      setPrintError(error instanceof Error ? error.message : 'No se pudo generar el PDF de preparación.')
    } finally {
      setIsPrinting(false)
    }
  }

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-[#322D29]/35 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      />

      <div className="fixed inset-y-0 right-0 z-50 flex w-screen max-w-[1550px] flex-col border-l border-[#D1C7BD] bg-[#EFE9E1] shadow-2xl xl:w-[92vw] 2xl:w-[82vw]">
        {/* Header compacto */}
        <header className="flex-none border-b border-[#D1C7BD] bg-white">
          <div className="flex items-start justify-between gap-3 px-3.5 py-2 sm:px-4 xl:px-5 xl:py-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="flex items-center gap-2 text-base font-bold tracking-tight text-theme-text sm:text-lg">
                  <FileText className="h-5 w-5 text-[#72383D]" />
                  NV #{card.nv_folio}
                </h2>
                <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${statusBadgeClasses(card.status)}`}>
                  {statusLabel(card.status)}
                </span>
                {hasBsaleChange && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-red-700">
                    <Flag className="h-3 w-3 fill-red-600 text-red-600" /> Cambios Bsale
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-theme-text-muted">
                <span className="max-w-[420px] truncate font-semibold text-theme-text" title={card.client_name ?? undefined}>{card.client_name || 'Cliente no disponible'}</span>
                <span className="inline-flex items-center gap-1"><MapPin className="h-3 w-3" /> {comuna}</span>
                <span>{dateStr}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-full p-1.5 text-theme-text-muted transition-colors hover:bg-theme-border/50 hover:text-theme-text xl:p-2"
              aria-label="Cerrar detalle"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          <div className={`grid grid-cols-2 gap-x-3 gap-y-1 border-t border-[#E8DFD5] bg-[#FCFBF9] px-3.5 py-1.5 sm:grid-cols-3 sm:px-4 xl:gap-x-4 xl:px-5 xl:py-2 ${isAudit ? 'md:grid-cols-6' : 'md:grid-cols-5'}`}>
            {isAudit ? (
              <>
                <HeaderStat label="Preparó" value={auditPreparerName} />
                <HeaderStat label="Audita" value={auditAuditorName} />
                <HeaderStat label="Ciclo" value={audit ? String(audit.cycle_no) : '—'} />
                <HeaderStat label="Bultos" value={auditPackageCount == null ? '—' : String(auditPackageCount)} />
                <HeaderStat label="Auditado" value={formatQuantity(auditSummary.audited)} accent />
                <HeaderStat label="Neto" value={netLabel} accent />
              </>
            ) : (
              <>
                <HeaderStat label="Preparó" value={preparerName} />
                <HeaderStat label="Vendedor" value={card.seller_name || '—'} />
                <HeaderStat label="Estado" value={statusLabel(card.status)} />
                <HeaderStat label="Unidades" value={`${card.total_quantity} un.`} accent />
                <HeaderStat label="Neto" value={netLabel} accent />
              </>
            )}
          </div>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden p-2.5 sm:p-3 md:overflow-hidden xl:p-4">
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_272px] lg:grid-cols-[minmax(0,1fr)_292px] xl:gap-4 xl:grid-cols-[minmax(0,1fr)_340px] 2xl:grid-cols-[minmax(0,1fr)_360px]">
            <section className="min-w-0 space-y-2.5 md:min-h-0 md:overflow-y-auto md:pr-1 xl:space-y-3">
              {isClientBlocked && (
                <div
                  role="alert"
                  data-testid={`detail-client-blocked-${card.card_id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs text-red-900"
                >
                  <div className="flex items-start gap-2">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
                    <div>
                      <p className="font-bold">Cliente bloqueado en Bsale</p>
                      <p className="mt-0.5 text-[11px] leading-snug text-red-900/85">
                        El cliente de la NV #{card.nv_folio} figura como bloqueado comercialmente en Bsale. Revisa o verifica su estado antes de facturar.
                      </p>
                    </div>
                  </div>
                  {canVerifyClientCommercial && (
                    <button
                      type="button"
                      disabled={isVerifyingClientCommercial}
                      onClick={() => void handleVerifyClientCommercial()}
                      title="Consultar bloqueo de cliente en Bsale"
                      className="inline-flex items-center gap-1 rounded border border-red-300 bg-white px-2 py-1 text-[10px] font-bold text-red-800 transition-colors hover:bg-red-100 disabled:opacity-60"
                    >
                      <RefreshCw className={`h-3 w-3 ${isVerifyingClientCommercial ? 'animate-spin' : ''}`} aria-hidden="true" />
                      {isVerifyingClientCommercial ? 'Verificando…' : 'Verificar en Bsale'}
                    </button>
                  )}
                </div>
              )}

              {isClientUnknown && (
                <div
                  role="status"
                  data-testid={`detail-client-unknown-${card.card_id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/80 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                    <div>
                      <p className="font-bold">Estado comercial del cliente no verificado</p>
                      <p className="mt-0.5 text-[11px] leading-snug text-amber-900/90">
                        El cliente de la NV #{card.nv_folio} aún no tiene verificada su condición de bloqueo en Bsale.
                      </p>
                    </div>
                  </div>
                  {canVerifyClientCommercial && (
                    <button
                      type="button"
                      disabled={isVerifyingClientCommercial}
                      onClick={() => void handleVerifyClientCommercial()}
                      title="Consultar estado del cliente en Bsale"
                      className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-1 text-[10px] font-bold text-amber-900 transition-colors hover:bg-amber-100 disabled:opacity-60"
                    >
                      <RefreshCw className={`h-3 w-3 ${isVerifyingClientCommercial ? 'animate-spin' : ''}`} aria-hidden="true" />
                      {isVerifyingClientCommercial ? 'Verificando…' : 'Verificar en Bsale'}
                    </button>
                  )}
                </div>
              )}

              {openCommercialIncidentCount > 0 && (
                <div
                  role="alert"
                  data-testid={`detail-open-commercial-incidents-${card.card_id}`}
                  className="rounded-lg border border-red-300/80 bg-red-50 px-3.5 py-2.5 text-xs text-red-950"
                >
                  <p className="flex items-center gap-1.5 font-bold">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
                    {openCommercialIncidentCount} incidencia{openCommercialIncidentCount === 1 ? '' : 's'} comercial{openCommercialIncidentCount === 1 ? '' : 'es'} abierta{openCommercialIncidentCount === 1 ? '' : 's'}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-red-900/90">
                    La NV mantiene tareas comerciales pendientes de regularización. Revísalas antes de facturar.
                  </p>
                </div>
              )}

              {attemptAlerts.length > 0 && (
                <div
                  role="alert"
                  data-testid={`detail-attempt-alert-${card.card_id}`}
                  className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                    attemptAlertTone === 'reconciliation'
                      ? 'border-rose-300/80 bg-rose-50 text-rose-950'
                      : 'border-amber-300/80 bg-amber-50 text-amber-950'
                  }`}
                >
                  <p className="flex items-center gap-1.5 font-bold">
                    <AlertTriangle
                      className={`h-4 w-4 shrink-0 ${attemptAlertTone === 'reconciliation' ? 'text-rose-700' : 'text-amber-700'}`}
                      aria-hidden="true"
                    />
                    {attemptAlertTone === 'reconciliation' ? 'Reconciliación requerida' : 'Emisión en curso'}
                  </p>
                  {attemptAlerts.map((alert, index) => (
                    <p
                      key={`${alert.tone}-${index}`}
                      className={`mt-0.5 text-[11px] leading-snug ${
                        attemptAlertTone === 'reconciliation' ? 'text-rose-900/90' : 'text-amber-900/90'
                      }`}
                    >
                      {alert.message}
                    </p>
                  ))}
                </div>
              )}

              {isSaleConditionMissing && (
                <div
                  role="alert"
                  data-testid={`detail-sale-condition-missing-${card.card_id}`}
                  className="rounded-lg border border-amber-300/80 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
                >
                  <p className="flex items-center gap-1.5 font-bold">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                    Falta asignar condición de venta en Bsale
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-amber-900/90">
                    La NV #{card.nv_folio} o su cliente no tienen una condición de venta resoluble. Asigna la condición en Bsale; es obligatorio hacerlo antes de facturar.
                  </p>
                </div>
              )}

              {isClientInvoiceDataMissing && (
                <div
                  role="alert"
                  data-testid={`detail-client-invoice-data-missing-${card.card_id}`}
                  className="rounded-lg border border-amber-300/80 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
                >
                  <p className="flex items-center gap-1.5 font-bold">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                    Ficha del cliente incompleta en Bsale
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-amber-900/90">
                    Falta completar en Bsale: {clientInvoiceMissingLabel}. Corrige la ficha del cliente, pulsa Actualizar en el tablero y vuelve a intentar facturar.
                  </p>
                </div>
              )}

              {isCancelledByCreditNote && (
                <div
                  role="status"
                  data-testid={`detail-invoice-cancelled-by-credit-note-${card.card_id}`}
                  className="rounded-lg border border-rose-300/80 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-950"
                >
                  <p className="flex items-center gap-1.5 font-bold">
                    <ShieldAlert className="h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
                    Anulada con NC
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-rose-900/90">
                    La Factura N° {card.invoice_folio ?? '—'} fue anulada con Nota de Crédito. No corresponde emitir otra anulación para esta factura.
                  </p>
                </div>
              )}

              {isCommercialVerificationPending && (
                <div
                  role="alert"
                  data-testid={`detail-commercial-verification-pending-${card.card_id}`}
                  className="rounded-lg border border-purple-300/80 bg-purple-50 px-3.5 py-2.5 text-xs text-purple-950"
                >
                  <p className="flex items-center gap-1.5 font-bold">
                    <ShieldAlert className="h-4 w-4 shrink-0 text-purple-700" aria-hidden="true" />
                    Verificación comercial pendiente
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-purple-900/90">
                    La NV #{card.nv_folio} no tiene verificación comercial vigente contra su auditoría cerrada. Pulsa Verificar ahora para reintentarla antes de facturar.
                  </p>
                  {canVerifyCommercialVerification && onVerifyCommercialVerification && (
                    <button
                      type="button"
                      disabled={isVerifyingCommercialVerification}
                      onClick={() => onVerifyCommercialVerification(card)}
                      title="Reintentar verificación comercial de la NV contra Bsale"
                      className="mt-2 inline-flex items-center gap-1 rounded border border-purple-300 bg-white px-2 py-1 text-[10px] font-bold text-purple-900 transition-colors hover:bg-purple-100 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <RefreshCw className={`h-3 w-3 ${isVerifyingCommercialVerification ? 'animate-spin' : ''}`} aria-hidden="true" />
                      {isVerifyingCommercialVerification ? 'Verificando…' : 'Verificar ahora'}
                    </button>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-theme-text">
                    <Package className="h-4 w-4 text-[#72383D]" /> Productos
                    <span className="font-extrabold text-[#72383D]">({productCount ?? '…'})</span>
                  </h3>
                  {isPreparation && (
                    <button
                      type="button"
                      onClick={() => void handleRegisterAll()}
                      disabled={isPreparationReadOnly || isRegisteringAll || pendingLinesToRegister.length === 0 || Object.keys(savingLineIds).length > 0}
                      title={pendingLinesToRegister.length === 0
                        ? 'No hay productos pendientes por registrar'
                        : `Completar y confirmar ${pendingLinesToRegister.length} producto${pendingLinesToRegister.length === 1 ? '' : 's'} pendiente${pendingLinesToRegister.length === 1 ? '' : 's'}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#72383D]/30 bg-[#72383D]/10 px-2.5 py-1 text-xs font-bold text-[#72383D] transition-colors hover:bg-[#72383D] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {isRegisteringAll ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Registrando…</span>
                        </>
                      ) : (
                        <>
                          <CheckCheck className="h-3.5 w-3.5" />
                          <span>Registrar todo ({pendingLinesToRegister.length})</span>
                        </>
                      )}
                    </button>
                  )}
                  {isAudit && (
                    <button
                      type="button"
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => void handleRegisterAllAuditLines()}
                      disabled={!canWriteAudit || Boolean(auditBulkProgress) || Boolean(auditSavingLineId) || Boolean(auditIncidentDialog) || pendingAuditLinesToRegister.length === 0}
                      title={pendingAuditLinesToRegister.length === 0
                        ? 'No hay líneas pendientes por auditar'
                        : `Registrar ${pendingAuditLinesToRegister.length} línea${pendingAuditLinesToRegister.length === 1 ? '' : 's'} pendiente${pendingAuditLinesToRegister.length === 1 ? '' : 's'}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#72383D]/30 bg-[#72383D]/10 px-2.5 py-1 text-xs font-bold text-[#72383D] transition-colors hover:bg-[#72383D] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {auditBulkProgress ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Registrando {auditBulkProgress.done}/{auditBulkProgress.total}</span>
                        </>
                      ) : (
                        <>
                          <CheckCheck className="h-3.5 w-3.5" />
                          <span>Registrar todo ({pendingAuditLinesToRegister.length})</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                <span className="text-[11px] font-semibold text-theme-text-muted">Neto: <strong className="text-theme-text">{netLabel}</strong></span>
              </div>

              {isPreparation && detail && !loadingDetail && isPreparationReadOnly && (
                <div role="status" className="rounded-lg border border-amber-300/70 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  <p className="font-bold">
                    {card.locked_by_user_id
                      ? `En preparación por ${card.locked_by_user_name || 'otro usuario'}.`
                      : 'Esta preparación aún no tiene responsable.'}
                  </p>
                  <p className="mt-0.5 text-[11px]">
                    Modo sólo lectura. Solo el usuario responsable puede confirmar cantidades y enviar la nota a auditoría.
                  </p>
                </div>
              )}

              {isAudit && detail && !loadingDetail && (
                <div className="space-y-2">
                  {auditError && (
                    <p role="alert" className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-3 py-2 text-xs text-[#8A4B4B]">{auditError}</p>
                  )}
                  {!audit && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#DDD4CA] bg-white px-3.5 py-2.5 text-xs text-theme-text">
                      <div>
                        <p className="font-bold">Esta Nota de Venta aún no tiene auditoría iniciada.</p>
                        <p className="mt-0.5 text-[11px] text-theme-text-muted">Al tomarla se crea la fotografía de Solicitado / Preparado / Auditado.</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleTakeAudit()}
                        disabled={takingAudit}
                        className="rounded-md bg-[#72383D] px-3 py-1.5 text-[11px] font-bold text-white hover:bg-[#612F34] disabled:opacity-50"
                      >
                        {takingAudit ? 'Tomando…' : 'TOMAR AUDITORÍA'}
                      </button>
                    </div>
                  )}
                  {audit && !audit.locked_by_user_id && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                      <p className="font-bold">Esta auditoría aún no tiene responsable.</p>
                      <button
                        type="button"
                        onClick={() => void handleTakeAudit()}
                        disabled={takingAudit}
                        className="rounded-md bg-[#72383D] px-3 py-1.5 text-[11px] font-bold text-white hover:bg-[#612F34] disabled:opacity-50"
                      >
                        {takingAudit ? 'Tomando…' : 'TOMAR AUDITORÍA'}
                      </button>
                    </div>
                  )}
                  {audit && audit.locked_by_user_id && isAuditLockedByOther && (
                    <div className="rounded-lg border border-amber-300/70 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                      <p className="font-bold">Esta Nota de Venta está siendo auditada por {auditAuditorName}.</p>
                      <p className="mt-0.5 text-[11px]">Modo sólo lectura. Puedes consultar, pero no registrar cantidades, incidencias ni bultos.</p>
                    </div>
                  )}
                  {audit && canWriteAudit && (
                    <div className="rounded-lg border border-emerald-300/70 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900">
                      <p className="flex items-center gap-1.5 font-bold"><ShieldCheck className="h-4 w-4" /> Tu auditoría</p>
                      <p className="mt-0.5 text-[11px]">Responsable/auditor: {auditAuditorName}. Los cambios se registran contra tu usuario.</p>
                    </div>
                  )}
                </div>
              )}

              <div className="overflow-x-auto rounded-lg border border-[#DDD4CA] bg-white shadow-xs">
                <table className={`w-full border-collapse text-left ${isPreparation || isAudit ? 'min-w-[780px] xl:min-w-[880px]' : 'min-w-[640px] xl:min-w-[760px]'}`}>
                  <thead>
                    <tr className="sticky top-0 z-10 border-b border-[#DDD4CA] bg-[#F8F5F1] text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">
                      <th className="w-[95px] px-3 py-1.5 xl:px-3 xl:py-2">SKU</th>
                      <th className="px-3 py-1.5 xl:px-3 xl:py-2">Producto / presentación</th>
                      {isPreparation ? (
                        <>
                          <th className="w-[72px] px-1.5 py-1.5 text-center xl:px-2 xl:py-2">Solicitado</th>
                          <th className="w-[104px] px-1.5 py-1.5 text-center xl:px-2 xl:py-2">A despachar</th>
                          <th className="w-[104px] px-1.5 py-1.5 text-center xl:px-2 xl:py-2">Resultado</th>
                          <th className="w-[84px] px-2 py-1.5 text-center xl:px-3 xl:py-2">Acciones</th>
                        </>
                      ) : isAudit ? (
                        <>
                          <th className="w-[72px] px-1.5 py-1.5 text-center xl:px-2 xl:py-2">Solicitado</th>
                          <th className="w-[72px] px-1.5 py-1.5 text-center xl:px-2 xl:py-2">Preparado</th>
                          <th className="w-[96px] px-1.5 py-1.5 text-center xl:px-2 xl:py-2">Auditado</th>
                          <th className="w-[150px] px-2 py-1.5 text-center xl:px-3 xl:py-2">Resultado</th>
                          <th className="w-[110px] px-2 py-1.5 text-center xl:px-3 xl:py-2">Acciones</th>
                        </>
                      ) : (
                        <>
                          <th className="w-[92px] px-2 py-1.5 text-center xl:px-3 xl:py-2">Cant.</th>
                          <th className="w-[100px] px-3 py-1.5 text-right xl:px-3 xl:py-2">C/U</th>
                          <th className="w-[110px] px-3 py-1.5 text-right xl:px-3 xl:py-2">Neto</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {loadingDetail ? (
                      <tr>
                        <td colSpan={isPreparation ? 6 : isAudit ? 7 : 5} className="px-3 py-2.5">
                          <span className="sr-only">Cargando productos y detalle…</span>
                          <div className="space-y-2" aria-hidden="true">
                            {[0, 1, 2, 3].map(row => (
                              <div
                                key={row}
                                className="flex items-center gap-3 rounded-md border border-[#E8DFD5]/80 bg-[#FCFBF9] px-2.5 py-2"
                              >
                                <DetailSkeletonBlock className="h-3 w-14 shrink-0" />
                                <DetailSkeletonBlock className="h-3 min-w-0 flex-1" />
                                <DetailSkeletonBlock className="hidden h-3 w-10 shrink-0 sm:block" />
                                <DetailSkeletonBlock className="h-3 w-16 shrink-0" />
                                <DetailSkeletonBlock className="h-3 w-14 shrink-0" />
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ) : detailError ? (
                      <tr>
                        <td colSpan={isPreparation ? 6 : isAudit ? 7 : 5} className="px-4 py-10 text-center text-xs text-[#8A4B4B]">{detailError}</td>
                      </tr>
                    ) : isPreparation ? (
                      lines.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-10 text-center text-xs text-theme-text-muted">No se encontraron productos en esta Nota de Venta.</td>
                        </tr>
                      ) : lines.map((line, index) => {
                        const lineId = line.id
                        const lineKey = `${lineId ?? 'item'}-${line.detail_id}-${index}`
                        const draftValue = lineId
                          ? (lineDrafts[lineId] ?? (line.prepared_quantity == null ? '' : String(line.prepared_quantity)))
                          : (line.prepared_quantity == null ? '' : String(line.prepared_quantity))
                        const isSavingThisLine = lineId ? Boolean(savingLineIds[lineId]) : false
                        const lineErrorText = lineId ? lineErrors[lineId] : undefined
                        const operationalState = getLineOperationalState(line)
                        const isEditable = Boolean(lineId) && !line.excluded_from_dispatch && !isPreparationReadOnly
                        return (
                          <tr
                            key={lineKey}
                            className={`border-b border-[#E8DFD5] align-middle transition-colors last:border-0 ${
                              line.excluded_from_dispatch
                                ? 'bg-[#F4F0EC] opacity-70'
                                : lineErrorText
                                  ? 'bg-red-50/50'
                                  : isSavingThisLine
                                    ? 'bg-[#F8F5F1]'
                                    : operationalState === 'OK'
                                      ? 'bg-emerald-50/20 hover:bg-[#FCFBF9]'
                                      : 'hover:bg-[#FCFBF9]'
                            }`}
                          >
                            <td className="px-3 py-1.5 xl:px-3 xl:py-2">
                              <p className="break-all font-mono text-[11px] font-semibold text-theme-text">{line.sku || '—'}</p>
                            </td>
                            <td className="px-3 py-1.5 xl:px-3 xl:py-2">
                              <p className="max-w-[520px] truncate text-xs font-semibold text-theme-text" title={line.product_name}>{line.product_name}</p>
                              {lineErrorText && (
                                <p className="mt-0.5 flex items-center gap-1 text-[10px] font-medium text-[#8A4B4B]">
                                  <AlertTriangle className="h-3 w-3 shrink-0" /> {lineErrorText}
                                </p>
                              )}
                            </td>
                            <td className="px-1.5 py-1.5 text-center text-xs font-bold tabular-nums text-theme-text xl:py-2">
                              {formatQuantity(line.requested_quantity)}
                            </td>
                            <td className="px-1.5 py-1.5 text-center xl:px-2 xl:py-2">
                              <input
                                type="number"
                                min={0}
                                max={line.requested_quantity}
                                step="any"
                                aria-label={`Cantidad a despachar de ${line.product_name}`}
                                placeholder={line.prepared_quantity == null ? '—' : undefined}
                                value={draftValue}
                                disabled={!isEditable || isSavingThisLine || isRegisteringAll}
                                onFocus={event => event.currentTarget.select()}
                                onBlur={() => {
                                  if (!lineId) return
                                  const draft = lineDrafts[lineId]
                                  if (draft === undefined) return
                                  if (draft.trim() === '') {
                                    clearLineDraft(lineId)
                                    clearLineError(lineId)
                                    return
                                  }
                                  confirmLineInput(line, draft)
                                }}
                                onChange={event => {
                                  if (!lineId) return
                                  const rawValue = event.target.value
                                  if (rawValue.trim() === '') {
                                    setLineDrafts(current => ({ ...current, [lineId]: '' }))
                                    clearLineError(lineId)
                                    return
                                  }
                                  const parsed = Number(rawValue)
                                  if (!Number.isFinite(parsed) || parsed < 0 || parsed > line.requested_quantity) {
                                    setLineErrors(current => ({
                                      ...current,
                                      [lineId]: 'La cantidad debe estar entre 0 y la cantidad solicitada.',
                                    }))
                                    return
                                  }
                                  setLineDrafts(current => ({ ...current, [lineId]: rawValue }))
                                  clearLineError(lineId)
                                }}
                                onKeyDown={event => {
                                  if (event.key !== 'Enter' || !lineId) return
                                  event.preventDefault()
                                  const draft = lineDrafts[lineId]
                                  if (draft === undefined) return
                                  if (draft.trim() === '') return
                                  confirmLineInput(line, draft)
                                }}
                                className={`w-16 rounded border px-1.5 py-1 text-center text-xs font-bold tabular-nums text-theme-text placeholder:text-theme-text-muted transition-colors focus:outline-none focus:ring-1 disabled:bg-[#F0ECE8] disabled:opacity-60 xl:w-20 ${
                                  lineErrorText
                                    ? 'border-red-400 bg-red-50/40 focus:border-red-500 focus:ring-red-500/20'
                                    : 'border-[#D1C7BD] bg-white focus:border-[#72383D] focus:ring-[#72383D]/20'
                                }`}
                              />
                            </td>
                            <td className="px-1.5 py-1.5 text-center xl:px-2 xl:py-2">
                              {isSavingThisLine ? (
                                <span className="inline-flex items-center gap-1 rounded-md border border-[#72383D]/25 bg-[#72383D]/10 px-1.5 py-0.5 text-[9px] font-bold text-[#72383D] animate-pulse">
                                  <Loader2 className="h-2.5 w-2.5 animate-spin" /> Guardando…
                                </span>
                              ) : (
                                <>
                                  <span className={`inline-flex rounded-md border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${lineStatusClasses(operationalState)}`}>
                                    {operationalState}
                                  </span>
                                  {line.excluded_from_dispatch && <p className="mt-0.5 text-[9px] text-theme-text-muted">No se despacha</p>}
                                </>
                              )}
                            </td>
                            <td className="px-2 py-1.5 text-center xl:px-3 xl:py-2">
                              <button
                                type="button"
                                disabled={!isEditable || isSavingThisLine || isRegisteringAll || line.excluded_from_dispatch}
                                onClick={() => void handleExcludeLine(line)}
                                className="rounded border border-[#8A4B4B]/30 bg-[#8A4B4B]/5 px-2 py-1 text-[10px] font-semibold text-[#8A4B4B] transition-colors hover:bg-[#8A4B4B]/10 disabled:opacity-40"
                              >
                                Excluir
                              </button>
                            </td>
                          </tr>
                        )
                      })
                    ) : isAudit ? (
                      auditLines.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="px-4 py-10 text-center text-xs text-theme-text-muted">
                            {audit ? 'La auditoría no tiene líneas registradas.' : 'Toma la auditoría para materializar el snapshot de líneas.'}
                          </td>
                        </tr>
                      ) : auditLines.map(line => {
                        const lineQuantity = auditDrafts[line.id]
                          ?? (line.audit_quantity == null ? '' : String(line.audit_quantity))
                        const openIncident = auditIncidents.find(
                          incident => incident.audit_line_id === line.id && incident.status === 'OPEN',
                        ) ?? null
                        const resolvedIncident = !openIncident
                          ? [...auditIncidents]
                              .reverse()
                              .find(incident => incident.audit_line_id === line.id && incident.status === 'RESOLVED') ?? null
                          : null
                        const lineErrorText = auditErrors[line.id]
                        const savingThisLine = auditSavingLineId === line.id
                        const controlsDisabled = !canWriteAudit
                          || Boolean(auditSavingLineId)
                          || Boolean(auditBulkProgress)
                          || Boolean(auditIncidentDialog)
                        const resultLabel = getAuditLineResultLabel(line, openIncident)
                        const resolutionNote = typeof resolvedIncident?.metadata?.resolution_note === 'string'
                          ? resolvedIncident.metadata.resolution_note.trim()
                          : ''
                        return (
                          <Fragment key={line.id}>
                            <tr
                              className={`border-b border-[#E8DFD5] align-middle transition-colors ${
                                lineErrorText
                                  ? 'bg-red-50/50'
                                  : savingThisLine
                                    ? 'bg-[#F8F5F1]'
                                    : line.line_status === 'CONFIRMED'
                                      ? 'bg-emerald-50/20 hover:bg-[#FCFBF9]'
                                      : 'hover:bg-[#FCFBF9]'
                              }`}
                            >
                              <td className="px-3 py-1.5 xl:px-3 xl:py-2">
                                <p className="break-all font-mono text-[11px] font-semibold text-theme-text">{line.sku || '—'}</p>
                              </td>
                              <td className="px-3 py-1.5 xl:px-3 xl:py-2">
                                <p className="max-w-[460px] truncate text-xs font-semibold text-theme-text" title={line.product_name}>{line.product_name}</p>
                                {line.excluded_from_dispatch_snapshot && (
                                  <p className="mt-0.5 text-[10px] text-theme-text-muted">Excluida en preparación</p>
                                )}
                                {Number(line.requested_quantity_snapshot) !== Number(line.prepared_quantity_snapshot) && (
                                  <p
                                    className="mt-0.5 inline-flex items-center rounded border border-sky-200/80 bg-sky-50 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-sky-800"
                                    title={`Línea agregada o ajustada por un cambio Bsale aceptado: solicitado ${formatQuantity(line.requested_quantity_snapshot)}, preparado ${formatQuantity(line.prepared_quantity_snapshot)}.`}
                                  >
                                    {Number(line.prepared_quantity_snapshot) === 0 ? 'Agregada Bsale' : 'Cantidad ajustada Bsale'}
                                  </p>
                                )}
                                {lineErrorText && (
                                  <p className="mt-0.5 flex items-center gap-1 text-[10px] font-medium text-[#8A4B4B]">
                                    <AlertTriangle className="h-3 w-3 shrink-0" /> {lineErrorText}
                                  </p>
                                )}
                              </td>
                              <td className="px-1.5 py-1.5 text-center text-xs font-bold tabular-nums text-theme-text xl:py-2">
                                {formatQuantity(line.requested_quantity_snapshot)}
                              </td>
                              <td className="px-1.5 py-1.5 text-center text-xs font-bold tabular-nums text-theme-text xl:py-2">
                                {formatQuantity(line.prepared_quantity_snapshot)}
                              </td>
                              <td className="px-1.5 py-1.5 text-center xl:px-2 xl:py-2">
                                <input
                                  type="number"
                                  min={0}
                                  step="any"
                                  inputMode="decimal"
                                  aria-label={`Cantidad auditada de ${line.product_name}`}
                                  placeholder="—"
                                  value={lineQuantity}
                                  disabled={controlsDisabled}
                                  onFocus={event => event.currentTarget.select()}
                                  onBlur={() => confirmAuditLine(line)}
                                  onChange={event => {
                                    const rawValue = event.target.value
                                    if (rawValue.trim() === '') {
                                      setAuditDrafts(current => ({ ...current, [line.id]: '' }))
                                      clearAuditError(line.id)
                                      return
                                    }
                                    const parsed = Number(rawValue)
                                    if (!Number.isFinite(parsed) || parsed < 0) {
                                      setAuditErrors(current => ({
                                        ...current,
                                        [line.id]: 'La cantidad auditada debe ser mayor o igual a 0.',
                                      }))
                                      return
                                    }
                                    setAuditDrafts(current => ({ ...current, [line.id]: rawValue }))
                                    clearAuditError(line.id)
                                  }}
                                  onKeyDown={event => {
                                    if (event.key !== 'Enter') return
                                    event.preventDefault()
                                    const raw = auditDrafts[line.id]
                                    if (raw !== undefined && raw.trim() !== '') confirmAuditLine(line, raw)
                                  }}
                                  className={`w-16 rounded border px-1.5 py-1 text-center text-xs font-bold tabular-nums text-theme-text placeholder:text-theme-text-muted transition-colors focus:outline-none focus:ring-1 disabled:bg-[#F0ECE8] disabled:opacity-60 xl:w-20 ${
                                    lineErrorText
                                      ? 'border-red-400 bg-red-50/40 focus:border-red-500 focus:ring-red-500/20'
                                      : 'border-[#D1C7BD] bg-white focus:border-[#72383D] focus:ring-[#72383D]/20'
                                  }`}
                                />
                              </td>
                              <td className="px-2 py-1.5 text-center xl:px-3 xl:py-2">
                                {savingThisLine ? (
                                  <span className="inline-flex items-center gap-1 rounded-md border border-[#72383D]/25 bg-[#72383D]/10 px-1.5 py-0.5 text-[9px] font-bold text-[#72383D] animate-pulse">
                                    <Loader2 className="h-2.5 w-2.5 animate-spin" /> Guardando…
                                  </span>
                                ) : (
                                  <span className={`inline-flex max-w-full rounded-md border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${getAuditLineResultClasses(line)}`}>
                                    <span className="truncate" title={resultLabel}>{resultLabel}</span>
                                  </span>
                                )}
                              </td>
                              <td className="px-2 py-1.5 text-center xl:px-3 xl:py-2">
                                <button
                                  type="button"
                                  onMouseDown={event => event.preventDefault()}
                                  onClick={() => handleReportAuditIncident(line)}
                                  disabled={controlsDisabled}
                                  className="rounded border border-[#8A4B4B]/30 bg-[#8A4B4B]/5 px-2 py-1 text-[10px] font-semibold text-[#8A4B4B] hover:bg-[#8A4B4B]/10 disabled:opacity-40"
                                >
                                  Incidencia
                                </button>
                              </td>
                            </tr>
                            {openIncident && (
                              <tr className="border-b border-[#E8DFD5] bg-[#FCFBF9]">
                                <td colSpan={7} className="px-3 py-2">
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-theme-text">
                                    <span className="inline-flex items-center gap-1 font-semibold text-[#8A4B4B]">
                                      <AlertTriangle className="h-3.5 w-3.5" /> {AUDIT_INCIDENT_LABELS[openIncident.incident_type] ?? openIncident.incident_type}
                                    </span>
                                    {openIncident.observation && (
                                      <span className="text-theme-text-muted">Obs.: {openIncident.observation}</span>
                                    )}
                                    {canWriteAudit && (
                                      <button
                                        type="button"
                                        onClick={() => openAuditResolveDialog(line, openIncident)}
                                        disabled={resolvingAuditIncident || Boolean(auditSavingLineId) || Boolean(auditBulkProgress)}
                                        className="ml-auto inline-flex items-center gap-1 rounded border border-emerald-600/35 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 transition-colors hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-40"
                                      >
                                        <CheckCircle2 className="h-3 w-3" />
                                        Resolver incidencia
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                            {resolvedIncident && (
                              <tr className="border-b border-[#E8DFD5] bg-emerald-50/40">
                                <td colSpan={7} className="px-3 py-2">
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-theme-text">
                                    <span className="inline-flex items-center gap-1 rounded border border-emerald-300/70 bg-emerald-100/70 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-emerald-900">
                                      <CheckCircle2 className="h-3 w-3" /> Resuelta (RESOLVED)
                                    </span>
                                    <span className="font-semibold text-[#6B625C]">
                                      {AUDIT_INCIDENT_LABELS[resolvedIncident.incident_type] ?? resolvedIncident.incident_type}
                                    </span>
                                    <span className="tabular-nums text-theme-text-muted">
                                      Preparado {formatQuantity(resolvedIncident.prepared_quantity_snapshot)} → Auditado {formatQuantity(resolvedIncident.audit_quantity)}
                                    </span>
                                    {resolutionNote && (
                                      <span className="text-emerald-900">Resolución: {resolutionNote}</span>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        )
                      })
                    ) : (
                      lines.map((line, index) => {
                        const lineNetAmount = line.line_net_amount
                          ?? (line.unit_net_value != null ? line.unit_net_value * line.requested_quantity : null)
                        return (
                          <tr
                            key={`${line.id ?? 'item'}-${line.detail_id}-${index}`}
                            className={`border-b border-[#E8DFD5] align-middle transition-colors last:border-0 hover:bg-[#FCFBF9] ${
                              line.excluded_from_dispatch ? 'bg-[#F4F0EC] opacity-75' : ''
                            }`}
                          >
                            <td className="px-3 py-1.5 xl:px-3 xl:py-2">
                              <p className="break-all font-mono text-[11px] font-semibold text-theme-text">{line.sku || '—'}</p>
                            </td>
                            <td className="px-3 py-1.5 xl:px-3 xl:py-2">
                              <p className="max-w-[560px] truncate text-xs font-semibold text-theme-text" title={line.product_name}>{line.product_name}</p>
                              {line.line_status && (
                                <span className={`mt-0.5 inline-flex rounded-md border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${lineStatusClasses(getLineOperationalState(line))}`}>
                                  {getLineOperationalState(line)}
                                </span>
                              )}
                            </td>
                            <td className="px-2 py-1.5 text-center align-middle xl:px-3 xl:py-2">
                              <span className="block text-xs font-bold tabular-nums text-theme-text">{formatQuantity(line.requested_quantity)}</span>
                              {line.prepared_quantity != null && (
                                <span className="mt-0.5 block text-[10px] font-medium text-theme-text-muted">Prep. {formatQuantity(line.prepared_quantity)}</span>
                              )}
                            </td>
                            <td className="px-3 py-1.5 text-right text-xs font-semibold tabular-nums text-theme-text xl:px-3 xl:py-2">
                              {formatMoney(line.unit_net_value)}
                            </td>
                            <td className="px-3 py-1.5 text-right text-xs font-bold tabular-nums text-theme-text xl:px-3 xl:py-2">
                              {formatMoney(lineNetAmount)}
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
              {lineError && isPreparation && (
                <p className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-3 py-2 text-xs text-[#8A4B4B]">{lineError}</p>
              )}

              <details className="group rounded-lg border border-[#DDD4CA] bg-white shadow-xs">
                <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2 text-[10px] font-bold uppercase tracking-wider text-[#6B625C] transition-colors hover:bg-[#F8F5F1]">
                  <span className="flex items-center gap-1.5"><Building2 className="h-3.5 w-3.5 text-[#72383D]" /> Datos de despacho y cliente</span>
                  <span className="text-[10px] font-normal text-theme-text-muted transition-transform group-open:rotate-180">▼</span>
                </summary>
                <div className="space-y-3 border-t border-[#DDD4CA]/60 bg-[#FCFBF9] p-3.5">
                  {loadingDetail ? (
                    <>
                      <span className="sr-only">Cargando datos de despacho y cliente…</span>
                      <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4" aria-hidden="true">
                        {[0, 1, 2, 3, 4, 5, 6, 7].map(index => (
                          <div key={index} className="space-y-1.5">
                            <DetailSkeletonBlock className="h-2 w-14" />
                            <DetailSkeletonBlock className="h-3 w-full max-w-[120px]" />
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
                      <div>
                        <p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><Hash className="h-3 w-3" /> RUT</p>
                        <p className="font-medium text-theme-text">{client?.rut || 'No disponible'}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><Building2 className="h-3 w-3" /> Comuna</p>
                        <p className="font-medium text-theme-text">{comuna}</p>
                      </div>
                      <div className="col-span-2">
                        <p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><MapPin className="h-3 w-3" /> Dirección</p>
                        <p className="font-medium text-theme-text">{address}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Ciudad</p>
                        <p className="font-medium text-theme-text">{city}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><Phone className="h-3 w-3" /> Teléfono</p>
                        <p className="font-medium text-theme-text">{client?.phone || 'No disponible'}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Email</p>
                        <p className="truncate font-medium text-theme-text" title={client?.email ?? undefined}>{client?.email || 'No disponible'}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><User className="h-3 w-3" /> Vendedor</p>
                        <p className="truncate font-medium text-theme-text" title={card.seller_name || ''}>{card.seller_name || 'Sin asignar'}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Fecha emisión</p>
                        <p className="font-medium text-theme-text">{dateStr}</p>
                      </div>
                      <div>
                        <p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Cantidad total</p>
                        <p className="font-medium text-theme-text">{card.total_quantity} unidades</p>
                      </div>
                    </div>
                  )}
                </div>
              </details>

              <details className="group rounded-lg border border-[#DDD4CA] bg-white shadow-xs">
                <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2 text-[10px] font-bold uppercase tracking-wider text-[#6B625C] transition-colors hover:bg-[#F8F5F1]">
                  <span>Historial de Movimientos ({detail ? movements.length : '—'})</span>
                  <span className="text-[10px] font-normal text-theme-text-muted transition-transform group-open:rotate-180">▼</span>
                </summary>
                <div className="max-h-[180px] space-y-2 overflow-y-auto border-t border-[#DDD4CA]/60 bg-[#FCFBF9] p-3 text-xs">
                  {loadingDetail ? (
                    <>
                      <span className="sr-only">Cargando historial…</span>
                      <div className="space-y-2" aria-hidden="true">
                        {[0, 1].map(row => (
                          <div key={row} className="space-y-1.5 border-b border-[#DDD4CA]/40 pb-2 last:border-0 last:pb-0">
                            <DetailSkeletonBlock className="h-2.5 w-24" />
                            <DetailSkeletonBlock className="h-2 w-16" />
                            <DetailSkeletonBlock className="h-2.5 w-3/4" />
                          </div>
                        ))}
                      </div>
                    </>
                  ) : movements.length === 0 ? (
                    <div className="text-center text-xs text-theme-text-muted">Sin movimientos registrados.</div>
                  ) : (
                    movements.map(movement => (
                      <div key={movement.id} className="border-b border-[#DDD4CA]/40 pb-2 last:border-0 last:pb-0">
                        <p className="text-xs font-semibold">{String(movement.metadata?.moved_by_name ?? 'Sistema')}</p>
                        <p className="text-[10px] text-theme-text-muted">{formatDateTime(movement.created_at)}</p>
                        <p className="mt-0.5 text-xs">
                          <span className="text-theme-text-muted/70">{movement.from_status ? statusLabel(movement.from_status) : 'Inicio'}</span>
                          <span className="mx-1">→</span>
                          <span className="font-bold text-theme-accent">{statusLabel(movement.to_status)}</span>
                        </p>
                        {movement.observation && (
                          <p className="mt-1 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] italic text-amber-700">Obs: {movement.observation}</p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </details>
            </section>

            <aside className="self-start md:min-h-0 md:self-stretch md:overflow-y-auto">
              <div className="space-y-2.5 rounded-lg border border-[#DDD4CA] bg-white p-2.5 shadow-xs xl:space-y-3 xl:p-3">
                <div className="flex items-center gap-1.5">
                  <Package className="h-4 w-4 text-[#72383D]" />
                  <h3 className="text-xs font-bold uppercase tracking-wider text-theme-text">Operación</h3>
                </div>

                <div className="grid grid-cols-3 gap-x-2 gap-y-1 xl:grid-cols-2 xl:gap-x-3 xl:gap-y-1.5">
                  <SideStat label="Estado" value={statusLabel(card.status)} />
                  <SideStat label="Preparador" value={preparerName} />
                  <SideStat label="Facturación" value={billingLabel} />
                  <SideStat label="Unidades" value={`${card.total_quantity} un.`} />
                  <SideStat label="Neto" value={netLabel} accent />
                </div>

                {loadingDetail && (
                  <div className="grid grid-cols-3 gap-x-2 gap-y-2 border-t border-[#E8DFD5] pt-2 xl:grid-cols-2 xl:gap-x-3 xl:pt-3" aria-hidden="true">
                    {[0, 1, 2, 3, 4, 5].map(index => (
                      <div key={index} className="space-y-1.5">
                        <DetailSkeletonBlock className="h-2 w-12" />
                        <DetailSkeletonBlock className="h-3 w-16" />
                      </div>
                    ))}
                  </div>
                )}

                {detail && !isAudit && (
                  <div className="grid grid-cols-3 gap-x-2 gap-y-1 border-t border-[#E8DFD5] pt-2 xl:grid-cols-2 xl:gap-x-3 xl:gap-y-1.5 xl:pt-3">
                    <SideStat label="Líneas" value={lines.length} />
                    <SideStat label="Solicitadas" value={formatQuantity(requestedUnits)} />
                    <SideStat label="Preparadas" value={formatQuantity(preparedUnits)} />
                    <SideStat label="Pendientes" value={pendingLines} />
                    {isPreparation && <SideStat label="Incidencias" value={incidentLines} />}
                  </div>
                )}

                {detail && isAudit && (
                  <div className="grid grid-cols-3 gap-x-2 gap-y-1 border-t border-[#E8DFD5] pt-2 xl:grid-cols-2 xl:gap-x-3 xl:gap-y-1.5 xl:pt-3">
                    <SideStat label="Líneas auditadas" value={audit ? `${auditSummary.auditedLines} / ${auditSummary.totalLines}` : '—'} />
                    <SideStat label="Conformes" value={auditSummary.conformingLines} />
                    <SideStat label="Incidencias" value={auditSummary.incidentLines} />
                    <SideStat label="Abiertas" value={auditSummary.openIncidents} />
                    <SideStat label="Solicitado" value={formatQuantity(auditSummary.requested)} />
                    <SideStat label="Preparado" value={formatQuantity(auditSummary.prepared)} />
                    <SideStat label="Auditado" value={formatQuantity(auditSummary.audited)} accent />
                    <SideStat label="Bultos" value={auditPackageCount == null ? '—' : auditPackageCount} />
                    <SideStat label="Auditor" value={auditAuditorName} />
                  </div>
                )}

                {hasBsaleChange && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2">
                    <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-red-950">
                      <Flag className="h-3.5 w-3.5 shrink-0 fill-red-600 text-red-600" /> Cambios Bsale pendientes
                    </p>
                    <p className="mt-0.5 text-[10px] leading-snug text-red-900/80">
                      Acepta los cambios antes de avanzar a Facturado.
                    </p>
                    <button
                      type="button"
                      onClick={() => onReviewBsaleChange?.(card)}
                      className="mt-2 flex w-full items-center justify-center gap-1.5 rounded bg-[#72383D] px-2.5 py-2 text-[11px] font-bold text-white transition-colors hover:bg-[#612F34]"
                    >
                      Revisar cambios Bsale
                    </button>
                  </div>
                )}

                {printError && (
                  <p className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2 py-1.5 text-[10px] text-[#8A4B4B]">{printError}</p>
                )}

                {feedback && (
                  <p
                    role={feedback.tone === 'error' ? 'alert' : 'status'}
                    className={`rounded-md border px-2 py-1.5 text-[10px] font-medium ${
                      feedback.tone === 'success'
                        ? 'border-emerald-300/60 bg-emerald-50 text-emerald-800'
                        : feedback.tone === 'warning'
                          ? 'border-amber-300/60 bg-amber-50 text-amber-900'
                          : 'border-red-300/60 bg-red-50 text-red-800'
                    }`}
                  >
                    {feedback.message}
                  </p>
                )}

                {isAudit && audit && audit.status === 'OPEN' && (
                  <div className="space-y-2 rounded-md border border-[#DDD4CA] bg-[#FCFBF9] p-2.5">
                    <div className="flex items-center gap-1.5">
                      <ClipboardCheck className="h-3.5 w-3.5 text-[#72383D]" />
                      <p className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">Cierre de Auditoría</p>
                    </div>
                    <label htmlFor="audit-package-count-v2" className="block text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">
                      Cantidad final de bultos
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        id="audit-package-count-v2"
                        type="number"
                        min={0}
                        step={1}
                        inputMode="numeric"
                        placeholder="Sin informar"
                        value={packageDraftValue}
                        disabled={!canWriteAudit || savingPackage}
                        onChange={event => {
                          setPackageDraft(event.target.value)
                          if (packageError) setPackageError(null)
                        }}
                        onKeyDown={event => {
                          if (event.key === 'Enter') void handleSaveAuditPackage()
                        }}
                        className="w-full rounded border border-[#D1C7BD] bg-white px-2 py-1.5 text-xs font-semibold tabular-nums text-theme-text placeholder:text-theme-text-muted focus:border-[#72383D] focus:outline-none focus:ring-1 focus:ring-[#72383D]/20 disabled:bg-[#F0ECE8]"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveAuditPackage()}
                        disabled={!canWriteAudit || savingPackage}
                        className="rounded-md bg-[#72383D] px-2.5 py-1.5 text-[10px] font-bold text-white hover:bg-[#612F34] disabled:opacity-40"
                      >
                        {savingPackage ? 'Guardando…' : 'Guardar'}
                      </button>
                    </div>
                    {packageError && <p className="text-[10px] text-[#8A4B4B]">{packageError}</p>}
                    {finalizeAuditError && (
                      <p role="alert" className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2 py-1.5 text-[10px] text-[#8A4B4B]">
                        {finalizeAuditError}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleFinalizeAudit()}
                      disabled={!canWriteAudit || finalizingAudit}
                      className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#72383D] px-3 py-2 text-xs font-bold text-white hover:bg-[#612F34] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {finalizingAudit ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                      {finalizingAudit ? 'Finalizando…' : 'Finalizar auditoría'}
                    </button>
                    <p className="text-[10px] leading-snug text-theme-text-muted">
                      Valida líneas auditadas, incidencias resueltas y bultos. Al finalizar se registra la verificación comercial vigente contra Bsale.
                    </p>
                  </div>
                )}

                <div className="space-y-2 border-t border-[#E8DFD5] pt-3">
                  {isReadyToInvoice && canInvoice && onInvoice && (
                    <button
                      type="button"
                      onClick={() => {
                        if (hasBsaleChange) {
                          onReviewBsaleChange?.(card)
                          return
                        }
                        onInvoice(card)
                      }}
                      title={hasBsaleChange
                        ? 'Debe aceptar los cambios Bsale en la banderita roja antes de facturar'
                        : isSaleConditionMissing
                          ? 'Falta asignar condición de venta en Bsale antes de facturar'
                          : isClientInvoiceDataMissing
                            ? `Falta completar en Bsale: ${clientInvoiceMissingLabel}. Pulsa Actualizar y vuelve a intentar facturar.`
                            : isCommercialVerificationPending
                              ? 'La verificación comercial de la NV vigente contra la auditoría cerrada está pendiente. Pulsa Verificar ahora para reintentarla.'
                              : 'Revisar y emitir factura real'}
                      className={`flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-bold shadow-xs transition-colors ${
                        hasBsaleChange
                          ? 'border border-red-300 bg-red-50 text-red-700 hover:bg-red-100'
                          : isSaleConditionMissing || isClientInvoiceDataMissing
                            ? 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                            : isCommercialVerificationPending
                              ? 'border border-purple-300 bg-purple-50 text-purple-900 hover:bg-purple-100'
                              : 'bg-[#72383D] text-white hover:bg-[#612F34]'
                      }`}
                    >
                      <FileText className="h-3.5 w-3.5" />
                      Facturar
                    </button>
                  )}

                  {isReadyToInvoice && hasBsaleChange && (
                    <p className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-[10px] font-medium leading-snug text-red-800">
                      La NV tiene cambios Bsale sin aceptar. Acepta los cambios en la banderita roja antes de facturar.
                    </p>
                  )}

                  {isReadyToInvoice && isSaleConditionMissing && (
                    <p role="status" className="rounded-md border border-amber-300/70 bg-amber-50 px-2.5 py-2 text-[10px] font-medium leading-snug text-amber-900">
                      Facturar está bloqueado: falta asignar condición de venta en Bsale. Es obligatorio hacerlo antes de emitir la factura.
                    </p>
                  )}

                  {isReadyToInvoice && isClientInvoiceDataMissing && (
                    <p role="status" className="rounded-md border border-amber-300/70 bg-amber-50 px-2.5 py-2 text-[10px] font-medium leading-snug text-amber-900">
                      Facturar está bloqueado: falta completar en Bsale {clientInvoiceMissingLabel}. Corrige la ficha del cliente, pulsa Actualizar en el tablero y vuelve a intentarlo.
                    </p>
                  )}

                  {isReadyToInvoice && isCommercialVerificationPending && (
                    <p role="status" className="rounded-md border border-purple-300/70 bg-purple-50 px-2.5 py-2 text-[10px] font-medium leading-snug text-purple-900">
                      Facturar está bloqueado: la verificación comercial de la NV vigente contra la auditoría cerrada está pendiente. Pulsa Verificar ahora para reintentarla.
                    </p>
                  )}

                  {isInvoiced && canInvoice && onViewInvoice && (
                    <button
                      type="button"
                      onClick={() => onViewInvoice(card)}
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#72383D]/35 bg-white px-3 py-2 text-xs font-bold text-[#72383D] shadow-xs transition-colors hover:bg-[#F5EDE9]"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      Ver factura
                    </button>
                  )}

                  {isInvoiced && !isCancelledByCreditNote && Boolean(card.invoice_folio) && onPrepareRouteGuide && (
                    <button
                      type="button"
                      onClick={() => void onPrepareRouteGuide(card)}
                      disabled={isPreparingRouteGuide}
                      title="Abrir Guías de Ruta con la factura confirmada de esta NV"
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#D1C7BD] bg-white px-3 py-2 text-xs font-semibold text-[#322D29]/80 shadow-xs transition-colors hover:border-[#72383D]/40 hover:bg-[#F5F0EA] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isPreparingRouteGuide ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Route className="h-3.5 w-3.5" />}
                      {isPreparingRouteGuide ? 'Preparando guía…' : 'Preparar Guía de Ruta'}
                    </button>
                  )}

                  {canOpenCreditNote && (
                    <button
                      type="button"
                      onClick={() => void onCreditNote?.(card)}
                      disabled={isOpeningCreditNote}
                      title="Emitir Nota de Crédito total para anular la factura y cerrar definitivamente la NV"
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-900 shadow-xs transition-colors hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isOpeningCreditNote ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileMinus className="h-3.5 w-3.5" />}
                      {isOpeningCreditNote ? 'Cargando factura…' : 'Nota de crédito'}
                    </button>
                  )}

                  {nextMove && (
                    <>
                      <button
                        type="button"
                        onClick={() => void onMoveCard?.(card, nextMove.target)}
                        disabled={isMoving || !onMoveCard || Boolean(nextMoveBlockedReason)}
                        title={nextMoveBlockedReason ?? `Mover a ${nextMove.label}`}
                        className={`flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-bold shadow-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          nextMove.target === 'IN_AUDIT'
                            ? 'bg-purple-600 text-white hover:bg-purple-700'
                            : nextMove.target === 'READY_TO_INVOICE'
                              ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                              : 'bg-[#72383D] text-white hover:bg-[#612F34]'
                        }`}
                      >
                        {isMoving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRight className="h-3.5 w-3.5" />}
                        {NEXT_ACTION_LABEL[nextMove.target] ?? nextMove.label}
                      </button>
                      {nextMoveBlockedReason && (
                        <p role="status" className="rounded-md border border-amber-300/70 bg-amber-50 px-2.5 py-2 text-[10px] font-medium leading-snug text-amber-900">
                          {nextMoveBlockedReason}
                        </p>
                      )}
                    </>
                  )}

                  {previousMove && (
                    <>
                      <button
                        type="button"
                        onClick={() => void onMoveCard?.(card, previousMove.target)}
                        disabled={isMoving || !onMoveCard || Boolean(previousMoveBlockedReason)}
                        title={previousMoveBlockedReason ?? `Mover a ${previousMove.label}`}
                        className="flex w-full items-center justify-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 shadow-xs transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        {PREVIOUS_ACTION_LABEL[previousMove.target] ?? `Volver a ${previousMove.label}`}
                      </button>
                      {previousMoveBlockedReason && (
                        <p role="status" className="rounded-md border border-amber-300/70 bg-amber-50 px-2.5 py-2 text-[10px] font-medium leading-snug text-amber-900">
                          {previousMoveBlockedReason}
                        </p>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    onClick={handlePrint}
                    disabled={isPrinting || loadingDetail || !detail}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#D1C7BD] bg-white px-3 py-2 text-xs font-semibold text-[#322D29]/80 shadow-xs transition-colors hover:bg-[#F5F0EA] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isPrinting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Printer className="h-3.5 w-3.5" />}
                    {isPrinting ? 'Generando documento…' : 'Imprimir'}
                  </button>

                  {currentFlowStatus === null && (
                    <p className="text-[10px] text-theme-text-muted">Esta tarjeta se encuentra en una etapa sin acciones de movimiento disponibles.</p>
                  )}
                </div>
              </div>
            </aside>
          </div>
        </div>

        <div className="flex flex-none justify-end border-t border-[#D1C7BD] bg-white px-4 py-2 xl:px-5 xl:py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#DDD4CA] bg-white px-4 py-1.5 text-xs font-semibold text-[#322D29]/80 hover:bg-[#F5F0EA] xl:py-2"
          >
            Cerrar detalle
          </button>
        </div>
      </div>

      {auditIncidentDialog && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-[#322D29]/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="audit-incident-v2-title"
        >
          <div className="w-full max-w-sm rounded-lg border border-[#D1C7BD] bg-white p-4 shadow-2xl">
            <h3 id="audit-incident-v2-title" className="flex items-center gap-2 text-sm font-bold text-theme-text">
              <AlertTriangle className="h-4 w-4 text-[#8A4B4B]" />
              {auditIncidentDialog.mode === 'AUTO' ? 'Incidencia de cantidad en auditoría' : 'Incidencia de auditoría'}
            </h3>
            <div className="mt-3 space-y-1 text-xs text-theme-text-muted">
              <p className="font-semibold text-theme-text">
                NV #{card.nv_folio} · {auditIncidentDialog.line.sku || 'Sin SKU'}
              </p>
              <p>{auditIncidentDialog.line.product_name}</p>
              <p>
                Preparado: <strong>{formatQuantity(auditIncidentDialog.line.prepared_quantity_snapshot)}</strong>
                {' · '}Auditado: <strong>{formatQuantity(auditIncidentDialog.auditQuantity)}</strong>
                {' · '}Diferencia: <strong>{formatQuantity(auditIncidentDialog.auditQuantity - getAuditExpectedQuantity(auditIncidentDialog.line))}</strong>
                {getAuditExpectedQuantity(auditIncidentDialog.line) !== Number(auditIncidentDialog.line.prepared_quantity_snapshot) && (
                  <> · Esperado Bsale: <strong>{formatQuantity(getAuditExpectedQuantity(auditIncidentDialog.line))}</strong></>
                )}
              </p>
            </div>

            {auditIncidentDialog.mode === 'AUTO' ? (
              <div className="mt-3">
                <p className="text-xs font-semibold text-theme-text">Tipo de incidencia</p>
                <p className="mt-1 rounded border border-[#D1C7BD] bg-[#F8F5F1] px-2 py-1.5 text-xs font-semibold text-[#8A4B4B]">
                  {auditIncidentDialog.incidentType
                    ? AUDIT_INCIDENT_LABELS[auditIncidentDialog.incidentType]
                    : 'Incidencia de cantidad'}
                </p>
              </div>
            ) : (
              <label className="mt-3 block text-xs font-semibold text-theme-text">
                Tipo de incidencia *
                <select
                  value={auditIncidentDialog.incidentType}
                  onChange={event => {
                    const value = event.target.value as PreparationAuditIncidentTypeV2 | ''
                    setAuditIncidentDialog(current => current ? { ...current, incidentType: value } : current)
                    if (auditIncidentError) setAuditIncidentError(null)
                  }}
                  className="mt-1 w-full rounded border border-[#D1C7BD] bg-white px-2 py-2 text-xs text-theme-text"
                >
                  <option value="">Seleccionar tipo</option>
                  {AUDIT_MANUAL_INCIDENT_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </label>
            )}

            <label className="mt-3 block text-xs font-semibold text-theme-text">
              Observación {auditIncidentDialog.incidentType === 'OTHER' ? '*' : '(opcional)'}
              <textarea
                value={auditIncidentObservation}
                onChange={event => {
                  setAuditIncidentObservation(event.target.value)
                  if (auditIncidentError) setAuditIncidentError(null)
                }}
                rows={3}
                className="mt-1 w-full resize-none rounded border border-[#D1C7BD] bg-white px-2 py-2 text-xs text-theme-text"
              />
            </label>

            {auditIncidentError && (
              <p role="alert" className="mt-2 rounded border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2 py-1.5 text-[10px] text-[#8A4B4B]">
                {auditIncidentError}
              </p>
            )}

            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setAuditIncidentDialog(null)
                  setAuditIncidentObservation('')
                  setAuditIncidentError(null)
                }}
                disabled={Boolean(auditSavingLineId)}
                className="flex-1 rounded border border-[#D1C7BD] px-3 py-2 text-xs font-semibold text-theme-text"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void handleAuditIncidentConfirm()}
                disabled={Boolean(auditSavingLineId) || !auditIncidentDialog.incidentType}
                className="flex-1 rounded bg-[#72383D] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {auditSavingLineId ? 'Guardando…' : 'Confirmar incidencia'}
              </button>
            </div>
          </div>
        </div>
      )}

      {auditResolveDialog && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="resolve-audit-incident-v2-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#DDD4CA] bg-white p-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 id="resolve-audit-incident-v2-title" className="text-sm font-bold text-theme-text">
                  Resolver incidencia de Auditoría
                </h3>
                <p className="mt-0.5 text-xs text-theme-text-muted">
                  {auditResolveDialog.line.sku ? `${auditResolveDialog.line.sku} · ` : ''}
                  {auditResolveDialog.line.product_name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAuditResolveDialog(null)
                  setAuditResolutionNote('')
                  setAuditResolveError(null)
                }}
                disabled={resolvingAuditIncident}
                className="rounded p-1 text-theme-text-muted hover:bg-[#F5F0EA]"
                aria-label="Cerrar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-3 rounded-md border border-[#E8DFD5] bg-[#FCFBF9] px-3 py-2 text-xs">
              <p className="font-semibold text-[#8A4B4B]">
                {AUDIT_INCIDENT_LABELS[auditResolveDialog.incident.incident_type] ?? auditResolveDialog.incident.incident_type}
              </p>
              <p className="mt-1 text-theme-text-muted">
                Preparado: <strong>{formatQuantity(auditResolveDialog.line.prepared_quantity_snapshot)}</strong>
                {' · '}Auditado: <strong>{formatQuantity(auditResolveDialog.line.audit_quantity)}</strong>
              </p>
              {auditResolveDialog.incident.observation && (
                <p className="mt-1 text-theme-text-muted">Obs.: {auditResolveDialog.incident.observation}</p>
              )}
            </div>

            <label className="mt-3 block text-xs font-semibold text-theme-text">
              Observación de resolución *
              <textarea
                value={auditResolutionNote}
                onChange={event => {
                  setAuditResolutionNote(event.target.value)
                  if (auditResolveError) setAuditResolveError(null)
                }}
                rows={3}
                placeholder="Describe cómo se resuelve la incidencia…"
                className="mt-1 w-full resize-none rounded border border-[#D1C7BD] bg-white px-2 py-2 text-xs text-theme-text"
              />
            </label>

            {auditResolveError && (
              <p role="alert" className="mt-2 rounded border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2 py-1.5 text-[10px] text-[#8A4B4B]">
                {auditResolveError}
              </p>
            )}

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setAuditResolveDialog(null)
                  setAuditResolutionNote('')
                  setAuditResolveError(null)
                }}
                disabled={resolvingAuditIncident}
                className="rounded border border-[#D1C7BD] px-3 py-2 text-xs font-semibold text-theme-text"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmResolveAuditIncident()}
                disabled={resolvingAuditIncident}
                className="rounded bg-[#72383D] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {resolvingAuditIncident ? 'Resolviendo…' : 'Confirmar resolución'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
