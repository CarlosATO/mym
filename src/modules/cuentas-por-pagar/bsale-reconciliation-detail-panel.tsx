'use client'

import { resolveUndocumentedHistoricalCreditClp } from './historical-credit-display'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Calendar,
  CalendarDays,
  CheckCircle2,
  FileText,
  FolderOpen,
  Loader2,
  Lock,
  Pencil,
  ReceiptText,
  Wallet,
  X,
} from 'lucide-react'
import {
  cancelCxpPaymentScheduleById,
  getCxpBsaleDocumentSignedUrl,
  getCxpWarehouseReceiptDocuments,
  getCxpWarehouseReceiptDocumentSignedUrl,
  recognizeBsaleServiceInvoice,
  reopenInvoiceValidation,
  reverseInvoicePayment,
  setInvoiceDueDate,
} from '@/app/actions/cuentas-por-pagar'
import type { PurchaseOrderInvoiceDocument } from '@/app/actions/adquisiciones/purchase-orders'
import { formatCivilDate } from '@/lib/datetime'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import { PurchaseOrderInvoiceViewerModal } from '@/modules/adquisiciones/ordenes-compra/purchase-order-invoice-viewer-modal'
import type { ReconciledInvoiceEntry } from './bsale-bodega-reconciliation'
import { buildAssociatedDocumentsForEntry } from './associated-documents-model'
import { AssociatedDocumentsModal } from './associated-documents-modal'
import { buildCxpCacheScope, fetchWarehouseDocsCached } from './cxp-cache'
import {
  resolveEffectiveOperableBalanceClp,
  resolvePaymentScheduleInfo,
  type InvoiceFinancialStatusOverlay,
  type ResolvedPaymentScheduleInfo,
} from './bsale-financial-balance-resolver'
import {
  ObligationScheduleModal,
  ScheduleTimingBadge,
} from './payment-schedule-modals'
import { DueDateEditModal } from './due-date-edit-modal'
import { RecognizeDebtModal } from './recognize-debt-modal'
import {
  resolveOperationIdForAttempt,
  type OperationAttemptTracker,
} from './financial-detail-model'
import {
  buildDocumentaryAlertsForEntry,
  codeSiiShortLabel,
  resolveFinancialAccreditationBadge,
  resolveMonetaryReconciliationBadge,
  resolvePhysicalReceptionBadge,
  type BsaleBadgeTone,
} from './bsale-reconciliation-view-model'
import { InvoicePaymentForm } from './invoice-payment-form'
import {
  CollapsibleDetailSection,
  PaymentHistoryList,
} from './detail-panel-sections'
import { QuickSupplierModal } from './quick-supplier-modal'
import { formatClp, formatRut } from './validation-rules'

function createClientOperationUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

interface BsaleReconciliationDetailPanelProps {
  entry: ReconciledInvoiceEntry | null
  financial?: InvoiceFinancialStatusOverlay | null
  onClose: () => void
  onFinancialUpdated?: () => void
  onDirectExpensePaymentUpdated?: (invoiceId: string) => void
  onScheduleUpdated?: (
    reconciliationKey: string,
    next: ResolvedPaymentScheduleInfo,
  ) => void
  onDueDateUpdated?: (
    reconciliationKey: string,
    next: {
      dueDateInfo: InvoiceFinancialStatusOverlay['dueDateInfo']
      cxpInvoiceId: string | null
    },
  ) => void
}

type ViewerMode =
  | {
      kind: 'BSALE_PDF'
      bsaleDocumentId: number
      correlative: string
      supplierName: string
      documents: PurchaseOrderInvoiceDocument[]
      initialDocumentId?: string
    }
  | {
      kind: 'BODEGA_RECEIPTS'
      receiptIds: string[]
      correlative: string
      supplierName: string
      documents: PurchaseOrderInvoiceDocument[]
      initialDocumentId?: string
    }

function badgeClasses(tone: BsaleBadgeTone): string {
  switch (tone) {
    case 'emerald':
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
    case 'amber':
      return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
    case 'sky':
      return 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
    case 'red':
      return 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
    default:
      return 'border-theme-border bg-theme-bg text-theme-text-muted'
  }
}

function StripMetric({
  label,
  value,
  subtext,
  tone = 'default',
  action,
}: {
  label: string
  value: string
  subtext: string | null
  tone?: 'default' | 'match' | 'difference' | 'muted'
  action?: ReactNode
}) {
  return (
    <div className="min-w-0 px-3 py-2">
      <p className="truncate text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
        {label}
      </p>
      <div className="flex items-center gap-1.5 min-w-0">
        <p
          className={cn(
            'truncate text-sm font-bold tabular-nums',
            tone === 'match' && 'text-emerald-700 dark:text-emerald-300',
            tone === 'difference' && 'text-amber-700 dark:text-amber-300',
            tone === 'muted' && 'text-theme-text-muted',
            tone === 'default' && 'text-theme-text',
          )}
          title={value}
        >
          {value}
        </p>
        {action}
      </div>
      {subtext && (
        <p
          className="truncate text-[10.5px] leading-tight text-theme-text-muted"
          title={subtext}
        >
          {subtext}
        </p>
      )}
    </div>
  )
}

function CompactMeta({
  label,
  value,
  mono = false,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <div className="min-w-0">
      <p className="truncate text-[9.5px] font-bold uppercase tracking-wider text-theme-text-muted">
        {label}
      </p>
      <p
        className={cn(
          'truncate text-[11.5px] font-semibold text-theme-text',
          mono && 'font-mono',
        )}
        title={value}
      >
        {value}
      </p>
    </div>
  )
}

function BsaleReconciliationDetailPanelContent({
  entry,
  financial,
  cacheScope,
  onClose,
  onFinancialUpdated,
  onDirectExpensePaymentUpdated,
  onScheduleUpdated,
  onDueDateUpdated,
}: {
  entry: ReconciledInvoiceEntry
  financial?: InvoiceFinancialStatusOverlay | null
  cacheScope?: string
  onClose: () => void
  onFinancialUpdated?: () => void
  onDirectExpensePaymentUpdated?: (invoiceId: string) => void
  onScheduleUpdated?: (
    reconciliationKey: string,
    next: ResolvedPaymentScheduleInfo,
  ) => void
  onDueDateUpdated?: (
    reconciliationKey: string,
    next: {
      dueDateInfo: InvoiceFinancialStatusOverlay['dueDateInfo']
      cxpInvoiceId: string | null
    },
  ) => void
}) {
  const effectiveCacheScope = useMemo(
    () => cacheScope || buildCxpCacheScope({ companyId: entry.companyId }),
    [cacheScope, entry.companyId],
  )
  const router = useRouter()
  const [viewer, setViewer] = useState<ViewerMode | null>(null)
  const [showAssociatedDocs, setShowAssociatedDocs] = useState(false)
  const [loadingBodegaDocs, setLoadingBodegaDocs] = useState(false)
  const [docError, setDocError] = useState<string | null>(null)
  const [isDueDateModalOpen, setIsDueDateModalOpen] = useState(false)
  const [dueDateDraft, setDueDateDraft] = useState(
    financial?.dueDateInfo.dueDate ??
      financial?.dueDateInfo.suggestedDueDate ??
      '',
  )
  const [savingDueDate, setSavingDueDate] = useState(false)
  const [dueDateFeedback, setDueDateFeedback] = useState<{
    tone: 'emerald' | 'red'
    message: string
  } | null>(null)

  // Parte 1: Anulación auditada e inmutable de pagos registrados
  const [localFinancial, setLocalFinancial] =
    useState<InvoiceFinancialStatusOverlay | null>(financial ?? null)
  const [reversingPaymentId, setReversingPaymentId] = useState<string | null>(
    null,
  )
  const [reversalReason, setReversalReason] = useState('')
  const [reversalError, setReversalError] = useState<string | null>(null)
  const [reversalNotice, setReversalNotice] = useState<string | null>(null)
  const [isSubmittingReversal, setIsSubmittingReversal] = useState(false)
  const reversalAttemptRef = useRef<OperationAttemptTracker | null>(null)
  const [isScheduleModalOpen, setIsScheduleModalOpen] = useState(false)
  const [isRecognizeDebtModalOpen, setIsRecognizeDebtModalOpen] =
    useState(false)
  const [cancellingScheduleId, setCancellingScheduleId] = useState<string | null>(
    null,
  )
  const [scheduleFeedback, setScheduleFeedback] = useState<{
    tone: 'emerald' | 'red'
    message: string
  } | null>(null)
  const [showServiceForm, setShowServiceForm] = useState(false)
  const [serviceDescription, setServiceDescription] = useState('')
  const [serviceDueDate, setServiceDueDate] = useState(
    financial?.dueDateInfo.dueDate ??
      financial?.dueDateInfo.suggestedDueDate ??
      '',
  )
  const [confirmServiceDelivered, setConfirmServiceDelivered] = useState(false)
  const [confirmUnpaid, setConfirmUnpaid] = useState(false)
  const [isRecognizingService, setIsRecognizingService] = useState(false)
  const [serviceError, setServiceError] = useState<string | null>(null)
  const [serviceSupplierMissing, setServiceSupplierMissing] = useState(false)
  const [quickSupplierOpen, setQuickSupplierOpen] = useState(false)
  const serviceRecognitionInFlightRef = useRef(false)

  const handlePaymentRegistered = useCallback(
    ({
      invoiceId: resolvedId,
      payment,
      balance,
    }: {
      invoiceId: string
      payment: NonNullable<
        InvoiceFinancialStatusOverlay['financialBalance']['paymentsHistory'][number]
      >
      balance: {
        total_amount?: number | null
        credit_note_amount_clp?: number | null
        debit_note_amount_clp?: number | null
        initial_balance?: number | null
        prior_paid_amount?: number | null
        module_paid_amount?: number | null
        total_paid_amount?: number | null
        current_balance?: number | null
        is_fully_paid?: boolean
        can_register_payment?: boolean
      }
    }) => {
      setLocalFinancial(prev => {
        if (!prev) return prev
        const prevHistory = prev.financialBalance.paymentsHistory
        const nextHistory = prevHistory.some(p => p.id === payment.id)
          ? prevHistory
          : [payment, ...prevHistory]
        const totalClp = Math.round(
          Number(balance.total_amount ?? prev.financialBalance.accreditedTotalAmountClp ?? 0),
        )
        const ncClp = Math.round(
          Number(balance.credit_note_amount_clp ?? prev.financialBalance.creditNoteAmountClp ?? 0),
        )
        const ndClp = Math.round(
          Number(balance.debit_note_amount_clp ?? prev.financialBalance.debitNoteAmountClp ?? 0),
        )
        const currentClp = Math.round(Number(balance.current_balance ?? 0))
        const totalPaidClp = Math.round(Number(balance.total_paid_amount ?? 0))
        const priorPaidClp = Math.round(Number(balance.prior_paid_amount ?? 0))
        const modulePaidClp = Math.round(Number(balance.module_paid_amount ?? 0))
        const initialClp = Math.round(Number(balance.initial_balance ?? totalClp - ncClp + ndClp))
        const isFullyPaid = Boolean(balance.is_fully_paid) || currentClp === 0
        const activeCount = nextHistory.filter(p => !p.is_reversed).length
        const reversedCount = nextHistory.filter(p => p.is_reversed).length

        return {
          ...prev,
          isIncorporatedInCxp: true,
          cxpInvoiceId: resolvedId,
          cxpValidationStatus: 'VALIDATED',
          financialBalance: {
            ...prev.financialBalance,
            accreditationStatus: isFullyPaid
              ? 'ACCREDITED_PAID'
              : totalPaidClp > 0
                ? 'ACCREDITED_PARTIAL_BALANCE'
                : 'ACCREDITED_OPEN_BALANCE',
            accreditationLabel: isFullyPaid
              ? 'Pagada · Saldo $0'
              : totalPaidClp > 0
                ? 'Saldo con abonos'
                : 'Saldo acreditado',
            accreditationDetail: isFullyPaid
              ? `${activeCount} pago(s) registrado(s)`
              : `Validada · Pagado ${formatClp(totalPaidClp)}`,
            isBalanceAccredited: true,
            accreditedTotalAmountClp: totalClp,
            creditNoteAmountClp: ncClp,
            debitNoteAmountClp: ndClp,
            initialBalanceClp: initialClp,
            priorPaidAmountClp: priorPaidClp,
            modulePaidAmountClp: modulePaidClp,
            totalPaidAmountClp: totalPaidClp,
            currentBalanceClp: currentClp,
            isFullyPaid,
            activePaymentsCount: activeCount,
            reversedPaymentsCount: reversedCount,
            paymentsHistory: nextHistory,
          },
          paymentBlock: {
            ...prev.paymentBlock,
            isBlocked: isFullyPaid,
            canRegisterPayment: !isFullyPaid && Boolean(balance.can_register_payment ?? true),
            primaryReasonCode: isFullyPaid ? 'ALREADY_FULLY_PAID' : 'NONE',
            primaryReasonLabel: isFullyPaid
              ? 'Factura pagada (Saldo $0)'
              : 'Habilitada para registro de pagos',
          },
          effectivePaymentDate: isFullyPaid ? payment.payment_date : prev.effectivePaymentDate,
        }
      })
      if (entry.directExpense && onDirectExpensePaymentUpdated) {
        onDirectExpensePaymentUpdated(resolvedId)
      } else {
        onFinancialUpdated?.()
        router.refresh()
      }
    },
    [
      entry.directExpense,
      onDirectExpensePaymentUpdated,
      onFinancialUpdated,
      router,
    ],
  )

  // Parte 2: Reapertura administrativa auditada de validación (independiente de la anulación de pagos)
  const [isReopeningValidation, setIsReopeningValidation] = useState(false)
  const [reopenReason, setReopenReason] = useState('')
  const [reopenError, setReopenError] = useState<string | null>(null)
  const [reopenNotice, setReopenNotice] = useState<string | null>(null)
  const [isSubmittingReopen, setIsSubmittingReopen] = useState(false)
  const reopenAttemptRef = useRef<OperationAttemptTracker | null>(null)

  const effectiveFinancial = localFinancial ?? financial ?? null

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !viewer) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, viewer])

  const monetaryBadge = useMemo(
    () => resolveMonetaryReconciliationBadge(entry),
    [entry],
  )
  const receptionBadge = useMemo(
    () => resolvePhysicalReceptionBadge(entry),
    [entry],
  )
  const financialBadge = useMemo(
    () => resolveFinancialAccreditationBadge(effectiveFinancial ?? undefined),
    [effectiveFinancial],
  )
  const alerts = useMemo(
    () => buildDocumentaryAlertsForEntry(entry),
    [entry],
  )

  const isEligibleForServiceRecognition = useMemo(() => {
    if (entry.bsaleDocumentId === null) return false
    if (entry.codeSii !== '33' && entry.codeSii !== '34') return false
    if (entry.receptionStatus !== 'NO_RECEIPT') return false
    if (entry.receiptCount > 0) return false
    if (effectiveFinancial?.cxpInvoiceId) return false
    if (effectiveFinancial?.financialBalance.isBalanceAccredited) return false
    const status = effectiveFinancial?.financialBalance.accreditationStatus
    if (
      status === 'HISTORICAL_EXCEL_PENDING' ||
      status === 'HISTORICAL_EXCEL_PAID'
    ) {
      return false
    }
    if ((effectiveFinancial?.financialBalance.paymentsHistory.length ?? 0) > 0) {
      return false
    }
    if ((entry.monetary.siiTotalAmountClp ?? 0) <= 0) return false
    if (!entry.siiStatus || entry.siiStatus.length === 0) return false
    const normalizedStatuses = entry.siiStatus.map(s => s.trim().toUpperCase())
    if (
      !normalizedStatuses.includes('ERM') ||
      !normalizedStatuses.every(s => s === 'ERM' || s === 'ACD')
    ) {
      return false
    }
    return true
  }, [entry, effectiveFinancial])

  const handleOpenServiceForm = useCallback(() => {
    setServiceDescription('')
    setServiceDueDate(
      effectiveFinancial?.dueDateInfo.dueDate ??
        effectiveFinancial?.dueDateInfo.suggestedDueDate ??
        '',
    )
    setConfirmServiceDelivered(false)
    setConfirmUnpaid(false)
    setServiceError(null)
    setServiceSupplierMissing(false)
    setShowServiceForm(true)
  }, [effectiveFinancial])

  const handleCancelServiceForm = useCallback(() => {
    if (isRecognizingService) return
    setShowServiceForm(false)
    setServiceError(null)
    setServiceSupplierMissing(false)
  }, [isRecognizingService])

  const handleSubmitServiceRecognition = useCallback(async () => {
    if (
      isRecognizingService ||
      serviceRecognitionInFlightRef.current ||
      entry.bsaleDocumentId === null
    ) {
      return
    }
    const trimmedDesc = serviceDescription.trim()
    if (trimmedDesc.length < 3 || trimmedDesc.length > 500) {
      setServiceError(
        'Ingresa una descripción breve del servicio (entre 3 y 500 caracteres).',
      )
      return
    }
    if (!serviceDueDate) {
      setServiceError('Ingresa la fecha de vencimiento.')
      return
    }
    if (!confirmServiceDelivered || !confirmUnpaid) {
      setServiceError(
        'Debes confirmar que el servicio fue prestado y que el monto reconocido está pendiente de pago.',
      )
      return
    }

    serviceRecognitionInFlightRef.current = true
    setIsRecognizingService(true)
    setServiceError(null)
    setServiceSupplierMissing(false)

    try {
      const result = await recognizeBsaleServiceInvoice({
        bsaleDocumentId: entry.bsaleDocumentId,
        serviceDescription: trimmedDesc,
        dueDate: serviceDueDate,
        confirmServiceDelivered,
        confirmUnpaid,
      })

      if (!result.ok) {
        setServiceError(result.error)
        if (result.code === 'SUPPLIER_NOT_FOUND') {
          setServiceSupplierMissing(true)
          setQuickSupplierOpen(true)
        }
        return
      }

      const { invoiceId: resolvedId, dueDate: resolvedDueDate, balance } =
        result.data
      setDueDateDraft(resolvedDueDate)
      setShowServiceForm(false)
      setLocalFinancial(prev => {
        if (!prev) return prev
        const totalClp = Math.round(
          Number(balance.total_amount ?? entry.monetary.siiTotalAmountClp ?? 0),
        )
        const ncClp = Math.round(Number(balance.credit_note_amount_clp ?? 0))
        const ndClp = Math.round(Number(balance.debit_note_amount_clp ?? 0))
        const currentClp = Math.round(
          Number(balance.current_balance ?? Math.max(totalClp - ncClp + ndClp, 0)),
        )
        const initialClp = Math.round(
          Number(balance.initial_balance ?? Math.max(totalClp - ncClp + ndClp, 0)),
        )
        const totalPaidClp = Math.round(Number(balance.total_paid_amount ?? 0))
        const isFullyPaid = Boolean(balance.is_fully_paid) || currentClp === 0
        return {
          ...prev,
          cxpInvoiceId: resolvedId,
          cxpValidationStatus: 'VALIDATED',
          dueDateInfo: {
            ...prev.dueDateInfo,
            dueDate: resolvedDueDate,
            source: 'SAVED',
            canEditDueDate: true,
          },
          financialBalance: {
            ...prev.financialBalance,
            accreditationStatus: isFullyPaid
              ? 'ACCREDITED_PAID'
              : totalPaidClp > 0
                ? 'ACCREDITED_PARTIAL_BALANCE'
                : 'ACCREDITED_OPEN_BALANCE',
            accreditationLabel: isFullyPaid
              ? 'Pagada · Saldo $0'
              : totalPaidClp > 0
                ? 'Saldo con abonos'
                : 'Saldo acreditado',
            accreditationDetail: 'Servicio reconocido desde Bsale · Validada',
            isBalanceAccredited: true,
            accreditedTotalAmountClp: totalClp,
            creditNoteAmountClp: ncClp,
            debitNoteAmountClp: ndClp,
            initialBalanceClp: initialClp,
            priorPaidAmountClp: Math.round(
              Number(balance.prior_paid_amount ?? 0),
            ),
            modulePaidAmountClp: Math.round(
              Number(balance.module_paid_amount ?? 0),
            ),
            totalPaidAmountClp: totalPaidClp,
            currentBalanceClp: currentClp,
            isFullyPaid,
            canRegisterPayment: Boolean(balance.can_register_payment ?? !isFullyPaid),
          },
        }
      })
      onFinancialUpdated?.()
      router.refresh()
    } catch (err) {
      setServiceError(
        err instanceof Error
          ? err.message
          : 'No se pudo reconocer la factura de servicio.',
      )
    } finally {
      serviceRecognitionInFlightRef.current = false
      setIsRecognizingService(false)
    }
  }, [
    confirmServiceDelivered,
    confirmUnpaid,
    entry.bsaleDocumentId,
    entry.monetary.siiTotalAmountClp,
    isRecognizingService,
    onFinancialUpdated,
    router,
    serviceDescription,
    serviceDueDate,
  ])

  const handleStartReversal = useCallback((paymentId: string) => {
    setReversingPaymentId(paymentId)
    setReversalReason('')
    setReversalError(null)
    setReversalNotice(null)
  }, [])

  const handleCancelReversal = useCallback(() => {
    if (isSubmittingReversal) return
    setReversingPaymentId(null)
    setReversalReason('')
    setReversalError(null)
  }, [isSubmittingReversal])

  const handleConfirmReversal = useCallback(
    async (paymentId: string) => {
      if (isSubmittingReversal) return
      const trimmedReason = reversalReason.trim()
      if (trimmedReason.length < 3 || trimmedReason.length > 500) {
        setReversalError(
          'Ingrese un motivo de anulación de entre 3 y 500 caracteres.',
        )
        return
      }

      setReversalError(null)
      setReversalNotice(null)
      const signature = `${paymentId}|${trimmedReason}`
      const tracker = resolveOperationIdForAttempt(
        reversalAttemptRef.current,
        signature,
        createClientOperationUuid,
      )
      reversalAttemptRef.current = tracker

      setIsSubmittingReversal(true)
      try {
        const result = await reverseInvoicePayment({
          paymentId,
          operationId: tracker.operationId,
          reason: trimmedReason,
        })

        if (!result.ok) {
          setReversalError(result.error)
          if (!result.uncertainOutcome) {
            reversalAttemptRef.current = null
          }
          return
        }

        reversalAttemptRef.current = null
        setReversingPaymentId(null)
        setReversalReason('')
        setReversalError(null)

        if (effectiveFinancial) {
          const nextTotalPaid = Math.round(
            Number(result.balance.total_paid_amount ?? 0),
          )
          const nextCurrentBalance = Math.round(
            Number(result.balance.current_balance ?? 0),
          )
          const nextIsFullyPaid = Boolean(result.balance.is_fully_paid)
          const nextActiveCount = Number(result.balance.payment_count ?? 0)
          const nextReversedCount = Number(
            result.balance.reversed_payment_count ?? 0,
          )
          const nextReversedAmount = Math.round(
            Number(result.balance.reversed_amount ?? 0),
          )
          const nextStatus = nextIsFullyPaid
            ? 'ACCREDITED_PAID'
            : nextTotalPaid > 0
              ? 'ACCREDITED_PARTIAL_BALANCE'
              : 'ACCREDITED_OPEN_BALANCE'
          const nextLabel = nextIsFullyPaid
            ? 'Pagada · Saldo $0'
            : nextTotalPaid > 0
              ? 'Saldo con abonos'
              : 'Saldo acreditado'
          const nextDetail = nextIsFullyPaid
            ? `${nextActiveCount} pago(s) registrado(s)`
            : nextTotalPaid > 0
              ? `Abonado ${formatClp(nextTotalPaid)}`
              : `${nextReversedCount} pago(s) anulado(s) · Saldo disponible`

          setLocalFinancial({
            ...effectiveFinancial,
            financialBalance: {
              ...effectiveFinancial.financialBalance,
              accreditationStatus: nextStatus,
              accreditationLabel: nextLabel,
              accreditationDetail: nextDetail,
              modulePaidAmountClp: Math.round(
                Number(result.balance.module_paid_amount ?? 0),
              ),
              totalPaidAmountClp: nextTotalPaid,
              currentBalanceClp: nextCurrentBalance,
              isFullyPaid: nextIsFullyPaid,
              activePaymentsCount: nextActiveCount,
              reversedPaymentsCount: nextReversedCount,
              reversedAmountClp: nextReversedAmount,
              paymentsHistory:
                effectiveFinancial.financialBalance.paymentsHistory.map(item =>
                  item.id === result.payment.id ? result.payment : item,
                ),
            },
          })
        }

        setReversalNotice(
          result.idempotentReplay
            ? 'La anulación del pago ya se encontraba registrada.'
            : `Pago de ${formatClp(result.payment.amount)} anulado con trazabilidad. El saldo pendiente volvió a ${formatClp(result.balance.current_balance)}.`,
        )
        router.refresh()
      } catch {
        setReversalError(
          'Error de conexión al anular el pago. Puede reintentar conservando la misma operación.',
        )
      } finally {
        setIsSubmittingReversal(false)
      }
    },
    [effectiveFinancial, isSubmittingReversal, reversalReason, router],
  )

  const handleStartReopenValidation = useCallback(() => {
    setIsReopeningValidation(true)
    setReopenReason('')
    setReopenError(null)
    setReopenNotice(null)
  }, [])

  const handleCancelReopenValidation = useCallback(() => {
    if (isSubmittingReopen) return
    setIsReopeningValidation(false)
    setReopenReason('')
    setReopenError(null)
  }, [isSubmittingReopen])

  const handleConfirmReopenValidation = useCallback(async () => {
    const targetInvoiceId = effectiveFinancial?.cxpInvoiceId
    if (!targetInvoiceId || isSubmittingReopen) return

    if ((effectiveFinancial?.financialBalance.activePaymentsCount ?? 0) > 0) {
      setReopenError(
        'No se puede reabrir la validación mientras existan pagos activos vigentes. Anule primero los pagos activos.',
      )
      return
    }

    const trimmedReason = reopenReason.trim()
    if (trimmedReason.length < 3 || trimmedReason.length > 500) {
      setReopenError(
        'Ingrese un motivo obligatorio de entre 3 y 500 caracteres para reabrir la validación.',
      )
      return
    }

    setReopenError(null)
    setReopenNotice(null)
    const signature = `reopen|${targetInvoiceId}|${trimmedReason}`
    const tracker = resolveOperationIdForAttempt(
      reopenAttemptRef.current,
      signature,
      createClientOperationUuid,
    )
    reopenAttemptRef.current = tracker

    setIsSubmittingReopen(true)
    try {
      const result = await reopenInvoiceValidation({
        invoiceId: targetInvoiceId,
        operationId: tracker.operationId,
        reason: trimmedReason,
      })

      if (!result.ok) {
        setReopenError(result.error)
        if (!result.uncertainOutcome) {
          reopenAttemptRef.current = null
        }
        return
      }

      reopenAttemptRef.current = null
      setIsReopeningValidation(false)
      setReopenReason('')
      setReopenError(null)

      if (effectiveFinancial) {
        const preservedReversedCount = Number(
          result.balance.reversed_payment_count ??
            effectiveFinancial.financialBalance.reversedPaymentsCount ??
            0,
        )
        const preservedReversedAmount = Math.round(
          Number(
            result.balance.reversed_amount ??
              effectiveFinancial.financialBalance.reversedAmountClp ??
              0,
          ),
        )
        const hasMonetaryDiff = entry.monetary.status === 'AMOUNT_DIFFERENCE'

        setLocalFinancial({
          ...effectiveFinancial,
          cxpValidationStatus: 'PENDING',
          cxpPriorPaymentStatus: 'UNREVIEWED',
          cxpHistoricalInitialBalance: null,
          cxpHistoricalBalanceCutoffDate: null,
          cxpValidatedAt: null,
          financialBalance: {
            ...effectiveFinancial.financialBalance,
            accreditationStatus: hasMonetaryDiff
              ? 'BLOCKED_BY_DISCREPANCY'
              : 'UNACCREDITED_HISTORICAL_PAYMENT',
            accreditationLabel: hasMonetaryDiff
              ? 'Bloqueada por discrepancia'
              : 'Saldo por acreditar',
            accreditationDetail: hasMonetaryDiff
              ? 'Diferencia SII vs. Bodega sin resolver'
              : preservedReversedCount > 0
                ? `Validación reabierta · ${preservedReversedCount} pago(s) anulado(s)`
                : 'Pendiente conciliación de pagos históricos',
            isBalanceAccredited: false,
            accreditedTotalAmountClp: null,
            initialBalanceClp: null,
            priorPaidAmountClp: null,
            modulePaidAmountClp: null,
            totalPaidAmountClp: null,
            currentBalanceClp: null,
            isFullyPaid: false,
            activePaymentsCount: 0,
            reversedPaymentsCount: preservedReversedCount,
            reversedAmountClp: preservedReversedAmount,
          },
          paymentBlock: {
            isBlocked: true,
            canRegisterPayment: false,
            primaryReasonCode: hasMonetaryDiff
              ? 'UNRESOLVED_MONETARY_DISCREPANCY'
              : 'UNACCREDITED_PRIOR_PAYMENTS',
            primaryReasonLabel: hasMonetaryDiff
              ? 'Pago bloqueado · Diferencia de monto SII vs. Bodega'
              : entry.isHistoricalPreErpReceipts
                ? 'Pago bloqueado · Pendiente de validación financiera histórica'
                : 'Pendiente acreditar pagos históricos',
            reasons: [
              'Situación de pagos históricos no acreditada (no se asume como deuda impaga hasta conciliar pagos previos).',
            ],
          },
        })
      }

      setReopenNotice(
        result.idempotentReplay
          ? 'La validación de la factura ya había sido reabierta a PENDING / UNREVIEWED.'
          : 'Validación reabierta a PENDING / UNREVIEWED. La factura pasó a «Saldo por acreditar» sin presentar el importe como deuda confirmada y conservando su historial.',
      )
      router.refresh()
    } catch {
      setReopenError(
        'Error de conexión al reabrir la validación. Puede reintentar conservando la misma operación.',
      )
    } finally {
      setIsSubmittingReopen(false)
    }
  }, [
    effectiveFinancial,
    entry.isHistoricalPreErpReceipts,
    entry.monetary.status,
    isSubmittingReopen,
    reopenReason,
    router,
  ])

  const openDueDateModal = useCallback(() => {
    const preloaded =
      effectiveFinancial?.dueDateInfo.dueDate ??
      effectiveFinancial?.dueDateInfo.suggestedDueDate ??
      ''
    setDueDateDraft(preloaded)
    setDueDateFeedback(null)
    setIsDueDateModalOpen(true)
  }, [effectiveFinancial])

  const handleSaveDueDate = useCallback(async () => {
    const canEdit =
      Boolean(effectiveFinancial?.dueDateInfo.canEditDueDate) ||
      entry.bsaleDocumentId !== null
    if (!canEdit || !dueDateDraft) {
      setDueDateFeedback({
        tone: 'red',
        message: 'Seleccione una fecha de vencimiento válida.',
      })
      return
    }
    const issueDateStr =
      entry.dates.siiEmissionDate ?? entry.dates.receiptDocumentDates[0] ?? null
    if (issueDateStr && dueDateDraft < issueDateStr) {
      setDueDateFeedback({
        tone: 'red',
        message: `El vencimiento no puede ser anterior a la emisión (${formatCivilDate(issueDateStr)}).`,
      })
      return
    }
    setSavingDueDate(true)
    setDueDateFeedback(null)
    try {
      const candidateId = effectiveFinancial?.cxpCandidateId ?? undefined
      const invoiceId = effectiveFinancial?.cxpInvoiceId ?? undefined
      const res = await setInvoiceDueDate({
        candidateId,
        invoiceId,
        bsaleDocumentId:
          entry.bsaleDocumentId !== null ? entry.bsaleDocumentId : undefined,
        dueDate: dueDateDraft,
      })
      if (!res.ok) {
        setDueDateFeedback({ tone: 'red', message: res.error })
        return
      }
      const nextDueDateInfo: InvoiceFinancialStatusOverlay['dueDateInfo'] = {
        ...(effectiveFinancial?.dueDateInfo ?? {
          dueDate: dueDateDraft,
          suggestedDueDate: null,
          source: 'MANUAL',
          sourceLabel: 'Confirmado manualmente',
          creditDaysApplied: null,
          rawTermsSummary: null,
          hasAmbiguousPurchaseOrderTerms: false,
          canEditDueDate: true,
        }),
        dueDate: dueDateDraft,
        source: 'MANUAL',
        sourceLabel: 'Confirmado manualmente',
        canEditDueDate: true,
      }
      const resolvedInvoiceId =
        res.data.invoice_id ?? effectiveFinancial?.cxpInvoiceId ?? null
      setLocalFinancial(prev =>
        prev
          ? {
              ...prev,
              cxpInvoiceId: resolvedInvoiceId,
              dueDateInfo: nextDueDateInfo,
            }
          : prev,
      )
      onDueDateUpdated?.(entry.reconciliationKey, {
        dueDateInfo: nextDueDateInfo,
        cxpInvoiceId: resolvedInvoiceId,
      })
      setDueDateFeedback({
        tone: 'emerald',
        message: `Vencimiento confirmado: ${formatCivilDate(dueDateDraft)}.`,
      })
      setIsDueDateModalOpen(false)
      onFinancialUpdated?.()
      router.refresh()
    } catch {
      setDueDateFeedback({
        tone: 'red',
        message: 'No se pudo guardar la fecha de vencimiento.',
      })
    } finally {
      setSavingDueDate(false)
    }
  }, [
    dueDateDraft,
    effectiveFinancial,
    entry.bsaleDocumentId,
    entry.dates.receiptDocumentDates,
    entry.dates.siiEmissionDate,
    entry.reconciliationKey,
    onDueDateUpdated,
    onFinancialUpdated,
    router,
  ])

  const supplierDisplayName =
    entry.bodegaSupplierName ||
    entry.bsaleSupplierName ||
    'Proveedor no identificado'
  const showDualSupplierName =
    Boolean(entry.bsaleSupplierName) &&
    Boolean(entry.bodegaSupplierName) &&
    entry.bsaleSupplierName!.trim().toUpperCase() !==
      entry.bodegaSupplierName!.trim().toUpperCase()

  const docTypePrefix =
    entry.bodegaDocumentType === 'GD' ? 'GD' : 'FA'
  const folioTitle = entry.directExpense
    ? entry.documentFolio
      ? `Folio ${entry.documentFolio}`
      : 'Sin folio'
    : entry.documentFolio
      ? `${docTypePrefix} ${entry.documentFolio}`
      : `${docTypePrefix} S/F`
  const directExpenseConcept = entry.directExpense?.concept?.trim() || null
  const directExpenseBeneficiary =
    entry.directExpense?.beneficiaryName?.trim() || null

  const receiptIds = useMemo(
    () => entry.receipts.map(r => r.receiptId),
    [entry.receipts],
  )

  const associatedDocuments = useMemo(
    () => buildAssociatedDocumentsForEntry(entry),
    [entry],
  )

  const handleOpenBsalePdf = useCallback(() => {
    if (!entry.bsaleDocumentId || !entry.hasBsalePdf) return
    setDocError(null)
    const docId = `bsale:${entry.bsaleDocumentId}`
    setViewer({
      kind: 'BSALE_PDF',
      bsaleDocumentId: entry.bsaleDocumentId,
      correlative: folioTitle,
      supplierName: supplierDisplayName,
      documents: [
        {
          id: docId,
          document_number: `SII ${entry.codeSii ?? 'DTE'} · ${entry.documentFolio ?? ''}`,
          file_name: `Bsale-DTE-${entry.codeSii ?? '33'}-${entry.documentFolio ?? entry.bsaleDocumentId}.pdf`,
          mime_type: 'application/pdf',
          has_file: true,
        },
      ],
    })
  }, [entry, folioTitle, supplierDisplayName])

  const handleOpenBodegaDocuments = useCallback(
    async (targetReceiptIds?: string[]) => {
      const idsToLoad =
        targetReceiptIds && targetReceiptIds.length > 0
          ? targetReceiptIds
          : receiptIds
      if (idsToLoad.length === 0) return

      setLoadingBodegaDocs(true)
      setDocError(null)
      try {
        const res = await fetchWarehouseDocsCached(
          effectiveCacheScope,
          idsToLoad,
          () => getCxpWarehouseReceiptDocuments(idsToLoad),
        )
        if ('error' in res) {
          setDocError(res.error)
          return
        }
        const available = res.documents.filter(d => d.has_file)
        if (available.length === 0) {
          setDocError(
            'Las recepciones asociadas no tienen archivos PDF o imágenes disponibles en Bodega.',
          )
          return
        }
        setViewer({
          kind: 'BODEGA_RECEIPTS',
          receiptIds: idsToLoad,
          correlative: folioTitle,
          supplierName: supplierDisplayName,
          documents: available,
          initialDocumentId: available[0]?.id,
        })
      } catch {
        setDocError('No se pudieron consultar los respaldos de Bodega.')
      } finally {
        setLoadingBodegaDocs(false)
      }
    },
    [effectiveCacheScope, receiptIds, folioTitle, supplierDisplayName],
  )

  const loadViewerSignedUrl = useCallback(
    async (documentId: string) => {
      if (!viewer) {
        return { error: 'Visor no inicializado.' }
      }
      if (viewer.kind === 'BSALE_PDF') {
        return getCxpBsaleDocumentSignedUrl(viewer.bsaleDocumentId)
      }
      return getCxpWarehouseReceiptDocumentSignedUrl(
        viewer.receiptIds,
        documentId,
      )
    },
    [viewer],
  )

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cxp-bsale-reconciliation-panel-title"
      onClick={onClose}
    >
      <aside
        className="flex h-full w-full max-w-full flex-col overflow-hidden border-l border-theme-border bg-theme-surface shadow-2xl md:w-[56vw] md:max-w-[780px] xl:w-[52vw] xl:max-w-[820px]"
        onClick={event => event.stopPropagation()}
      >
        {/* CABECERA COMPACTA */}
        <header className="shrink-0 border-b border-theme-border bg-slate-50/90 px-3.5 py-2.5 dark:bg-slate-900/60">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <ReceiptText className="h-4 w-4 shrink-0 text-theme-accent" />
                <h2
                  id="cxp-bsale-reconciliation-panel-title"
                  className="text-[16px] font-bold tracking-tight text-theme-text"
                >
                  {folioTitle}
                </h2>
                {entry.codeSii && (
                  <span className="inline-flex items-center rounded border border-theme-border bg-theme-surface px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                    {codeSiiShortLabel(entry.codeSii)}
                  </span>
                )}
                <span
                  className={cn(
                    'inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider',
                    badgeClasses(monetaryBadge.tone),
                  )}
                >
                  {monetaryBadge.label}
                </span>
                <span
                  className={cn(
                    'inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider',
                    badgeClasses(receptionBadge.tone),
                  )}
                >
                  {receptionBadge.label}
                </span>
                <span
                  className={cn(
                    'inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider',
                    badgeClasses(financialBadge.tone),
                  )}
                >
                  {financialBadge.label}
                </span>
              </div>

              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
                <span className="inline-flex items-center gap-1 text-[13.5px] font-bold text-theme-text">
                  <span className="truncate">{supplierDisplayName}</span>
                </span>
                {entry.directExpense &&
                  directExpenseConcept &&
                  directExpenseConcept !== supplierDisplayName && (
                    <span
                      className="truncate text-[12px] font-medium text-theme-text"
                      title={directExpenseConcept}
                    >
                      · {directExpenseConcept}
                    </span>
                  )}
                {entry.directExpense && directExpenseBeneficiary && (
                  <span className="truncate text-[11px] text-theme-text-muted">
                    Beneficiario: {directExpenseBeneficiary}
                  </span>
                )}
                {entry.issuerRutNormalized && (
                  <span className="font-mono text-[11.5px] font-medium text-theme-text-muted">
                    {formatRut(entry.issuerRutNormalized)}
                  </span>
                )}
                {entry.dates.siiEmissionDate && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-theme-text-muted">
                    <CalendarDays className="h-3 w-3 shrink-0" />
                    {entry.directExpense ? 'Emisión:' : 'Emisión SII:'}{' '}
                    <strong className="font-semibold tabular-nums text-theme-text">
                      {formatCivilDate(entry.dates.siiEmissionDate)}
                    </strong>
                  </span>
                )}
              </div>

              {showDualSupplierName && (
                <p className="mt-0.5 truncate text-[10.5px] text-theme-text-muted">
                  Razón social SII Bsale: <span className="font-medium">{entry.bsaleSupplierName}</span>
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {associatedDocuments.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAssociatedDocs(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-theme-accent/40 bg-theme-accent/10 px-2 text-[11px] font-semibold text-theme-accent transition-colors hover:bg-theme-accent/20"
                  title="Ver todos los documentos asociados a la factura"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>Ver documentos ({associatedDocuments.length})</span>
                </button>
              )}

              {entry.hasBsalePdf && (
                <button
                  type="button"
                  onClick={handleOpenBsalePdf}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 text-[11px] font-semibold text-sky-700 transition-colors hover:bg-sky-500/20 dark:text-sky-300"
                  title="Ver PDF tributario desde Bsale"
                >
                  <FileText className="h-3.5 w-3.5" />
                  <span>PDF Bsale</span>
                </button>
              )}

              {entry.hasBodegaAttachment && entry.directExpense && (
                <span
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-theme-border bg-theme-surface px-2 text-[11px] font-semibold text-theme-text"
                  title="El gasto directo tiene un comprobante adjunto registrado en Cuentas por Pagar"
                >
                  <FileText className="h-3.5 w-3.5 text-theme-accent" />
                  <span>Comprobante adjunto</span>
                </span>
              )}

              {entry.hasBodegaAttachment && !entry.directExpense && (
                <button
                  type="button"
                  disabled={loadingBodegaDocs}
                  onClick={() => void handleOpenBodegaDocuments()}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-theme-border bg-theme-surface px-2 text-[11px] font-semibold text-theme-text transition-colors hover:bg-theme-surface-hover disabled:opacity-50"
                  title="Ver respaldo adjunto en recepción de Bodega"
                >
                  {loadingBodegaDocs ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-theme-accent" />
                  ) : (
                    <FileText className="h-3.5 w-3.5 text-theme-accent" />
                  )}
                  <span>PDF Bodega</span>
                </button>
              )}

              <button
                type="button"
                onClick={onClose}
                aria-label="Cerrar panel de conciliación"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-theme-border bg-theme-surface text-theme-text-muted transition-colors hover:bg-theme-surface-hover hover:text-theme-text"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </header>

        {/* RESUMEN EJECUTIVO COMPACTO */}
        {(() => {
          const fb = effectiveFinancial?.financialBalance
          const sched = effectiveFinancial?.paymentSchedule
          const pendingClp = Math.round(
            fb?.currentBalanceClp ??
              fb?.historicalPendingExcelEvidence?.pendingBalanceClp ??
              0,
          )
          const originalAmountClp =
            fb?.accreditedTotalAmountClp ??
            fb?.siiTotalAmountClp ??
            entry.monetary.siiTotalAmountClp
          const ncNdAmountClp =
            fb?.creditNoteAmountClp ??
            fb?.historicalPendingExcelEvidence?.creditNoteAmountClp ??
            0
          const totalPaidClp =
            fb?.totalPaidAmountClp ?? fb?.modulePaidAmountClp ?? 0
          const dueDateStr = effectiveFinancial?.dueDateInfo.dueDate ?? null
          const dueDateSource = effectiveFinancial?.dueDateInfo.source ?? 'UNKNOWN'
          const isDueDateConfirmed =
            Boolean(dueDateStr) &&
            (dueDateSource === 'SAVED' || dueDateSource === 'MANUAL')
          const dueDateDisplayValue = dueDateStr
            ? isDueDateConfirmed
              ? formatCivilDate(dueDateStr)
              : `Ref. ${formatCivilDate(dueDateStr)}`
            : 'Por confirmar'
          const isSiiCanceled = Boolean(
            entry.siiStatus?.some(s => s.trim().toUpperCase().includes('ANU')),
          )
          const canEditDueDateHeader =
            !fb?.isFullyPaid &&
            fb?.accreditationStatus !== 'HISTORICAL_EXCEL_PAID' &&
            !isSiiCanceled &&
            (Boolean(effectiveFinancial?.dueDateInfo.canEditDueDate) ||
              entry.bsaleDocumentId !== null)
          const nextScheduledStr = sched?.scheduledPaymentDate ?? null

          return (
            <section
              aria-label="Resumen ejecutivo financiero"
              className="shrink-0 grid grid-cols-2 divide-x divide-y divide-theme-border border-b border-theme-border bg-theme-bg/50 sm:grid-cols-5"
            >
              <StripMetric
                label="Estado financiero"
                value={financialBadge.label}
                subtext={fb?.accreditationDetail ?? 'Sin acreditar'}
                tone={
                  fb?.isFullyPaid
                    ? 'match'
                    : fb?.isBalanceAccredited
                      ? 'default'
                      : 'muted'
                }
              />
              <StripMetric
                label="Monto original"
                value={formatClp(originalAmountClp)}
                subtext={
                  ncNdAmountClp > 0
                    ? `NC/ND: -${formatClp(ncNdAmountClp)}`
                    : 'Sin NC/ND'
                }
                tone="default"
              />
              <StripMetric
                label="Total pagado"
                value={formatClp(totalPaidClp)}
                subtext={
                  fb && fb.activePaymentsCount > 0
                    ? `${fb.activePaymentsCount} pago(s) vigente(s)`
                    : 'Sin pagos en módulo'
                }
                tone={totalPaidClp > 0 ? 'match' : 'muted'}
              />
              <StripMetric
                label="Saldo pendiente"
                value={
                  fb?.isBalanceAccredited ||
                  fb?.accreditationStatus === 'HISTORICAL_EXCEL_PENDING'
                    ? formatClp(pendingClp)
                    : 'Por acreditar'
                }
                subtext={
                  sched
                    ? `Prog.: ${formatClp(sched.totalScheduledClp)} · Disp.: ${
                        sched.overScheduledClp > 0
                          ? `-${formatClp(sched.overScheduledClp)}`
                          : formatClp(sched.availableToScheduleClp)
                      }`
                    : 'Sin programación'
                }
                tone={
                  pendingClp > 0
                    ? 'difference'
                    : fb?.isFullyPaid
                      ? 'match'
                      : 'muted'
                }
              />
              <StripMetric
                label="Vencimiento / Próx. pago"
                value={dueDateDisplayValue}
                subtext={
                  nextScheduledStr
                    ? `Próx. pago: ${formatCivilDate(nextScheduledStr)}`
                    : isDueDateConfirmed
                      ? 'Vencimiento confirmado'
                      : dueDateStr
                        ? `Referencial (${effectiveFinancial?.dueDateInfo.sourceLabel ?? 'Por confirmar'})`
                        : sched?.nextTimingStatus === 'FULFILLED'
                          ? 'Programación cumplida'
                          : 'Sin fecha programada'
                }
                tone={
                  sched?.nextTimingStatus === 'OVERDUE'
                    ? 'difference'
                    : isDueDateConfirmed || nextScheduledStr
                      ? 'match'
                      : 'muted'
                }
                action={
                  canEditDueDateHeader ? (
                    <button
                      type="button"
                      onClick={openDueDateModal}
                      title="Editar o confirmar vencimiento"
                      aria-label="Editar vencimiento"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-theme-border bg-theme-surface text-theme-text-muted transition-colors hover:border-sky-500 hover:text-sky-600 dark:hover:text-sky-400"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  ) : null
                }
              />
            </section>
          )
        })()}

        {docError && (
          <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-3.5 py-1.5 text-[11px] font-medium text-red-700 dark:text-red-300">
            {docError}
          </div>
        )}

        {/* CONTENIDO INTERNO CON DESPLAZAMIENTO */}
        <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-theme-border">
          {/* ADVERTENCIAS INFORMATIVAS Y BLOQUEOS REALES */}
          {(() => {
            const blockingAlerts = alerts.filter(a => a.tone === 'amber')
            const hasBlockingPayment = Boolean(
              effectiveFinancial?.paymentBlock.isBlocked &&
                effectiveFinancial.paymentBlock.primaryReasonCode !==
                  'ALREADY_FULLY_PAID',
            )
            const showNoReceiptInfoWarning =
              !hasBlockingPayment &&
              !effectiveFinancial?.financialBalance.isFullyPaid &&
              entry.receptionStatus === 'NO_RECEIPT' &&
              !entry.hasAdministrativeServiceReception &&
              !entry.directExpense

            if (
              !hasBlockingPayment &&
              !showNoReceiptInfoWarning &&
              blockingAlerts.length === 0
            ) {
              return null
            }

            return (
              <section className="bg-amber-500/[0.06] px-3.5 py-2 space-y-1.5">
                {hasBlockingPayment && effectiveFinancial && (
                  <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200">
                    <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <div className="min-w-0 flex-1">
                      <p className="font-bold">
                        {effectiveFinancial.paymentBlock.primaryReasonLabel}
                      </p>
                      {effectiveFinancial.paymentBlock.reasons.length > 0 && (
                        <p className="text-[11px] opacity-90">
                          {effectiveFinancial.paymentBlock.reasons.join(' · ')}
                        </p>
                      )}
                    </div>
                  </div>
                )}
                {showNoReceiptInfoWarning && (
                  <div className="flex items-start gap-2 rounded border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-[11px] text-sky-900 dark:text-sky-200">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                    <div>
                      <span className="font-semibold">
                        Sin recepción en Bodega (control informativo):
                      </span>{' '}
                      <span>
                        La ausencia de recepción no impide operar. Puedes
                        programar pagos o registrar abonos/pagos directamente.
                      </span>
                    </div>
                  </div>
                )}
                {blockingAlerts.map(alert => (
                  <div
                    key={alert.id}
                    className="flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <div>
                      <span className="font-semibold">{alert.title}:</span>{' '}
                      <span>{alert.description}</span>
                    </div>
                  </div>
                ))}
              </section>
            )
          })()}

          {/* ACCIONES PRINCIPALES (SIN DUPLICADOS) */}
          {(() => {
            const sched = effectiveFinancial?.paymentSchedule
            const pendingClp =
              resolveEffectiveOperableBalanceClp(effectiveFinancial)
            const canPay = pendingClp > 0
            const canSchedule = canPay

            return (
              <section className="px-3.5 py-2.5 space-y-2.5 bg-slate-50/40 dark:bg-slate-900/20">
                {reopenNotice && (
                  <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-900 dark:text-emerald-200">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{reopenNotice}</span>
                  </div>
                )}
                {reversalNotice && (
                  <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-900 dark:text-emerald-200">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{reversalNotice}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-theme-text-muted">
                    <Wallet className="h-3.5 w-3.5 text-theme-accent" />
                    <span>Acciones sobre la obligación</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isEligibleForServiceRecognition && !showServiceForm && (
                      <button
                        type="button"
                        onClick={handleOpenServiceForm}
                        className="inline-flex h-7 items-center rounded-md bg-sky-600 px-2.5 text-xs font-semibold text-white hover:bg-sky-700"
                      >
                        Reconocer como servicio
                      </button>
                    )}
                    {!effectiveFinancial?.financialBalance.isFullyPaid &&
                      !effectiveFinancial?.cxpInvoiceId &&
                      entry.bsaleDocumentId !== null &&
                      (entry.codeSii === '33' || entry.codeSii === '34') &&
                      !entry.siiStatus?.some(s =>
                        s.trim().toUpperCase().includes('ANU'),
                      ) &&
                      effectiveFinancial?.paymentBlock.primaryReasonCode !==
                        'PENDING_DOCUMENTARY_LINK' &&
                      effectiveFinancial?.paymentBlock.primaryReasonCode !==
                        'UNACCREDITED_PRIOR_PAYMENTS' &&
                      effectiveFinancial?.financialBalance.accreditationStatus !==
                        'HISTORICAL_EXCEL_PAID' &&
                      effectiveFinancial?.financialBalance.accreditationStatus !==
                        'HISTORICAL_EXCEL_PENDING' &&
                      resolveEffectiveOperableBalanceClp(effectiveFinancial) >
                        0 && (
                        <button
                          type="button"
                          onClick={() => setIsRecognizeDebtModalOpen(true)}
                          className="inline-flex h-7 items-center gap-1 rounded-md bg-amber-600 px-2.5 text-xs font-semibold text-white hover:bg-amber-700"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>Reconocer deuda</span>
                        </button>
                      )}
                    {canSchedule && (
                      <button
                        type="button"
                        onClick={() => {
                          setScheduleFeedback(null)
                          setIsScheduleModalOpen(true)
                        }}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/10 px-2.5 text-xs font-semibold text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                      >
                        <Calendar className="h-3.5 w-3.5" />
                        <span>
                          {sched && sched.activeCount > 0
                            ? 'Editar programación'
                            : 'Programar pago'}
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                {isEligibleForServiceRecognition && showServiceForm && (
                  <div className="space-y-2.5 rounded-lg border border-sky-500/30 bg-theme-surface p-3 shadow-sm">
                    <div className="flex items-center justify-between gap-2 border-b border-theme-border pb-1.5">
                      <span className="text-xs font-bold text-theme-text">
                        Reconocer factura como servicio
                      </span>
                      <button
                        type="button"
                        onClick={handleCancelServiceForm}
                        className="text-[11px] text-theme-text-muted hover:text-theme-text"
                      >
                        Cerrar
                      </button>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="cxp-bsale-service-description"
                          className="mb-1 block text-xs font-medium text-theme-text"
                        >
                          Concepto del servicio <span className="text-red-500">*</span>
                        </label>
                        <input
                          id="cxp-bsale-service-description"
                          type="text"
                          value={serviceDescription}
                          onChange={e => setServiceDescription(e.target.value)}
                          disabled={isRecognizingService}
                          placeholder="Ej: Flete mensual o mantención"
                          className={erpInputClass}
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="cxp-bsale-service-due-date"
                          className="mb-1 block text-xs font-medium text-theme-text"
                        >
                          Fecha de vencimiento
                        </label>
                        <input
                          id="cxp-bsale-service-due-date"
                          type="date"
                          value={serviceDueDate}
                          onChange={e => setServiceDueDate(e.target.value)}
                          disabled={isRecognizingService}
                          className={erpInputClass}
                        />
                      </div>
                    </div>
                    <div className="space-y-1 text-[11px]">
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={confirmServiceDelivered}
                          onChange={e =>
                            setConfirmServiceDelivered(e.target.checked)
                          }
                          disabled={isRecognizingService}
                          className="h-3.5 w-3.5 rounded border-theme-border"
                        />
                        <span>Confirmo que el servicio fue efectivamente prestado.</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={confirmUnpaid}
                          onChange={e => setConfirmUnpaid(e.target.checked)}
                          disabled={isRecognizingService}
                          className="h-3.5 w-3.5 rounded border-theme-border"
                        />
                        <span>Confirmo que el monto está pendiente de pago.</span>
                      </label>
                    </div>
                    {serviceError && (
                      <div className="space-y-1 rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300">
                        <p>{serviceError}</p>
                        {serviceSupplierMissing && (
                          <button
                            type="button"
                            onClick={() => setQuickSupplierOpen(true)}
                            className="font-semibold underline"
                          >
                            Crear proveedor en QuickSupplierModal
                          </button>
                        )}
                      </div>
                    )}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={handleCancelServiceForm}
                        disabled={isRecognizingService}
                        className="rounded border border-theme-border px-2.5 py-1 text-xs font-medium"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        onClick={handleSubmitServiceRecognition}
                        disabled={
                          isRecognizingService ||
                          !confirmServiceDelivered ||
                          !confirmUnpaid
                        }
                        className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                      >
                        {isRecognizingService && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        Reconocer servicio
                      </button>
                    </div>
                  </div>
                )}

                {canPay && (
                  <InvoicePaymentForm
                    invoiceId={effectiveFinancial?.cxpInvoiceId}
                    bsaleDocumentId={entry.bsaleDocumentId}
                    supplierId={entry.supplierId}
                    requireOriginAccount={Boolean(entry.directExpense)}
                    scheduleItems={sched?.items ?? []}
                    currentBalance={pendingClp}
                    priorPaymentStatus={
                      effectiveFinancial?.cxpPriorPaymentStatus
                    }
                    historicalBalanceCutoffDate={
                      effectiveFinancial?.cxpHistoricalBalanceCutoffDate
                    }
                    onPaymentRegistered={handlePaymentRegistered}
                  />
                )}
              </section>
            )
          })()}

          {/* SECCIÓN 1: PROGRAMACIONES */}
          {effectiveFinancial && (() => {
            const sched = effectiveFinancial.paymentSchedule
            const pendingClp =
              resolveEffectiveOperableBalanceClp(effectiveFinancial)
            const activeItems = sched.items.filter(i => i.status === 'ACTIVE')
            const historyItems = sched.items.filter(
              i => i.status === 'FULFILLED' || i.status === 'CANCELLED',
            )
            return (
              <CollapsibleDetailSection
                title="Programaciones"
                count={sched.items.length}
                defaultOpen={activeItems.length > 0 || sched.overScheduledClp > 0}
                badge={
                  sched.nextTimingStatus ? (
                    <ScheduleTimingBadge status={sched.nextTimingStatus} compact />
                  ) : null
                }
              >
                {sched.overScheduledClp > 0 && (
                  <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
                    Las programaciones activas exceden el saldo pendiente por{' '}
                    {formatClp(sched.overScheduledClp)}. Ajuste o cancele una cuota.
                  </p>
                )}

                {activeItems.length > 0 ? (
                  <div className="space-y-1">
                    {activeItems.map(item => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded border border-theme-border bg-theme-surface px-2.5 py-1 text-[11px]"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-medium tabular-nums text-theme-text">
                            {formatCivilDate(item.scheduledPaymentDate)}
                          </span>
                          <ScheduleTimingBadge status={item.timingStatus} compact />
                          {item.paidAmountClp > 0 && (
                            <span className="text-[10px] tabular-nums text-emerald-700 dark:text-emerald-400">
                              Pagado {formatClp(item.paidAmountClp)} · Pend.{' '}
                              {formatClp(item.remainingAmountClp)}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold tabular-nums text-theme-text">
                            {formatClp(item.scheduledAmountClp)}
                          </span>
                          {item.paidAmountClp === 0 && (
                            <button
                              type="button"
                              disabled={cancellingScheduleId === item.id}
                              onClick={async () => {
                                setCancellingScheduleId(item.id)
                                setScheduleFeedback(null)
                                try {
                                  const res = await cancelCxpPaymentScheduleById({
                                    scheduleId: item.id,
                                  })
                                  if (!res.ok) {
                                    setScheduleFeedback({
                                      tone: 'red',
                                      message: res.error,
                                    })
                                    return
                                  }
                                  const updatedRaw = sched.items.map(s => ({
                                    id: s.id,
                                    company_id: entry.companyId,
                                    invoice_id: effectiveFinancial.cxpInvoiceId,
                                    bsale_document_id: entry.bsaleDocumentId,
                                    scheduled_payment_date: s.scheduledPaymentDate,
                                    scheduled_amount: s.scheduledAmountClp,
                                    paid_amount: s.paidAmountClp,
                                    status:
                                      s.id === item.id ? 'CANCELLED' : s.status,
                                    created_at: s.createdAt,
                                    updated_at: s.updatedAt,
                                    cancelled_at:
                                      s.id === item.id
                                        ? new Date().toISOString()
                                        : s.cancelledAt,
                                    cancellation_reason: s.cancellationReason,
                                    fulfilled_at: s.fulfilledAt,
                                  }))
                                  const nextResolved = resolvePaymentScheduleInfo({
                                    schedules: updatedRaw,
                                    pendingBalanceClp: pendingClp,
                                    isFullyPaid:
                                      effectiveFinancial.financialBalance
                                        .isFullyPaid,
                                  })
                                  setLocalFinancial(prev =>
                                    prev
                                      ? { ...prev, paymentSchedule: nextResolved }
                                      : prev,
                                  )
                                  onScheduleUpdated?.(
                                    entry.reconciliationKey,
                                    nextResolved,
                                  )
                                  setScheduleFeedback({
                                    tone: 'emerald',
                                    message: 'Programación cancelada.',
                                  })
                                } finally {
                                  setCancellingScheduleId(null)
                                }
                              }}
                              className="text-[10.5px] font-medium text-red-600 hover:underline disabled:opacity-50 dark:text-red-400"
                            >
                              {cancellingScheduleId === item.id
                                ? 'Cancelando…'
                                : 'Cancelar'}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-theme-text-muted">
                    Sin programaciones activas.
                  </p>
                )}

                {historyItems.length > 0 && (
                  <div className="space-y-1 pt-1">
                    <p className="text-[9.5px] font-semibold uppercase tracking-wider text-theme-text-muted">
                      Historial ({historyItems.length})
                    </p>
                    {historyItems.map(item => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded bg-theme-bg/40 px-2 py-1 text-[10.5px] text-theme-text-muted"
                      >
                        <span className="tabular-nums">
                          {formatCivilDate(item.scheduledPaymentDate)}
                        </span>
                        <span className="tabular-nums font-medium">
                          {formatClp(item.scheduledAmountClp)}
                        </span>
                        <ScheduleTimingBadge status={item.timingStatus} compact />
                      </div>
                    ))}
                  </div>
                )}

                {scheduleFeedback && (
                  <p
                    className={cn(
                      'text-[11px] font-medium',
                      scheduleFeedback.tone === 'emerald'
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-red-700 dark:text-red-300',
                    )}
                  >
                    {scheduleFeedback.message}
                  </p>
                )}
              </CollapsibleDetailSection>
            )
          })()}

          {/* SECCIÓN 2: HISTORIAL DE PAGOS */}
          {(() => {
            const payments =
              effectiveFinancial?.financialBalance.paymentsHistory ?? []
            const activePaid =
              effectiveFinancial?.financialBalance.modulePaidAmountClp ?? 0
            const reversedAmt =
              effectiveFinancial?.financialBalance.reversedAmountClp ?? 0
            return (
              <CollapsibleDetailSection
                title="Historial de pagos"
                count={payments.length}
                defaultOpen={payments.length > 0}
              >
                <PaymentHistoryList
                  payments={payments}
                  activePaidClp={activePaid}
                  reversedClp={reversedAmt}
                  canReverse={Boolean(effectiveFinancial?.cxpInvoiceId)}
                  onStartReversal={handleStartReversal}
                />

                {reversingPaymentId && (
                  <div className="rounded-lg border border-red-500/30 bg-red-500/[0.04] p-2.5 space-y-2 text-xs">
                    <p className="font-semibold text-red-700 dark:text-red-300">
                      Anular pago mediante reversa auditada
                    </p>
                    <input
                      type="text"
                      value={reversalReason}
                      onChange={e => setReversalReason(e.target.value)}
                      placeholder="Motivo de reversa (mínimo 3 caracteres)"
                      maxLength={500}
                      disabled={isSubmittingReversal}
                      className={cn(erpInputClass, 'h-7 w-full text-xs')}
                    />
                    {reversalError && (
                      <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
                        {reversalError}
                      </p>
                    )}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        disabled={isSubmittingReversal}
                        onClick={handleCancelReversal}
                        className="rounded border border-theme-border px-2.5 py-1 text-[11px]"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        disabled={isSubmittingReversal}
                        onClick={() => void handleConfirmReversal(reversingPaymentId)}
                        className="inline-flex items-center gap-1 rounded bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {isSubmittingReversal && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        Confirmar reversa
                      </button>
                    </div>
                  </div>
                )}
              </CollapsibleDetailSection>
            )
          })()}

          {/* SECCIÓN 3: COMPROBANTES */}
          {(() => {
            const voucherPayments = (
              effectiveFinancial?.financialBalance.paymentsHistory ?? []
            ).filter(p => Boolean(p.voucher_storage_path))
            const totalDocs =
              (entry.hasBsalePdf ? 1 : 0) +
              (entry.hasBodegaAttachment ? 1 : 0) +
              voucherPayments.length

            return (
              <CollapsibleDetailSection
                title="Comprobantes"
                count={totalDocs}
                defaultOpen={false}
              >
                <div className="flex flex-wrap gap-2 text-xs">
                  {entry.hasBsalePdf && (
                    <button
                      type="button"
                      onClick={handleOpenBsalePdf}
                      className="inline-flex items-center gap-1.5 rounded border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[11px] font-semibold text-sky-700 dark:text-sky-300"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      <span>PDF tributario Bsale</span>
                    </button>
                  )}
                  {entry.hasBodegaAttachment && entry.directExpense && (
                    <span className="inline-flex items-center gap-1.5 rounded border border-theme-border bg-theme-surface px-2.5 py-1 text-[11px] font-semibold text-theme-text">
                      <FileText className="h-3.5 w-3.5 text-theme-accent" />
                      <span>Comprobante adjunto registrado en CxP</span>
                    </span>
                  )}
                  {entry.hasBodegaAttachment && !entry.directExpense && (
                    <button
                      type="button"
                      disabled={loadingBodegaDocs}
                      onClick={() => void handleOpenBodegaDocuments()}
                      className="inline-flex items-center gap-1.5 rounded border border-theme-border bg-theme-surface px-2.5 py-1 text-[11px] font-semibold text-theme-text"
                    >
                      <FileText className="h-3.5 w-3.5 text-theme-accent" />
                      <span>Respaldo Bodega</span>
                    </button>
                  )}
                  {totalDocs === 0 && (
                    <p className="text-[11px] text-theme-text-muted">
                      Sin documentos ni comprobantes adjuntos.
                    </p>
                  )}
                </div>
              </CollapsibleDetailSection>
            )
          })()}

           {/* SECCIÓN 4: NOTAS DE CRÉDITO Y DÉBITO */}
          {(() => {
            const historicalCreditAmount = resolveUndocumentedHistoricalCreditClp(effectiveFinancial)
            const hasHistoricalCredit = historicalCreditAmount > 0
            const linkedAdjustments = effectiveFinancial?.linkedAdjustments ?? []

            return (
              <CollapsibleDetailSection
                title="Notas de crédito y débito"
                count={linkedAdjustments.length + (hasHistoricalCredit ? 1 : 0)}
                defaultOpen={false}
              >
            {linkedAdjustments.length > 0 || hasHistoricalCredit ? (
              <div className="divide-y divide-theme-border rounded border border-theme-border bg-theme-surface px-2.5">
                {hasHistoricalCredit && (
                  <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-0.5 py-1.5 text-[11px]">
                    <span className="font-semibold text-amber-800 dark:text-amber-200">NC histórica</span>
                    <span className="min-w-0 truncate text-theme-text">Folio y documento tributario no disponibles</span>
                    <span className="font-bold tabular-nums text-theme-text">{formatClp(historicalCreditAmount)}</span>
                    <span className="col-span-2 text-[10px] text-theme-text-muted">Origen Excel · sin respaldo documental individualizado</span>
                  </div>
                )}
                {linkedAdjustments.map(adj => (
                  <div
                    key={adj.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="font-semibold text-theme-text">
                        {adj.adjustmentTypeLabel} · Folio {adj.adjustmentFolio}
                      </span>
                      <span className="rounded bg-theme-bg px-1.5 py-0.5 text-[10px] text-theme-text-muted">
                        {adj.evidenceLabel}
                      </span>
                    </div>
                    <span className="font-bold tabular-nums text-theme-text">
                      {adj.adjustmentCodeSii === '56' ? '+' : '-'}
                      {formatClp(adj.effectiveAmountClp)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-theme-text-muted">
                Sin notas de crédito ni débito vinculadas.
              </p>
            )}
              </CollapsibleDetailSection>
            )
          })()}

          {/* SECCIÓN 5: DOCUMENTO TRIBUTARIO Y VENCIMIENTO */}
          <CollapsibleDetailSection
            title={entry.directExpense ? 'Datos del gasto directo' : 'Documento tributario'}
            defaultOpen={false}
          >
            {entry.directExpense ? (
              <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-theme-border bg-theme-surface px-3 py-2 sm:grid-cols-4">
                <CompactMeta
                  label="Tipo documento"
                  value={
                    entry.directExpense.documentType === 'SIN_DOCUMENTO'
                      ? 'Sin documento tributario'
                      : entry.directExpense.documentType
                  }
                />
                <CompactMeta
                  label="Fecha emisión"
                  value={
                    entry.dates.siiEmissionDate
                      ? formatCivilDate(entry.dates.siiEmissionDate)
                      : '—'
                  }
                />
                <CompactMeta
                  label="Categoría"
                  value={entry.directExpense.categoryLabel}
                />
                <CompactMeta
                  label="Beneficiario"
                  value={entry.directExpense.beneficiaryName ?? 'No informado'}
                />
                <CompactMeta
                  label="ID Bsale / Estado SII"
                  value="No aplica"
                />
                <CompactMeta
                  label="Recepción Bodega"
                  value="No aplica"
                />
                <CompactMeta
                  label="Fuente vencimiento"
                  value={effectiveFinancial?.dueDateInfo.sourceLabel ?? 'Sin vencimiento'}
                />
              </div>
            ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-theme-border bg-theme-surface px-3 py-2 sm:grid-cols-4">
              <CompactMeta
                label="Estado monetario"
                value={monetaryBadge.label}
              />
              <CompactMeta
                label="Estado físico recepción"
                value={receptionBadge.label}
              />
              <CompactMeta
                label="ID Bsale / Estado SII"
                value={
                  entry.bsaleDocumentId
                    ? `#${entry.bsaleDocumentId} · ${
                        entry.siiStatus && entry.siiStatus.length > 0
                          ? entry.siiStatus.join(', ')
                          : 'siiStatus: null'
                      }`
                    : 'No registrado en Bsale'
                }
                mono
              />
              <CompactMeta
                label="Emisión SII"
                value={
                  entry.dates.siiEmissionDate
                    ? formatCivilDate(entry.dates.siiEmissionDate)
                    : '—'
                }
              />
              <CompactMeta
                label="Fecha doc. Bodega"
                value={
                  entry.dates.receiptDocumentDates.length > 0
                    ? entry.dates.receiptDocumentDates
                        .map(d => formatCivilDate(d))
                        .join(', ')
                    : '—'
                }
              />
              <CompactMeta
                label="Recepción física"
                value={
                  entry.dates.receiptReceivedDates.length > 0
                    ? entry.dates.receiptReceivedDates
                        .map(d => formatCivilDate(d))
                        .join(', ')
                    : '—'
                }
              />
              <CompactMeta
                label="Órdenes de compra"
                value={
                  entry.purchaseOrderCorrelatives.length > 0
                    ? entry.purchaseOrderCorrelatives.join(', ')
                    : 'Sin OC vinculada'
                }
                mono
              />
              <CompactMeta
                label="Fuente vencimiento"
                value={effectiveFinancial?.dueDateInfo.sourceLabel ?? 'Por confirmar'}
              />
            </div>
            )}

            {financial?.dueDateInfo.canEditDueDate && (
              <div className="flex items-center gap-2 rounded border border-theme-border bg-theme-surface px-3 py-2 text-xs">
                <span className="font-medium text-theme-text-muted">
                  Editar vencimiento:
                </span>
                <input
                  type="date"
                  value={dueDateDraft}
                  onChange={e => setDueDateDraft(e.target.value)}
                  className={cn(erpInputClass, 'h-7 px-2 text-xs')}
                />
                <button
                  type="button"
                  disabled={
                    savingDueDate ||
                    !dueDateDraft ||
                    dueDateDraft === (financial.dueDateInfo.dueDate ?? '')
                  }
                  onClick={() => void handleSaveDueDate()}
                  className="inline-flex h-7 items-center rounded border border-theme-border bg-theme-bg px-2.5 text-[11px] font-semibold"
                >
                  {savingDueDate ? 'Guardando…' : 'Guardar'}
                </button>
                {dueDateFeedback && (
                  <span
                    className={cn(
                      'text-[11px] font-medium',
                      dueDateFeedback.tone === 'emerald'
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-red-700 dark:text-red-300',
                    )}
                  >
                    {dueDateFeedback.message}
                  </span>
                )}
              </div>
            )}
          </CollapsibleDetailSection>

          {/* SECCIÓN 6: RECEPCIONES DE BODEGA */}
          <CollapsibleDetailSection
            title="Recepciones de Bodega"
            count={entry.receipts.length}
            defaultOpen={false}
          >
            {entry.receipts.length === 0 ? (
              <p className="text-[11px] text-theme-text-muted">
                {entry.isHistoricalPreErpReceipts
                  ? 'Documento histórico emitido antes de las recepciones de Bodega en el ERP.'
                  : 'Sin recepciones de Bodega vinculadas.'}
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-theme-border bg-theme-surface">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-theme-border bg-slate-50/80 text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted dark:bg-slate-900/40">
                      <th className="px-2.5 py-1.5">OC / Estado</th>
                      <th className="px-2 py-1.5">Doc. Bodega</th>
                      <th className="px-2 py-1.5">F. Doc. / Recep.</th>
                      <th className="px-2 py-1.5 text-right">Bruto atrib.</th>
                      <th className="px-2 py-1.5 text-right">Respaldo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-theme-border">
                    {entry.receipts.map(rec => (
                      <tr key={rec.receiptId}>
                        <td className="px-2.5 py-1.5">
                          <div className="font-mono text-[11px] font-semibold text-theme-text">
                            {rec.purchaseOrderCorrelative ?? 'Sin OC'}
                          </div>
                        </td>
                        <td className="px-2 py-1.5">
                          <span className="font-semibold text-theme-text">
                            {rec.documentType} {rec.documentFolio ?? 'S/F'}
                          </span>
                        </td>
                        <td className="px-2 py-1.5 tabular-nums text-[11px]">
                          {formatCivilDate(rec.receivedDate)}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums font-medium">
                          {formatClp(rec.attributableGrossAmountClp)}
                        </td>
                        <td className="px-2 py-1.5 text-right">
                          {rec.hasAttachmentInBodega ? (
                            <button
                              type="button"
                              disabled={loadingBodegaDocs}
                              onClick={() =>
                                void handleOpenBodegaDocuments([rec.receiptId])
                              }
                              className="inline-flex items-center gap-0.5 rounded border border-theme-border bg-theme-bg px-1.5 py-0.5 text-[10px] font-semibold text-theme-accent"
                            >
                              <FileText className="h-2.5 w-2.5" />
                              PDF
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CollapsibleDetailSection>

          {/* SECCIÓN 7: HISTORIAL Y AUDITORÍA */}
          <CollapsibleDetailSection
            title="Historial y auditoría"
            defaultOpen={false}
          >
            <div className="space-y-2 text-[11px] text-theme-text-muted">
              <div className="grid grid-cols-2 gap-2 rounded border border-theme-border bg-theme-surface px-3 py-2">
                <CompactMeta
                  label="Estado validación CxP"
                  value={effectiveFinancial?.cxpValidationStatus ?? 'Sin incorporar'}
                />
                <CompactMeta
                  label="Validada el"
                  value={
                    effectiveFinancial?.cxpValidatedAt
                      ? formatCivilDate(effectiveFinancial.cxpValidatedAt.slice(0, 10))
                      : '—'
                  }
                />
              </div>

              {effectiveFinancial?.cxpInvoiceId &&
                effectiveFinancial.cxpValidationStatus === 'VALIDATED' && (
                  <div className="rounded border border-theme-border bg-theme-surface px-3 py-2 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        Reapertura administrativa (requiere 0 pagos activos)
                      </span>
                      {!isReopeningValidation && (
                        <button
                          type="button"
                          disabled={
                            effectiveFinancial.financialBalance
                              .activePaymentsCount > 0
                          }
                          onClick={handleStartReopenValidation}
                          className="rounded border border-amber-500/40 px-2 py-0.5 text-[11px] font-semibold text-amber-700 disabled:opacity-45 dark:text-amber-300"
                        >
                          Reabrir validación
                        </button>
                      )}
                    </div>
                    {isReopeningValidation && (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={reopenReason}
                          onChange={e => setReopenReason(e.target.value)}
                          placeholder="Motivo de reapertura"
                          className={cn(erpInputClass, 'h-7 flex-1 text-xs')}
                        />
                        <button
                          type="button"
                          disabled={isSubmittingReopen}
                          onClick={() => void handleConfirmReopenValidation()}
                          className="rounded bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white"
                        >
                          Confirmar
                        </button>
                        <button
                          type="button"
                          disabled={isSubmittingReopen}
                          onClick={handleCancelReopenValidation}
                          className="rounded border border-theme-border px-2 py-1 text-[11px]"
                        >
                          Cancelar
                        </button>
                      </div>
                    )}
                    {reopenError && (
                      <p className="text-red-600 dark:text-red-400">
                        {reopenError}
                      </p>
                    )}
                  </div>
                )}
            </div>
          </CollapsibleDetailSection>

          {/* SECCIÓN 8: INCIDENCIAS INFORMATIVAS */}
          {(() => {
            const infoAlerts = alerts.filter(a => a.tone !== 'amber')
            if (infoAlerts.length === 0) return null
            return (
              <CollapsibleDetailSection
                title="Incidencias informativas"
                count={infoAlerts.length}
                defaultOpen={false}
              >
                <div className="space-y-1.5">
                  {infoAlerts.map(alert => (
                    <div
                      key={alert.id}
                      className="rounded border border-theme-border bg-theme-surface px-2.5 py-1.5 text-[11px]"
                    >
                      <span className="font-semibold text-theme-text">
                        {alert.title}:
                      </span>{' '}
                      <span className="text-theme-text-muted">
                        {alert.description}
                      </span>
                    </div>
                  ))}
                </div>
              </CollapsibleDetailSection>
            )
          })()}
        </div>

        {isScheduleModalOpen && effectiveFinancial && (
          <ObligationScheduleModal
            target={{
              reconciliationKey: entry.reconciliationKey,
              invoiceId: effectiveFinancial.cxpInvoiceId,
              bsaleDocumentId: entry.bsaleDocumentId,
              folioLabel: entry.directExpense
                ? entry.documentFolio
                  ? `Folio ${entry.documentFolio}`
                  : entry.directExpense.concept
                : `FA ${entry.documentFolio ?? 'S/F'}`,
              supplierName:
                entry.bodegaSupplierName ||
                entry.bsaleSupplierName ||
                'Proveedor sin nombre',
              dueDate: effectiveFinancial.dueDateInfo.dueDate,
              pendingBalanceClp:
                resolveEffectiveOperableBalanceClp(effectiveFinancial),
              isFullyPaid: effectiveFinancial.financialBalance.isFullyPaid,
              scheduleInfo: effectiveFinancial.paymentSchedule,
            }}
            onClose={() => setIsScheduleModalOpen(false)}
            onSaved={(reconciliationKey, resolved) => {
              setLocalFinancial(prev =>
                prev ? { ...prev, paymentSchedule: resolved } : prev,
              )
              onScheduleUpdated?.(reconciliationKey, resolved)
              setScheduleFeedback({
                tone: 'emerald',
                message: 'Programación actualizada.',
              })
              router.refresh()
            }}
          />
        )}

        {showAssociatedDocs && (
          <AssociatedDocumentsModal
            entry={entry}
            cacheScope={effectiveCacheScope}
            onClose={() => setShowAssociatedDocs(false)}
          />
        )}

        {viewer && (
          <PurchaseOrderInvoiceViewerModal
            key={`${viewer.kind}:${viewer.initialDocumentId ?? viewer.documents[0]?.id ?? 'doc'}`}
            correlative={viewer.correlative}
            supplierName={viewer.supplierName}
            documents={viewer.documents}
            initialDocumentId={viewer.initialDocumentId}
            loadSignedUrl={loadViewerSignedUrl}
            onClose={() => setViewer(null)}
          />
        )}

        <DueDateEditModal
          target={
            isDueDateModalOpen
              ? {
                  reconciliationKey: entry.reconciliationKey,
                  folioTitle,
                  supplierDisplayName,
                  issueDate:
                    entry.dates.siiEmissionDate ??
                    entry.dates.receiptDocumentDates[0] ??
                    null,
                  candidateId: effectiveFinancial?.cxpCandidateId ?? null,
                  invoiceId: effectiveFinancial?.cxpInvoiceId ?? null,
                  bsaleDocumentId: entry.bsaleDocumentId,
                  dueDateInfo: effectiveFinancial?.dueDateInfo ?? null,
                }
              : null
          }
          onClose={() => setIsDueDateModalOpen(false)}
          onSaved={({ dueDateInfo: nextDueDateInfo, cxpInvoiceId: resolvedInvoiceId }) => {
            setLocalFinancial(prev =>
              prev
                ? {
                    ...prev,
                    cxpInvoiceId: resolvedInvoiceId,
                    dueDateInfo: nextDueDateInfo,
                  }
                : prev,
            )
            onDueDateUpdated?.(entry.reconciliationKey, {
              dueDateInfo: nextDueDateInfo,
              cxpInvoiceId: resolvedInvoiceId,
            })
            setDueDateDraft(nextDueDateInfo.dueDate ?? '')
            setDueDateFeedback({
              tone: 'emerald',
              message: nextDueDateInfo.dueDate
                ? `Vencimiento confirmado: ${formatCivilDate(nextDueDateInfo.dueDate)}.`
                : 'Vencimiento actualizado.',
            })
            onFinancialUpdated?.()
            router.refresh()
          }}
        />

        <RecognizeDebtModal
          targets={
            isRecognizeDebtModalOpen && entry.bsaleDocumentId !== null
              ? [
                  {
                    reconciliationKey: entry.reconciliationKey,
                    bsaleDocumentId: entry.bsaleDocumentId,
                    folioTitle,
                    supplierDisplayName,
                    amountClp:
                      resolveEffectiveOperableBalanceClp(effectiveFinancial),
                  },
                ]
              : []
          }
          onClose={() => setIsRecognizeDebtModalOpen(false)}
          onSuccess={({ invoiceIds }) => {
            const recognizedId = invoiceIds[0] ?? null
            setLocalFinancial(prev =>
              prev
                ? {
                    ...prev,
                    cxpInvoiceId: recognizedId ?? prev.cxpInvoiceId,
                    cxpValidationStatus: 'VALIDATED',
                    financialBalance: {
                      ...prev.financialBalance,
                      accreditationStatus: 'ACCREDITED_OPEN_BALANCE',
                      accreditationLabel: 'Por pagar',
                      isBalanceAccredited: true,
                      currentBalanceClp:
                        resolveEffectiveOperableBalanceClp(prev),
                    },
                  }
                : prev,
            )
            onFinancialUpdated?.()
            router.refresh()
          }}
        />

        <QuickSupplierModal
          open={quickSupplierOpen}
          onClose={() => setQuickSupplierOpen(false)}
          onCreated={() => {
            setQuickSupplierOpen(false)
            setServiceSupplierMissing(false)
            setServiceError(null)
          }}
        />
      </aside>
    </div>
  )
}

export function BsaleReconciliationDetailPanel({
  entry,
  financial,
  cacheScope,
  onClose,
  onFinancialUpdated,
  onDirectExpensePaymentUpdated,
  onScheduleUpdated,
  onDueDateUpdated,
}: BsaleReconciliationDetailPanelProps & { cacheScope?: string }) {
  if (!entry) return null
  return (
    <BsaleReconciliationDetailPanelContent
      key={`${entry.reconciliationKey}:${financial?.dueDateInfo.dueDate ?? ''}:${financial?.paymentSchedule.scheduledPaymentDate ?? ''}:${financial?.paymentSchedule.totalScheduledClp ?? 0}:${financial?.paymentSchedule.activeCount ?? 0}`}
      entry={entry}
      financial={financial}
      cacheScope={cacheScope}
      onClose={onClose}
      onFinancialUpdated={onFinancialUpdated}
      onDirectExpensePaymentUpdated={onDirectExpensePaymentUpdated}
      onScheduleUpdated={onScheduleUpdated}
      onDueDateUpdated={onDueDateUpdated}
    />
  )
}
