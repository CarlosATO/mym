'use client'

import { X, MapPin, Package, User, FileText, Printer, Building2, Hash, AlertTriangle, LockKeyhole, CheckCircle2, Loader2, CheckCheck, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { SalesOrderPreparationCardInfo, SalesOrderPreparationItem, SalesOrderPreparationLine, confirmSalesOrderPreparationLine, getSalesOrderClientData, SalesOrderClientData, getSalesOrderPreparationLines, getSalesOrderPreparationMovements, getSalesOrderPreparationPrintData, SalesOrderPreparationMovement } from '@/app/actions/logistica/sales-order-preparation'
import { acceptSalesOrderPreparationCommercialChanges, type CommercialAcceptanceResult } from '@/app/actions/logistica/sales-order-preparation-commercial-acceptance'
import type { PreparationCardSyncResult } from '@/app/actions/logistica/sales-order-preparation-incident-sync'
import { generatePreparationOrdersPdf, openPreparationOrdersPdf } from '@/lib/pdf/generate-preparation-orders-pdf'
import { Fragment, useState, useEffect, useRef, useMemo } from 'react'
import { MOVEMENT_RULES } from './movement-rules'
import { parseDateOnly } from './preparation-board-utils'
import { PREPARATION_INCIDENT_REASONS } from './preparation-incidents'
import {
  evaluatePreparationAuditEligibility,
  getPreparationLineValidation,
  isPreparationCardBlockedForSync,
  PREPARATION_INCIDENTS_AUDIT_BLOCK_MESSAGE,
} from './preparation-line-validation'
import { canClaimPreparation as canClaimPreparationView, canTakeoverPreparation as canTakeoverPreparationView, isPreparationLockError, isPreparationReadOnly } from './preparation-lock-policy'
import { PreparationCommercialChangeAlert, PreparationCommercialPreparationNote } from './preparation-commercial-change-alert'
import type { PreparationCommercialAlert } from '@/app/actions/logistica/sales-order-preparation-commercial'

interface SalesOrderDrawerProps {
  card: SalesOrderPreparationCardInfo | null
  items: SalesOrderPreparationItem[]
  preparationLines: SalesOrderPreparationLine[]
  onPreparationLinesChange: (lines: SalesOrderPreparationLine[]) => void
  onPreparationLineChange: (line: SalesOrderPreparationLine) => void
  isLoadingPreparationLines: boolean
  preparationLinesError?: string | null
  clientData?: SalesOrderClientData | null
  isLoadingItems: boolean
  currentUserId: string
  canClaimPreparation: boolean
  canTakeoverPreparation: boolean
  onTakePreparation: (card: SalesOrderPreparationCardInfo) => void | Promise<void>
  onOwnershipConflict: () => void | Promise<void>
  onClose: () => void
  onTransition: (card: SalesOrderPreparationCardInfo, toStatus: string, observation?: string) => Promise<{ ok: boolean; data?: unknown; error?: string }>
  commercialAlert?: PreparationCommercialAlert | null
  openCommercialIncidentCount?: number
  onCommercialAcceptanceSuccess?: (cardId: string) => void
  canSyncCard?: boolean
  isSyncingCard?: boolean
  cardSyncPhase?: 'WAITING' | 'RUNNING' | null
  externalCardSyncFeedback?: { tone: 'success' | 'warning' | 'error'; message: string } | null
  onSyncCard?: (card: SalesOrderPreparationCardInfo) => Promise<PreparationCardSyncResult | null>
}

const statusLabel = (status: string) => status === 'PENDING_ROUTE_PREP' ? 'Pendiente' : status === 'IN_PREPARATION' ? 'En preparación' : status === 'IN_AUDIT' ? 'En auditoría' : status === 'AUDITED' ? 'Auditada' : 'Estado operativo'

function statusBadgeClasses(status: string): string {
  if (status === 'PENDING_ROUTE_PREP') return 'border-[#AC9C8D]/40 bg-[#F5F0EA] text-[#6B625C]'
  if (status === 'IN_PREPARATION') return 'border-[#B38A55]/40 bg-[#F6EFE2] text-[#806238]'
  if (status === 'IN_AUDIT') return 'border-[#72383D]/30 bg-[#F5EDE9] text-[#72383D]'
  if (status === 'AUDITED') return 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
  return 'border-[#D1C7BD] bg-white text-[#6B625C]'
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

function lineStateLabel(line: SalesOrderPreparationLine): string {
  if (line.excluded_from_dispatch) return 'Excluida'
  if (line.line_status === 'PENDING') return 'Pendiente'
  if (line.line_status === 'INCIDENT') return 'Con incidencia'
  return 'Confirmada'
}

function lineStateClasses(line: SalesOrderPreparationLine): string {
  if (line.excluded_from_dispatch) return 'border-[#D1C7BD] bg-[#F4F0EC] text-[#6B625C]'
  if (line.line_status === 'PENDING') return 'border-[#D1C7BD] bg-[#F8F5F1] text-[#6B625C]'
  if (line.line_status === 'INCIDENT') return 'border-amber-300/70 bg-amber-50 text-amber-800'
  return 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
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

export function SalesOrderDrawer({
  card,
  items,
  preparationLines,
  onPreparationLinesChange,
  onPreparationLineChange,
  isLoadingPreparationLines,
  preparationLinesError = null,
  clientData: clientDataProp,
  isLoadingItems,
  currentUserId,
  canClaimPreparation,
  canTakeoverPreparation,
  onTakePreparation,
  onOwnershipConflict,
  onClose,
  onTransition,
  commercialAlert = null,
  openCommercialIncidentCount = 0,
  onCommercialAcceptanceSuccess,
  canSyncCard = false,
  isSyncingCard = false,
  cardSyncPhase = null,
  externalCardSyncFeedback = null,
  onSyncCard,
}: SalesOrderDrawerProps) {
  const [fallbackClientData, setFallbackClientData] = useState<SalesOrderClientData | null>(null)
  const clientData = clientDataProp !== undefined ? clientDataProp : fallbackClientData
  
  const [movements, setMovements] = useState<SalesOrderPreparationMovement[]>([])
  const [loadingMovements, setLoadingMovements] = useState(false)
  const [movementsLoaded, setMovementsLoaded] = useState(false)
  
  const [pendingMoveAction, setPendingMoveAction] = useState<{ toStatus: string; requireObs: boolean; label: string } | null>(null)
  const [observation, setObservation] = useState('')
  const [isMoving, setIsMoving] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  const [isPrinting, setIsPrinting] = useState(false)
  const [printError, setPrintError] = useState<string | null>(null)
  const [lineDrafts, setLineDrafts] = useState<Record<string, string>>({})
  const [incidentLine, setIncidentLine] = useState<{ line: SalesOrderPreparationLine; quantity: number; excluded: boolean } | null>(null)
  const [incidentReason, setIncidentReason] = useState('')
  const [incidentObservation, setIncidentObservation] = useState('')
  const [lineError, setLineError] = useState<string | null>(null)
  const [savingLineId, setSavingLineId] = useState<string | null>(null)
  const [savingLineIds, setSavingLineIds] = useState<Record<string, boolean>>({})
  const [lineErrors, setLineErrors] = useState<Record<string, string>>({})
  const [isRegisteringAll, setIsRegisteringAll] = useState(false)
  const [registerAllProgress, setRegisterAllProgress] = useState<{ current: number; total: number } | null>(null)
  const inFlightLineConfirmsRef = useRef<Set<string>>(new Set())
  const [isTakingPreparation, setIsTakingPreparation] = useState(false)
  const [isAcceptingCommercialChanges, setIsAcceptingCommercialChanges] = useState(false)
  const [commercialAcceptanceError, setCommercialAcceptanceError] = useState<string | null>(null)
  const [cardSyncFeedback, setCardSyncFeedback] = useState<{ tone: 'success' | 'warning' | 'error'; message: string } | null>(null)

  useEffect(() => {
    setCardSyncFeedback(null)
  }, [card?.card_id])

  // Solo consulta cliente si el padre no lo entregó ya precargado.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    let cancelled = false
    if (clientDataProp !== undefined) return

    setFallbackClientData(null)
    if (card?.company_id && card?.nv_bsale_id) {
      getSalesOrderClientData(card.company_id, card.nv_bsale_id).then((res) => {
        if (!cancelled && res.data) setFallbackClientData(res.data)
      })
    }

    return () => {
      cancelled = true
    }
  }, [card?.company_id, card?.nv_bsale_id, clientDataProp])

  const loadMovements = async () => {
    if (!card?.card_id) return
    setLoadingMovements(true)
    const res = await getSalesOrderPreparationMovements(card.card_id)
    setMovements(res.data || [])
    setMovementsLoaded(true)
    setLoadingMovements(false)
  }

  // Resetea el historial sin consultar al servidor al abrir una tarjeta.
  useEffect(() => {
    setMovements([])
    setMovementsLoaded(false)
    setPendingMoveAction(null)
    setObservation('')
    setMoveError(null)
    setPrintError(null)
    setLineDrafts({})
    setIncidentLine(null)
    setIsTakingPreparation(false)
    setIsAcceptingCommercialChanges(false)
    setCommercialAcceptanceError(null)
    setSavingLineIds({})
    setLineErrors({})
    setIsRegisteringAll(false)
    setRegisterAllProgress(null)
    inFlightLineConfirmsRef.current.clear()
  }, [card?.card_id])
  /* eslint-enable react-hooks/set-state-in-effect */

  const pendingLinesToRegister = useMemo(() => {
    if (!card || card.status !== 'IN_PREPARATION') return []
    return preparationLines.filter(line => {
      if (line.excluded_from_dispatch || line.line_status !== 'PENDING') return false
      if (savingLineIds[line.id] || savingLineId === line.id) return false
      const draft = lineDrafts[line.id]
      if (draft !== undefined && draft.trim() !== '') return false
      return true
    })
  }, [card, preparationLines, savingLineIds, savingLineId, lineDrafts])

  const handleMovementsToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    const isOpen = e.currentTarget.open
    if (isOpen && !movementsLoaded && !loadingMovements && card?.card_id) {
      void loadMovements()
    }
  }

  if (!card) return null

  const lockView = {
    status: card.status,
    currentUserId,
    lockedByUserId: card.locked_by_user_id,
    lockedByName: card.locked_by_user_name,
    canManage: canClaimPreparation,
    canTakeover: canTakeoverPreparation,
  }
  const isReadOnly = isPreparationReadOnly(lockView)
  const showClaimPreparation = canClaimPreparationView(lockView)
  const showTakeoverPreparation = canTakeoverPreparationView(lockView)
  const lockOwnerName = card.locked_by_user_name || 'otro usuario'

  const reportLockConflict = (message: string | null | undefined) => {
    if (isPreparationLockError(message)) void onOwnershipConflict()
  }

  const handleTakePreparation = async () => {
    if (isTakingPreparation) return
    setIsTakingPreparation(true)
    try {
      await onTakePreparation(card)
    } finally {
      setIsTakingPreparation(false)
    }
  }

  const commercialAcceptanceMessage = (result: CommercialAcceptanceResult): string => {
    if (result.status === 'VERSION_CHANGED') return 'La Nota de Venta cambió mientras la revisabas. Vuelve a revisar las diferencias.'
    if (result.status === 'REQUIRES_RESOLUTION') return result.detail || 'Hay un conflicto operativo que debe resolverse antes de aceptar.'
    if (result.status === 'AMBIGUOUS') return result.detail || 'No se pudo confirmar con seguridad la identidad comercial.'
    if (result.status === 'UNAVAILABLE') return result.detail || 'Bsale no está disponible. La alerta se conservará.'
    if (result.status === 'INVALID_STATUS') return 'La tarjeta ya no está En preparación.'
    return result.detail || 'No se pudieron aceptar los cambios comerciales.'
  }

  const handleCommercialAcceptance = async () => {
    if (
      isAcceptingCommercialChanges
      || commercialAlert?.status !== 'CHANGED'
      || !commercialAlert.currentFingerprint
      || isReadOnly
    ) return

    setIsAcceptingCommercialChanges(true)
    setCommercialAcceptanceError(null)
    try {
      const result = await acceptSalesOrderPreparationCommercialChanges({
        cardId: card.card_id,
        expectedCommercialFingerprint: commercialAlert.currentFingerprint,
      })
      if (result.status !== 'ACCEPTED' && result.status !== 'ALREADY_ACCEPTED') {
        setCommercialAcceptanceError(commercialAcceptanceMessage(result))
        if (/COMMERCIAL_ACCEPTANCE_LOCK|COMMERCIAL_ACCEPTANCE_ACTOR_MISMATCH/i.test(result.detail ?? '')) {
          void onOwnershipConflict()
        } else {
          reportLockConflict(result.detail)
        }
        return
      }

      const lines = await getSalesOrderPreparationLines(card.company_id, card.card_id)
      if (lines.error) {
        setCommercialAcceptanceError(`Cambios aceptados, pero no se pudo actualizar la preparación: ${lines.error}`)
        return
      }
      onPreparationLinesChange(lines.data)
      onCommercialAcceptanceSuccess?.(card.card_id)
    } catch (error) {
      setCommercialAcceptanceError(error instanceof Error ? error.message : 'No se pudieron aceptar los cambios comerciales.')
    } finally {
      setIsAcceptingCommercialChanges(false)
    }
  }

  const isBlockedForSync = isPreparationCardBlockedForSync({
    cardStatus: card.status,
    openCommercialIncidentCount,
    commercialAlertStatus: commercialAlert?.status ?? null,
    lines: card.status === 'IN_PREPARATION' ? preparationLines : [],
  })

  const handleManualCardSync = async () => {
    if (!card || !onSyncCard || isSyncingCard) return
    setCardSyncFeedback(null)
    try {
      const result = await onSyncCard(card)
      if (!result) return
      const tone: 'success' | 'warning' | 'error' = result.queued || result.status === 'CONFLICT' || result.status === 'IN_PROGRESS'
        ? 'warning'
        : result.ok && !result.blockMessage
          ? 'success'
          : result.ok
            ? 'warning'
            : 'error'
      setCardSyncFeedback({
        tone,
        message: result.message,
      })
    } catch (error) {
      setCardSyncFeedback({
        tone: 'error',
        message: error instanceof Error ? error.message : 'No se pudo sincronizar la Nota de Venta.',
      })
    }
  }

  const handleMove = async (toStatus: string, requireObs: boolean, label: string) => {
    if (isReadOnly) {
      setMoveError('Esta preparación está asignada a otro usuario.')
      return
    }
    if (toStatus === 'IN_AUDIT' && card?.status === 'IN_PREPARATION') {
      if (!auditEligibility.canSendToAudit) {
        setMoveError(auditEligibility.message || PREPARATION_INCIDENTS_AUDIT_BLOCK_MESSAGE)
        return
      }
    }
    if (requireObs) {
      setPendingMoveAction({ toStatus, requireObs, label })
      setObservation('')
      setMoveError(null)
      return
    }
    void executeMove(toStatus)
  }

  const executeMove = async (toStatus: string, obs?: string) => {
    setIsMoving(true)
    setMoveError(null)
    const result = await onTransition(card, toStatus, obs)
    setIsMoving(false)
    if (!result.ok) {
      setMoveError(result.error || 'No se pudo guardar el cambio. La tarjeta volvió a su estado anterior.')
      reportLockConflict(result.error)
      return
    }
    setPendingMoveAction(null)
    if (toStatus === 'IN_PREPARATION') {
      const lines = await getSalesOrderPreparationLines(card.company_id, card.card_id)
      onPreparationLinesChange(lines.data)
    }
    if (movementsLoaded) {
      await loadMovements()
    }
  }

  const operationalLines = card?.status === 'IN_PREPARATION' ? preparationLines : []
  const { pendingLines, incidentLines } = getPreparationLineValidation(operationalLines)
  const auditEligibility = evaluatePreparationAuditEligibility({
    lines: operationalLines,
    openCommercialIncidentCount,
    commercialAlertStatus: commercialAlert?.status ?? null,
  })
  const reasonLabel = (reason: string) => ({
    SIN_STOCK: 'Sin stock', STOCK_INSUFICIENTE: 'Stock insuficiente', PRODUCTO_DANADO: 'Producto dañado',
    PRODUCTO_VENCIDO_NO_APTO: 'Producto vencido / no apto', ERROR_PEDIDO: 'Error de pedido',
    SOLICITUD_CLIENTE: 'Solicitud del cliente', OTRO: 'Otro',
  } as Record<string, string>)[reason] || reason

  const savePreparationLine = async (
    line: SalesOrderPreparationLine,
    quantity: number,
    reasonCode?: string,
    observationText?: string,
    excluded = false,
    eventStartTimestamp?: number,
  ) => {
    const eventTime = eventStartTimestamp ?? performance.now()
    if (!card?.company_id || savingLineIds[line.id] || savingLineId === line.id) return
    if (isReadOnly) {
      setLineError('Esta preparación está asignada a otro usuario.')
      return
    }
    setSavingLineId(line.id)
    setSavingLineIds(prev => ({ ...prev, [line.id]: true }))
    setLineError(null)
    setLineErrors(prev => {
      const next = { ...prev }
      delete next[line.id]
      return next
    })

    const requestStart = performance.now()
    try {
      const result = await confirmSalesOrderPreparationLine({
        companyId: card.company_id,
        lineId: line.id,
        preparedQuantity: quantity,
        reasonCode,
        observation: observationText,
        excluded,
      })
      const actionEnd = performance.now()

      if (result.error || !result.data) {
        const errorMsg = result.error || 'No se pudo confirmar la línea.'
        setLineError(errorMsg)
        setLineErrors(prev => ({ ...prev, [line.id]: errorMsg }))
        reportLockConflict(result.error)

        if (process.env.NODE_ENV !== 'production') {
          const totalEnd = performance.now()
          console.groupCollapsed(`⏱️ [PREPARACIÓN ERROR] Línea ${line.sku || line.id} (${(totalEnd - eventTime).toFixed(1)} ms)`)
          console.log(`• Tiempo previo al despacho: ${(requestStart - eventTime).toFixed(1)} ms`)
          console.log(`• Tiempo Server Action: ${(actionEnd - requestStart).toFixed(1)} ms`)
          if (result.timing) {
            console.log(`  └─ Autorización (servidor): ${result.timing.authMs.toFixed(1)} ms`)
            console.log(`  └─ RPC PostgreSQL (Supabase): ${result.timing.rpcMs.toFixed(1)} ms`)
          }
          console.log(`• Error: ${errorMsg}`)
          console.groupEnd()
        }
        return
      }

      onPreparationLineChange(result.data)
      if (result.data.line_status === 'INCIDENT' || result.data.excluded_from_dispatch) {
        toast.warning('Preparación con incidencias', {
          description: PREPARATION_INCIDENTS_AUDIT_BLOCK_MESSAGE,
        })
      }
      setLineDrafts(current => {
        const next = { ...current }
        delete next[line.id]
        return next
      })
      setIncidentLine(null)
      setIncidentReason('')
      setIncidentObservation('')

      if (process.env.NODE_ENV !== 'production') {
        const totalEnd = performance.now()
        console.groupCollapsed(`⏱️ [PREPARACIÓN OK] Línea ${line.sku || line.id} (${(totalEnd - eventTime).toFixed(1)} ms)`)
        console.log(`• Tiempo previo al despacho: ${(requestStart - eventTime).toFixed(1)} ms`)
        console.log(`• Tiempo Server Action (Red + RPC): ${(actionEnd - requestStart).toFixed(1)} ms`)
        if (result.timing) {
          console.log(`  └─ Autorización (servidor): ${result.timing.authMs.toFixed(1)} ms`)
          console.log(`  └─ RPC PostgreSQL (Supabase): ${result.timing.rpcMs.toFixed(1)} ms`)
        }
        console.log(`• Tiempo actualización visual: ${(totalEnd - actionEnd).toFixed(1)} ms`)
        console.log(`• Duración total (evento → confirmada): ${(totalEnd - eventTime).toFixed(1)} ms`)
        console.groupEnd()
      }
    } finally {
      setSavingLineId(null)
      setSavingLineIds(prev => {
        const next = { ...prev }
        delete next[line.id]
        return next
      })
      inFlightLineConfirmsRef.current.delete(line.id)
    }
  }

  const confirmLineInput = (line: SalesOrderPreparationLine, excluded = false, eventTime?: number) => {
    const t0 = eventTime ?? performance.now()
    if (isReadOnly) {
      setLineError('Esta preparación está asignada a otro usuario.')
      return
    }
    if (savingLineIds[line.id] || savingLineId === line.id || isRegisteringAll) {
      return
    }
    const raw = excluded
      ? '0'
      : (lineDrafts[line.id] ?? (line.prepared_quantity == null ? '' : String(line.prepared_quantity)))
    if (raw.trim() === '') {
      setLineError('Ingresa una cantidad antes de confirmar.')
      return
    }
    const quantity = Number(raw)
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > line.requested_quantity) {
      const err = 'La cantidad debe estar entre 0 y la cantidad solicitada.'
      setLineError(err)
      setLineErrors(prev => ({ ...prev, [line.id]: err }))
      return
    }
    // Cero y "Excluir" son la misma realidad operacional: la línea no se despacha.
    const effectiveExcluded = excluded || quantity === 0
    if (quantity === line.requested_quantity && !effectiveExcluded) {
      inFlightLineConfirmsRef.current.add(line.id)
      void savePreparationLine(line, quantity, undefined, undefined, false, t0)
      return
    }
    setIncidentLine({ line, quantity, excluded: effectiveExcluded })
    setIncidentReason('')
    setIncidentObservation('')
    setLineError(null)
  }

  const handleLineAutoConfirm = (line: SalesOrderPreparationLine, explicitRaw?: string, eventTime?: number) => {
    const t0 = eventTime ?? performance.now()
    if (isReadOnly || isRegisteringAll || savingLineIds[line.id] || savingLineId === line.id) return
    if (inFlightLineConfirmsRef.current.has(line.id)) return

    const raw = explicitRaw !== undefined ? explicitRaw : lineDrafts[line.id]
    // Un campo vacío no debe confirmarse automáticamente.
    if (raw === undefined || raw.trim() === '') {
      return
    }
    const quantity = Number(raw)
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > line.requested_quantity) {
      const err = 'La cantidad debe estar entre 0 y la cantidad solicitada.'
      setLineErrors(prev => ({ ...prev, [line.id]: err }))
      return
    }
    // Si la línea ya estaba confirmada y la cantidad no ha cambiado, no volver a llamar
    if (line.line_status === 'CONFIRMED' && line.prepared_quantity === quantity && !line.excluded_from_dispatch) {
      setLineDrafts(current => {
        const next = { ...current }
        delete next[line.id]
        return next
      })
      return
    }

    inFlightLineConfirmsRef.current.add(line.id)
    const effectiveExcluded = quantity === 0
    if (quantity === line.requested_quantity && !effectiveExcluded) {
      void savePreparationLine(line, quantity, undefined, undefined, false, t0)
      return
    }
    setIncidentLine({ line, quantity, excluded: effectiveExcluded })
    setIncidentReason('')
    setIncidentObservation('')
    setLineError(null)
  }

  const handleRegisterAll = async () => {
    if (!card?.company_id || isRegisteringAll || isReadOnly) return
    if (pendingLinesToRegister.length === 0) return

    setIsRegisteringAll(true)
    setLineError(null)
    const candidates = [...pendingLinesToRegister]
    setRegisterAllProgress({ current: 0, total: candidates.length })
    const failedSkus: string[] = []

    const CONCURRENCY_LIMIT = 4
    let currentIndex = 0
    let completedCount = 0

    const processCandidateLine = async (line: SalesOrderPreparationLine) => {
      setSavingLineIds(prev => ({ ...prev, [line.id]: true }))

      try {
        const result = await confirmSalesOrderPreparationLine({
          companyId: card.company_id,
          lineId: line.id,
          preparedQuantity: line.requested_quantity,
          reasonCode: undefined,
          observation: undefined,
          excluded: false,
        })
        if (result.error || !result.data) {
          failedSkus.push(line.sku || line.product_name)
          setLineErrors(prev => ({ ...prev, [line.id]: result.error || 'No se pudo confirmar' }))
          reportLockConflict(result.error)
        } else {
          onPreparationLineChange(result.data)
          setLineErrors(prev => {
            const next = { ...prev }
            delete next[line.id]
            return next
          })
          setLineDrafts(prev => {
            const next = { ...prev }
            delete next[line.id]
            return next
          })
        }
      } catch (err) {
        failedSkus.push(line.sku || line.product_name)
        setLineErrors(prev => ({ ...prev, [line.id]: err instanceof Error ? err.message : 'Error al registrar' }))
      } finally {
        completedCount++
        setRegisterAllProgress({ current: completedCount, total: candidates.length })
        setSavingLineIds(prev => {
          const next = { ...prev }
          delete next[line.id]
          return next
        })
      }
    }

    const worker = async () => {
      while (currentIndex < candidates.length) {
        const index = currentIndex++
        const line = candidates[index]
        if (!line) break
        await processCandidateLine(line)
      }
    }

    const workerCount = Math.min(CONCURRENCY_LIMIT, candidates.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))

    setIsRegisteringAll(false)
    setRegisterAllProgress(null)

    if (failedSkus.length > 0) {
      setLineError(`No se pudieron registrar las siguientes líneas: ${failedSkus.join(', ')}. Puedes reintentar individualmente.`)
    } else {
      setLineError(null)
    }
  }

  const emissionDateObj = parseDateOnly(card.nv_emission_date)
  const dateStr = emissionDateObj
    ? emissionDateObj.toLocaleDateString('es-CL', { day: 'numeric', month: 'long', year: 'numeric' })
    : '—'
  const canPrint = !isLoadingItems
  const comuna = card.normalized_city || card.municipality_raw || card.city_raw || 'Sin comuna'
  const isPreparation = card.status === 'IN_PREPARATION'
  const preparerName = card.locked_by_user_name || card.assigned_user_name || '—'
  const netLabel = card.net_amount != null ? `$ ${card.net_amount.toLocaleString('es-CL')}` : '—'
  const billingLabel = card.is_invoiced ? `Factura ${card.invoice_folio ?? '—'}` : 'No facturada'
  const confirmedLines = operationalLines.filter(line => line.line_status === 'CONFIRMED').length
  const requestedUnits = operationalLines.reduce((sum, line) => sum + line.requested_quantity, 0)
  const preparedUnits = operationalLines.reduce((sum, line) => sum + (line.prepared_quantity ?? 0), 0)
  const productCount = isPreparation ? preparationLines.length : items.length

  const handlePrintOnly = () => {
    if (!canPrint || isPrinting) return

    const printWindow = openBlankPdfWindow()
    setIsPrinting(true)
    setPrintError(null)

    try {
      const blob = generatePreparationOrdersPdf([{ card, items, preparationLines, clientData }])
      openPreparationOrdersPdf(blob, printWindow, `preparacion-nv-${card.nv_folio}.pdf`)
    } catch (err) {
      closePdfWindow(printWindow)
      setPrintError(err instanceof Error ? err.message : 'No se pudo generar el PDF de preparación.')
    } finally {
      setIsPrinting(false)
    }
  }

  const handlePrintAndPrepare = async () => {
    if (!canPrint || isPrinting || isMoving || card.status !== 'PENDING_ROUTE_PREP') return

    const printWindow = openBlankPdfWindow()
    setIsPrinting(true)
    setPrintError(null)

    let movedToPreparation = false
    try {
      const moveResult = await onTransition(card, 'IN_PREPARATION')

      if (!moveResult.ok) {
        closePdfWindow(printWindow)
        setPrintError(moveResult.error || 'No se movió la NV: el servidor rechazó el cambio de estado. No se abrió el documento.')
        reportLockConflict(moveResult.error)
        return
      }
      movedToPreparation = true

      const verifiedNvId = (
        moveResult.data && typeof moveResult.data === 'object' && 'current_bsale_nv_id' in moveResult.data
        && typeof (moveResult.data as { current_bsale_nv_id?: unknown }).current_bsale_nv_id === 'number'
      )
        ? (moveResult.data as { current_bsale_nv_id: number }).current_bsale_nv_id
        : card.nv_bsale_id

      const [lines, printData] = await Promise.all([
        getSalesOrderPreparationLines(card.company_id, card.card_id),
        getSalesOrderPreparationPrintData(card.company_id, [verifiedNvId]),
      ])
      onPreparationLinesChange(lines.data)
      if (movementsLoaded) {
        await loadMovements()
      }

      if (printData.error || !printData.data) {
        throw new Error(printData.error || 'No se pudieron cargar los datos verificados de impresión.')
      }

      const verifiedCard = { ...card, nv_bsale_id: verifiedNvId }
      const verifiedItems = printData.data.itemsByNv[String(verifiedNvId)] ?? items
      const verifiedClientData = printData.data.clientByNv[String(verifiedNvId)] ?? clientData
      const blob = generatePreparationOrdersPdf([{ card: verifiedCard, items: verifiedItems, preparationLines: lines.data, clientData: verifiedClientData }])

      openPreparationOrdersPdf(blob, printWindow, `preparacion-nv-${card.nv_folio}.pdf`)
    } catch (err) {
      closePdfWindow(printWindow)
      const baseMsg = err instanceof Error ? err.message : 'No se pudo generar el PDF de preparación.'
      setPrintError(
        movedToPreparation
          ? `La NV pasó a En preparación, pero falló la impresión (${baseMsg}). Puedes reimprimir desde el botón Imprimir sin reiniciar ni perder la preparación.`
          : baseMsg,
      )
    } finally {
      setIsPrinting(false)
    }
  }

  return (
    <>
      {incidentLine && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-[#322D29]/40 p-4" role="dialog" aria-modal="true" aria-labelledby="preparation-incident-title">
          <div className="w-full max-w-sm rounded-lg border border-[#D1C7BD] bg-white p-4 shadow-2xl">
            <h3 id="preparation-incident-title" className="flex items-center gap-2 text-sm font-bold text-theme-text"><AlertTriangle className="h-4 w-4 text-[#8A4B4B]" /> Incidencia de preparación</h3>
            <div className="mt-3 space-y-1 text-xs text-theme-text-muted">
              <p className="font-semibold text-theme-text">NV #{card.nv_folio} · {incidentLine.line.sku || 'Sin SKU'}</p>
              <p>{incidentLine.line.product_name}</p>
              <p>Solicitado: <strong>{incidentLine.line.requested_quantity}</strong> · A despachar: <strong>{incidentLine.quantity}</strong> · Diferencia: <strong>{incidentLine.quantity - incidentLine.line.requested_quantity}</strong></p>
            </div>
            <label className="mt-4 block text-xs font-semibold text-theme-text">Motivo *</label>
            <select value={incidentReason} onChange={event => setIncidentReason(event.target.value)} className="mt-1 w-full rounded border border-[#D1C7BD] bg-white px-2 py-2 text-xs text-theme-text">
              <option value="">Seleccionar motivo</option>
              {PREPARATION_INCIDENT_REASONS.map(reason => <option key={reason} value={reason}>{reasonLabel(reason)}</option>)}
            </select>
            <label className="mt-3 block text-xs font-semibold text-theme-text">Observación {incidentReason === 'OTRO' ? '*' : '(opcional)'}</label>
            <textarea value={incidentObservation} onChange={event => setIncidentObservation(event.target.value)} rows={3} className="mt-1 w-full resize-none rounded border border-[#D1C7BD] bg-white px-2 py-2 text-xs text-theme-text" />
            <div className="mt-4 flex gap-2">
              <button type="button" onClick={() => setIncidentLine(null)} disabled={savingLineId !== null} className="flex-1 rounded border border-[#D1C7BD] px-3 py-2 text-xs font-semibold text-theme-text">Cancelar</button>
              <button type="button" onClick={() => void savePreparationLine(incidentLine.line, incidentLine.quantity, incidentReason, incidentObservation, incidentLine.excluded)} disabled={!incidentReason || (incidentReason === 'OTRO' && !incidentObservation.trim()) || savingLineId !== null} className="flex-1 rounded bg-[#72383D] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{savingLineId ? 'Guardando...' : 'Confirmar incidencia'}</button>
            </div>
          </div>
        </div>
      )}
      <div 
        className="fixed inset-0 bg-[#322D29]/35 backdrop-blur-sm z-50 transition-opacity"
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
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-theme-text-muted">
                <span className="max-w-[420px] truncate font-semibold text-theme-text" title={card.client_name}>{card.client_name}</span>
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
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 border-t border-[#E8DFD5] bg-[#FCFBF9] px-3.5 py-1.5 sm:grid-cols-3 md:grid-cols-5 sm:px-4 xl:gap-x-4 xl:px-5 xl:py-2">
            <HeaderStat label="Preparó" value={preparerName} />
            <HeaderStat label="Vendedor" value={card.seller_name || '—'} />
            <HeaderStat label="Estado" value={statusLabel(card.status)} />
            <HeaderStat label="Unidades" value={`${card.total_quantity} un.`} accent />
            <HeaderStat label="Neto" value={netLabel} accent />
          </div>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden p-2.5 sm:p-3 md:overflow-hidden xl:p-4">
          {commercialAlert && <div className="mb-2.5 flex-none"><PreparationCommercialChangeAlert alert={commercialAlert} /></div>}
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_272px] lg:grid-cols-[minmax(0,1fr)_292px] xl:gap-4 xl:grid-cols-[minmax(0,1fr)_340px] 2xl:grid-cols-[minmax(0,1fr)_360px]">
            <section className="min-w-0 space-y-2.5 md:min-h-0 md:overflow-y-auto md:pr-1 xl:space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-theme-text">
                    <Package className="h-4 w-4 text-[#72383D]" /> Productos
                    <span className="font-extrabold text-[#72383D]">({productCount})</span>
                  </h3>
                  {isPreparation && (
                    <button
                      type="button"
                      onClick={() => void handleRegisterAll()}
                      disabled={isRegisteringAll || isReadOnly || pendingLinesToRegister.length === 0 || Object.keys(savingLineIds).length > 0}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#72383D]/30 bg-[#72383D]/10 px-2.5 py-1 text-xs font-bold text-[#72383D] transition-colors hover:bg-[#72383D] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                      title={pendingLinesToRegister.length === 0 ? 'No hay productos pendientes por registrar' : `Completar y confirmar ${pendingLinesToRegister.length} producto${pendingLinesToRegister.length === 1 ? '' : 's'} pendiente${pendingLinesToRegister.length === 1 ? '' : 's'}`}
                    >
                      {isRegisteringAll ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>
                            Registrando{registerAllProgress ? ` (${registerAllProgress.current}/${registerAllProgress.total})…` : '…'}
                          </span>
                        </>
                      ) : (
                        <>
                          <CheckCheck className="h-3.5 w-3.5" />
                          <span>Registrar todo</span>
                          {pendingLinesToRegister.length > 0 && (
                            <span className="rounded bg-[#72383D]/15 px-1 py-0.2 text-[10px] font-extrabold text-[#72383D]">
                              {pendingLinesToRegister.length}
                            </span>
                          )}
                        </>
                      )}
                    </button>
                  )}
                </div>
                <span className="text-[11px] font-semibold text-theme-text-muted">Neto: <strong className="text-theme-text">{netLabel}</strong></span>
              </div>

              <PreparationCommercialPreparationNote alert={commercialAlert} />

              {isPreparation && (incidentLines.length > 0 || openCommercialIncidentCount > 0) && (
                <div role="status" className="mb-3 flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <p>{PREPARATION_INCIDENTS_AUDIT_BLOCK_MESSAGE}</p>
                </div>
              )}

              <div className="overflow-x-auto rounded-lg border border-[#DDD4CA] bg-white shadow-xs">
                <table className={`w-full border-collapse text-left ${isPreparation ? 'min-w-[600px] xl:min-w-[760px]' : 'min-w-[520px]'}`}>
                  <thead>
                    <tr className="sticky top-0 z-10 border-b border-[#DDD4CA] bg-[#F8F5F1] text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">
                      <th className="w-[78px] px-2 py-1.5 xl:w-[95px] xl:px-3 xl:py-2">SKU</th>
                      <th className="px-2 py-1.5 xl:px-3 xl:py-2">Producto / presentación</th>
                      {isPreparation ? (
                        <>
                          <th className="w-[62px] px-1.5 py-1.5 text-center xl:w-[72px] xl:px-2 xl:py-2">Solicitado</th>
                          <th className="w-[82px] px-1.5 py-1.5 text-center xl:w-[96px] xl:px-2 xl:py-2">A despachar</th>
                          <th className="w-[96px] px-1.5 py-1.5 text-center xl:w-[116px] xl:px-2 xl:py-2">Resultado</th>
                          <th className="w-[68px] px-2 py-1.5 text-center xl:w-[84px] xl:px-3 xl:py-2">Acciones</th>
                        </>
                      ) : (
                        <>
                          <th className="w-[64px] px-2 py-1.5 text-center xl:py-2">Cant.</th>
                          <th className="w-[92px] px-2 py-1.5 text-right xl:w-[100px] xl:px-3 xl:py-2">C/U</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {isLoadingItems ? (
                      <tr><td colSpan={isPreparation ? 6 : 4} className="px-4 py-10 text-center text-xs text-theme-text-muted">Cargando productos…</td></tr>
                    ) : isPreparation && isLoadingPreparationLines && preparationLines.length === 0 ? (
                      <tr><td colSpan={6} className="px-4 py-10 text-center text-xs text-theme-text-muted">Inicializando fotografía de preparación...</td></tr>
                    ) : isPreparation && preparationLinesError && preparationLines.length === 0 ? (
                      <tr><td colSpan={6} className="px-4 py-10 text-center text-xs text-[#8A4B4B]">{preparationLinesError}</td></tr>
                    ) : isPreparation && preparationLines.length === 0 ? (
                      <tr><td colSpan={6} className="px-4 py-10 text-center text-xs text-theme-text-muted">Esta Nota de Venta no tiene líneas de preparación registradas.</td></tr>
                    ) : !isPreparation && items.length === 0 ? (
                      <tr><td colSpan={4} className="px-4 py-10 text-center text-xs text-theme-text-muted">No se encontraron productos en esta Nota de Venta.</td></tr>
                    ) : isPreparation ? (
                      preparationLines.map(line => {
                        const quantity = lineDrafts[line.id] ?? (line.prepared_quantity == null ? '' : String(line.prepared_quantity))
                        const isSavingThisLine = Boolean(savingLineIds[line.id] || savingLineId === line.id)
                        const lineErrorText = lineErrors[line.id]
                        const isConfirmed = line.line_status === 'CONFIRMED' && !line.excluded_from_dispatch
                        return (
                          <Fragment key={line.id}>
                            <tr className={`border-b border-[#E8DFD5] align-middle transition-colors ${
                              line.excluded_from_dispatch
                                ? 'bg-[#F4F0EC] opacity-70'
                                : lineErrorText
                                  ? 'bg-red-50/50'
                                  : isSavingThisLine
                                    ? 'bg-[#F8F5F1]'
                                    : isConfirmed
                                      ? 'bg-emerald-50/20 hover:bg-[#FCFBF9]'
                                      : 'hover:bg-[#FCFBF9]'
                            }`}>
                              <td className="px-2 py-1.5 xl:px-3 xl:py-2"><p className="break-all font-mono text-[11px] font-semibold text-theme-text">{line.sku || '—'}</p></td>
                              <td className="px-2 py-1.5 xl:px-3 xl:py-2">
                                <p className="max-w-[520px] truncate text-xs font-semibold text-theme-text" title={line.product_name}>{line.product_name}</p>
                                {lineErrorText && (
                                  <p className="mt-0.5 flex items-center gap-1 text-[10px] font-medium text-[#8A4B4B]">
                                    <AlertTriangle className="h-3 w-3 shrink-0" /> {lineErrorText}
                                  </p>
                                )}
                              </td>
                              <td className="px-1.5 py-1.5 text-center text-xs font-bold tabular-nums text-theme-text xl:px-2 xl:py-2">{line.requested_quantity}</td>
                              <td className="px-1.5 py-1.5 text-center xl:px-2 xl:py-2">
                                <input
                                  type="number"
                                  min={0}
                                  max={line.requested_quantity}
                                  step="any"
                                  aria-label={`Cantidad a despachar de ${line.product_name}`}
                                  placeholder={line.prepared_quantity == null ? '—' : undefined}
                                  value={quantity}
                                  disabled={savingLineId === line.id || line.excluded_from_dispatch || isReadOnly || isSavingThisLine || isRegisteringAll}
                                  onFocus={() => setLineDrafts(current => ({ ...current, [line.id]: '' }))}
                                  onBlur={() => setLineDrafts(current => {
                                    if (current[line.id]?.trim() !== '') return current
                                    const next = { ...current }
                                    delete next[line.id]
                                    return next
                                  }) as undefined ?? handleLineAutoConfirm(line, undefined, performance.now())}
                                  onChange={event => {
                                    const val = event.target.value
                                    setLineDrafts(current => ({ ...current, [line.id]: val }))
                                    if (lineErrors[line.id]) {
                                      setLineErrors(current => {
                                        const next = { ...current }
                                        delete next[line.id]
                                        return next
                                      })
                                    }
                                  }}
                                  onKeyDown={event => {
                                    if (event.key === 'Enter') {
                                      const t0 = performance.now()
                                      confirmLineInput(line, false, t0)
                                    }
                                  }}
                                  className={`w-16 rounded border px-1.5 py-1 text-center text-xs font-bold tabular-nums text-theme-text placeholder:text-theme-text-muted focus:outline-none focus:ring-1 disabled:bg-[#F0ECE8] disabled:opacity-60 transition-colors xl:w-20 ${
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
                                    <span className={`inline-flex rounded-md border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${lineStateClasses(line)}`}>
                                      {lineStateLabel(line)}
                                    </span>
                                    {line.excluded_from_dispatch && <p className="mt-0.5 text-[9px] text-theme-text-muted">No se despacha</p>}
                                  </>
                                )}
                              </td>
                              <td className="px-2 py-1.5 text-center xl:px-3 xl:py-2">
                                <button
                                  type="button"
                                  disabled={savingLineId === line.id || line.excluded_from_dispatch || isReadOnly || isSavingThisLine || isRegisteringAll}
                                  onClick={() => confirmLineInput(line, true)}
                                  className="rounded border border-[#8A4B4B]/30 bg-[#8A4B4B]/5 px-2 py-1 text-[10px] font-semibold text-[#8A4B4B] hover:bg-[#8A4B4B]/10 disabled:opacity-40 transition-colors"
                                >
                                  Excluir
                                </button>
                              </td>
                            </tr>
                            {line.line_status === 'INCIDENT' && !line.excluded_from_dispatch && (
                              <tr className="border-b border-[#E8DFD5] bg-amber-50/40">
                                <td colSpan={6} className="px-3 py-1.5 text-[10px] text-theme-text">
                                  <span className="inline-flex items-center gap-1 font-semibold text-amber-800"><AlertTriangle className="h-3 w-3" /> Incidencia</span>
                                  <span className="ml-3 text-theme-text-muted">Solicitado {line.requested_quantity} · A despachar {line.prepared_quantity ?? '—'} · Diferencia {(line.prepared_quantity ?? 0) - line.requested_quantity}</span>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        )
                      })
                    ) : (
                      items.map(item => (
                        <tr key={item.detail_id} className="border-b border-[#E8DFD5] align-middle hover:bg-[#FCFBF9]">
                          <td className="px-3 py-2"><p className="break-all font-mono text-[11px] font-semibold text-theme-text">{item.sku || '—'}</p></td>
                          <td className="px-3 py-2"><p className="max-w-[620px] truncate text-xs font-semibold text-theme-text" title={item.product_name}>{item.product_name}</p></td>
                          <td className="px-2 py-2 text-center text-xs font-bold tabular-nums text-theme-text">{item.quantity}</td>
                          <td className="px-3 py-2 text-right text-xs font-semibold tabular-nums text-theme-text">
                            {item.unit_net_value != null ? `$ ${item.unit_net_value.toLocaleString('es-CL')}` : '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {lineError && isPreparation && <p className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-3 py-2 text-xs text-[#8A4B4B]">{lineError}</p>}

              <details className="group rounded-lg border border-[#DDD4CA] bg-white shadow-xs">
                <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2 text-[10px] font-bold uppercase tracking-wider text-[#6B625C] transition-colors hover:bg-[#F8F5F1]">
                  <span className="flex items-center gap-1.5"><Building2 className="h-3.5 w-3.5 text-[#72383D]" /> Datos de despacho y cliente</span>
                  <span className="text-[10px] font-normal text-theme-text-muted transition-transform group-open:rotate-180">▼</span>
                </summary>
                <div className="space-y-3 border-t border-[#DDD4CA]/60 bg-[#FCFBF9] p-3.5">
                  <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
                    <div><p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><Hash className="h-3 w-3" /> RUT</p><p className="font-medium text-theme-text">{clientData?.rut || 'No disponible'}</p></div>
                    <div><p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><Building2 className="h-3 w-3" /> Comuna</p><p className="font-medium text-theme-text">{comuna}</p></div>
                    <div className="col-span-2"><p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><MapPin className="h-3 w-3" /> Dirección</p><p className="font-medium text-theme-text">{card.address_raw || 'Sin dirección registrada'}</p></div>
                    <div><p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Ciudad</p><p className="font-medium text-theme-text">{card.city_raw || 'Sin ciudad'}</p></div>
                    <div><p className="mb-0.5 flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted"><User className="h-3 w-3" /> Vendedor</p><p className="truncate font-medium text-theme-text" title={card.seller_name || ''}>{card.seller_name || 'Sin asignar'}</p></div>
                    <div><p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Fecha emisión</p><p className="font-medium text-theme-text">{dateStr}</p></div>
                    <div><p className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Cantidad total</p><p className="font-medium text-theme-text">{card.total_quantity} unidades</p></div>
                  </div>
                </div>
              </details>

              <details className="group rounded-lg border border-[#DDD4CA] bg-white shadow-xs" onToggle={handleMovementsToggle}>
                <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2 text-[10px] font-bold uppercase tracking-wider text-[#6B625C] transition-colors hover:bg-[#F8F5F1]">
                  <span>Historial de Movimientos ({movementsLoaded ? movements.length : '—'})</span>
                  <span className="text-[10px] font-normal text-theme-text-muted transition-transform group-open:rotate-180">▼</span>
                </summary>
                <div className="max-h-[180px] space-y-2 overflow-y-auto border-t border-[#DDD4CA]/60 bg-[#FCFBF9] p-3 text-xs">
                  {loadingMovements ? (
                    <div className="text-center text-xs text-theme-text-muted">Cargando historial…</div>
                  ) : movements.length === 0 ? (
                    <div className="text-center text-xs text-theme-text-muted">Sin movimientos registrados.</div>
                  ) : (
                    movements.map(m => (
                      <div key={m.id} className="border-b border-[#DDD4CA]/40 pb-2 last:border-0 last:pb-0">
                        <p className="text-xs font-semibold">{m.metadata?.moved_by_name || 'Sistema'}</p>
                        <p className="text-[10px] text-theme-text-muted">{new Date(m.created_at).toLocaleString('es-CL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>
                        <p className="mt-0.5 text-xs"><span className="text-theme-text-muted/70">{m.from_status ? statusLabel(m.from_status) : 'Inicio'}</span><span className="mx-1">→</span><span className="font-bold text-theme-accent">{statusLabel(m.to_status)}</span></p>
                        {m.observation && <p className="mt-1 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] italic text-amber-700">Obs: {m.observation}</p>}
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

                {isPreparation && (
                  <div className="grid grid-cols-3 gap-x-2 gap-y-1 border-t border-[#E8DFD5] pt-2 xl:grid-cols-2 xl:gap-x-3 xl:gap-y-1.5 xl:pt-3">
                    <SideStat label="Líneas" value={operationalLines.length} />
                    <SideStat label="Confirmadas" value={confirmedLines} />
                    <SideStat label="Pendientes" value={pendingLines.length} />
                    <SideStat label="Incidencias" value={incidentLines.length} />
                    <SideStat label="Solicitadas" value={requestedUnits} />
                    <SideStat label="Preparadas" value={preparedUnits} />
                  </div>
                )}

                {isPreparation && (isReadOnly || showClaimPreparation || showTakeoverPreparation) && (
                  <div className="rounded-md border border-amber-300/70 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
                    <p className="flex items-center gap-1 font-bold"><LockKeyhole className="h-3.5 w-3.5 shrink-0" /> {card.locked_by_user_id ? `En preparación por ${lockOwnerName}` : 'Sin responsable asignado'}</p>
                    <p className="mt-0.5 text-[10px] text-amber-900/75">{isReadOnly ? 'Modo sólo lectura.' : 'Tienes el control exclusivo.'}</p>
                    {(showClaimPreparation || showTakeoverPreparation) && (
                      <button type="button" onClick={() => void handleTakePreparation()} disabled={isTakingPreparation} className="mt-1.5 w-full rounded bg-[#72383D] px-2 py-1.5 text-[10px] font-bold text-white hover:bg-[#612F34] disabled:opacity-50">
                        {isTakingPreparation ? 'Tomando…' : 'Tomar preparación'}
                      </button>
                    )}
                  </div>
                )}

                {isPreparation && canSyncCard && (isBlockedForSync || isSyncingCard || Boolean(externalCardSyncFeedback)) && onSyncCard && (
                  <div className="rounded-md border border-[#72383D]/25 bg-[#FBF7F4] px-2.5 py-2">
                    <p className="text-[10px] font-bold uppercase tracking-wide text-[#72383D]">
                      Sincronización puntual Bsale
                    </p>
                    <p className="mt-0.5 text-[10px] leading-snug text-[#6B625C]">
                      Sincroniza esta Nota de Venta desde Bsale y avanza a Auditoría solo si queda completamente conciliada.
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleManualCardSync()}
                      disabled={isSyncingCard || isMoving}
                      aria-busy={isSyncingCard}
                      className={`mt-2 flex w-full items-center justify-center gap-1.5 rounded border px-2.5 py-1.5 text-[11px] font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                        cardSyncPhase === 'WAITING'
                          ? 'border-amber-400/60 bg-amber-50 text-amber-800'
                          : 'border-[#72383D]/35 bg-white text-[#72383D] hover:bg-[#F5EDE9]'
                      }`}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${cardSyncPhase === 'WAITING' ? 'animate-pulse' : isSyncingCard ? 'animate-spin' : ''}`} />
                      {cardSyncPhase === 'WAITING' ? 'En espera…' : isSyncingCard ? 'Sincronizando…' : 'Sincronizar'}
                    </button>
                    {(() => {
                      const effectiveFeedback = externalCardSyncFeedback
                        ?? cardSyncFeedback
                        ?? (cardSyncPhase === 'WAITING'
                          ? { tone: 'warning' as const, message: 'Solicitud en espera en la cola de sincronización; se ejecutará automáticamente.' }
                          : null)
                      if (!effectiveFeedback) return null
                      return (
                        <p
                          role={effectiveFeedback.tone === 'error' ? 'alert' : 'status'}
                          className={`mt-2 text-[10px] font-medium leading-snug ${
                            effectiveFeedback.tone === 'success'
                              ? 'text-emerald-800'
                              : effectiveFeedback.tone === 'warning'
                                ? 'text-amber-900'
                                : 'text-red-800'
                          }`}
                        >
                          {effectiveFeedback.message}
                        </p>
                      )
                    })()}
                  </div>
                )}

                {isPreparation && commercialAlert?.status === 'CHANGED' && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2">
                    <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-red-950">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Revisión comercial pendiente
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleCommercialAcceptance()}
                      disabled={isAcceptingCommercialChanges || isReadOnly || !commercialAlert.currentFingerprint}
                      className="mt-2 flex w-full items-center justify-center gap-1.5 rounded bg-[#72383D] px-2.5 py-2 text-[11px] font-bold text-white transition-colors hover:bg-[#612F34] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isAcceptingCommercialChanges ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                      {isAcceptingCommercialChanges ? 'Aceptando cambios…' : 'Aceptar cambios'}
                    </button>
                    {isReadOnly && <p className="mt-1 text-[10px] text-red-900/70">Debes tener el bloqueo de la preparación para aceptar.</p>}
                    {commercialAcceptanceError && <p role="alert" className="mt-2 text-[10px] font-medium text-red-900">{commercialAcceptanceError}</p>}
                  </div>
                )}

                {printError && <p className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2 py-1.5 text-[10px] text-[#8A4B4B]">{printError}</p>}
                {moveError && !pendingMoveAction && <p className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-2 py-1.5 text-[10px] text-[#8A4B4B]">{moveError}</p>}

                <div className="border-t border-[#E8DFD5] pt-3">
                  {pendingMoveAction ? (
                    <div className="space-y-2">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-theme-text">Observación requerida: <span className="text-[#72383D]">{pendingMoveAction.label}</span></p>
                      <textarea
                        className="w-full resize-none rounded border border-[#DDD4CA] bg-white p-2 text-xs text-theme-text focus:border-[#72383D] focus:outline-none focus:ring-1 focus:ring-[#72383D]/20"
                        placeholder="Indica el motivo de este cambio…"
                        rows={3}
                        value={observation}
                        onChange={e => setObservation(e.target.value)}
                      />
                      {moveError && <p className="text-[10px] text-red-500">{moveError}</p>}
                      <div className="flex gap-2">
                        <button disabled={isMoving || observation.trim() === ''} onClick={() => executeMove(pendingMoveAction.toStatus, observation)} className="flex-1 rounded bg-[#72383D] px-2 py-1.5 text-[10px] font-bold text-white hover:bg-[#612F34] disabled:opacity-50">{isMoving ? 'Guardando…' : 'Confirmar'}</button>
                        <button onClick={() => setPendingMoveAction(null)} className="flex-1 rounded border border-[#DDD4CA] bg-white px-2 py-1.5 text-[10px] font-semibold text-[#322D29]/75 hover:bg-[#F5F0EA]">Cancelar</button>
                      </div>
                    </div>
                  ) : card.status === 'PENDING_ROUTE_PREP' ? (
                    <div className="space-y-2">
                      <button onClick={() => void handlePrintAndPrepare()} disabled={!canPrint || isPrinting || isMoving} className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#72383D] px-3 py-2 text-xs font-bold uppercase tracking-wider text-white shadow-xs transition-colors hover:bg-[#612F34] disabled:opacity-50">
                        <Printer className="h-4 w-4" /> {isPrinting ? 'Generando documento…' : 'Imprimir y preparar'}
                      </button>
                      <button onClick={() => handleMove('IN_PREPARATION', MOVEMENT_RULES.PENDING_ROUTE_PREP.IN_PREPARATION.backward, MOVEMENT_RULES.PENDING_ROUTE_PREP.IN_PREPARATION.label)} disabled={isMoving} className="w-full rounded-lg border border-[#D1C7BD] bg-white px-3 py-2 text-xs font-semibold text-[#322D29]/80 shadow-xs transition-colors hover:bg-[#F5F0EA] disabled:opacity-50">
                        {MOVEMENT_RULES.PENDING_ROUTE_PREP.IN_PREPARATION.label}
                      </button>
                      <button onClick={handlePrintOnly} disabled={!canPrint || isPrinting} className="flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-[#322D29]/65 transition-colors hover:bg-black/5 hover:text-[#322D29] disabled:opacity-50">
                        <Printer className="h-3.5 w-3.5" /> Imprimir sin cambiar estado
                      </button>
                    </div>
                  ) : card.status === 'IN_PREPARATION' ? (
                    <div className="space-y-2">
                      <button
                        onClick={() => handleMove('IN_AUDIT', MOVEMENT_RULES.IN_PREPARATION.IN_AUDIT.backward, MOVEMENT_RULES.IN_PREPARATION.IN_AUDIT.label)}
                        disabled={isMoving || isReadOnly || !auditEligibility.canSendToAudit}
                        title={auditEligibility.message ?? undefined}
                        className="w-full rounded-lg bg-purple-600 px-3 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {MOVEMENT_RULES.IN_PREPARATION.IN_AUDIT.label}
                      </button>
                      {!auditEligibility.canSendToAudit && auditEligibility.message && (
                        <p className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-snug text-amber-900">
                          {auditEligibility.message}
                        </p>
                      )}
                      <button onClick={() => handleMove('PENDING_ROUTE_PREP', MOVEMENT_RULES.IN_PREPARATION.PENDING_ROUTE_PREP.backward, MOVEMENT_RULES.IN_PREPARATION.PENDING_ROUTE_PREP.label)} disabled={isMoving || isReadOnly} className="w-full rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 shadow-xs transition-colors hover:bg-amber-100 disabled:opacity-50">
                        {MOVEMENT_RULES.IN_PREPARATION.PENDING_ROUTE_PREP.label}
                      </button>
                      <button onClick={handlePrintOnly} disabled={!canPrint || isPrinting} className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#D1C7BD] bg-white px-3 py-2 text-xs font-semibold text-[#322D29]/80 shadow-xs transition-colors hover:bg-[#F5F0EA] disabled:opacity-50">
                        <Printer className="h-3.5 w-3.5" /> Imprimir
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            </aside>
          </div>
        </div>

        <div className="flex flex-none justify-end border-t border-[#D1C7BD] bg-white px-4 py-2 xl:px-5 xl:py-3">
          <button type="button" onClick={onClose} className="rounded-lg border border-[#DDD4CA] bg-white px-4 py-1.5 text-xs font-semibold text-[#322D29]/80 hover:bg-[#F5F0EA] xl:py-2">
            Cerrar detalle
          </button>
        </div>

      </div>
    </>
  )
}
