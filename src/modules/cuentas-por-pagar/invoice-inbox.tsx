'use client'

import { resolveUndocumentedHistoricalCreditClp } from './historical-credit-display'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Clock,
  CreditCard,
  ExternalLink,
  FilterX,
  FolderOpen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import {
  getCxpBsaleSyncStatusAction,
  getCxpDirectExpenseInboxEntry,
  getCxpWarehouseReceiptDocuments,
  syncCxpBsaleThirdPartyDocumentsAction,
} from '@/app/actions/cuentas-por-pagar'
import {
  OperationalTableResizeHandle,
  OperationalTableSortIndicator,
  useOperationalTableWidths,
  type OperationalTableColumn,
} from '@/components/ui/operational-table'
import { formatCivilDate, formatInstantInSantiago } from '@/lib/datetime'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import type {
  BsaleBodegaReconciliationReport,
  ReconciledInvoiceEntry,
} from './bsale-bodega-reconciliation'
import {
  resolveEffectiveOperableBalanceClp,
  type BsaleFinancialSummaryCounts,
  type InvoiceFinancialStatusOverlay,
  type ResolvedPaymentScheduleInfo,
} from './bsale-financial-balance-resolver'
import {
  BulkScheduleModal,
  ObligationScheduleModal,
  ScheduleTimingBadge,
  type BulkScheduleCandidate,
  type ObligationScheduleTarget,
} from './payment-schedule-modals'
import {
  DueDateEditModal,
  type DueDateModalTarget,
} from './due-date-edit-modal'
import {
  RecognizeDebtModal,
  type RecognizeDebtTarget,
} from './recognize-debt-modal'
import {
  GroupedPaymentModal,
  type GroupedPaymentCandidate,
} from './grouped-payment-modal'
import type { CxpBsaleSyncStatusSummary } from './cxp-bsale-sync-service'
import { BsaleReconciliationDetailPanel } from './bsale-reconciliation-detail-panel'
import { AssociatedDocumentsModal } from './associated-documents-modal'
import {
  buildCxpCacheScope,
  getCachedCxpUiState,
  invalidateCxpReceiptDocsCache,
  MAX_INITIAL_PREFETCH_INVOICES,
  MAX_PREFETCH_CONCURRENCY,
  prefetchWarehouseDocsCached,
  runWithConcurrency,
  setCachedCxpUiState,
} from './cxp-cache'
import { DirectExpenseModal } from './direct-expense-modal'
import {
  buildBsaleSupplierFilterOptions,
  calculateOverdueDebtPercentage,
  extractBodegaIncidentsFromReport,
  extractCombinedInboxEntriesFromReport,
  filterAndPaginateBsaleInvoices,
  filterBodegaIncidents,
  formatChileanPercentage,
  formatOperationalInboxTabLabel,
  formatSignedClpDifference,
  getLatestReceiptReceivedDate,
  hasRegisteredReception,
  isHistoricalUnreconciledEntry,
  resolveFinancialInboxGroup,
  resolveMonetaryReconciliationBadge,
  resolveOperationalInboxTab,
  resolvePendingBalanceClp,
  resolvePhysicalReceptionBadge,
  summarizeFinancialInboxGroups,
  type BsaleBadgeTone,
  type BsaleInvoiceSortColumn,
  type BsaleReconciliationFilterValue,
  type FinancialPrimaryFilterValue,
} from './bsale-reconciliation-view-model'
import { formatClp, formatRut } from './validation-rules'

const TABLE_PREFS_KEY = 'mym:cxp-bsale-reconciliation:table-v5'

type InboxTabValue = FinancialPrimaryFilterValue

const CXP_BSALE_COLUMNS: OperationalTableColumn[] = [
  {
    id: 'select',
    defaultWidth: 34,
    minWidth: 34,
    maxWidth: 34,
    sortable: false,
  },
  {
    id: 'emissionDate',
    defaultWidth: 92,
    minWidth: 78,
    maxWidth: 130,
    sortable: true,
    sortKey: 'emissionDate',
    sortType: 'date',
  },
  {
    id: 'receiptDate',
    defaultWidth: 104,
    minWidth: 90,
    maxWidth: 140,
    sortable: true,
    sortKey: 'receiptDate',
    sortType: 'date',
  },
  {
    id: 'supplier',
    defaultWidth: 230,
    minWidth: 150,
    maxWidth: 420,
    sortable: true,
    sortKey: 'supplier',
    sortType: 'text',
  },
  {
    id: 'folio',
    defaultWidth: 92,
    minWidth: 76,
    maxWidth: 140,
    sortable: true,
    sortKey: 'folio',
    sortType: 'number',
  },
  {
    id: 'dueDate',
    defaultWidth: 112,
    minWidth: 96,
    maxWidth: 145,
    sortable: true,
    sortKey: 'dueDate',
    sortType: 'date',
  },
  {
    id: 'siiAmount',
    defaultWidth: 128,
    minWidth: 110,
    maxWidth: 180,
    sortable: true,
    sortKey: 'siiAmount',
    sortType: 'number',
  },
  {
    id: 'creditNoteAmount',
    defaultWidth: 124,
    minWidth: 100,
    maxWidth: 160,
    sortable: true,
    sortKey: 'creditNoteAmount',
    sortType: 'number',
  },
  {
    id: 'receivedAmount',
    defaultWidth: 132,
    minWidth: 112,
    maxWidth: 180,
    sortable: true,
    sortKey: 'receivedAmount',
    sortType: 'number',
  },
  {
    id: 'paidAmount',
    defaultWidth: 118,
    minWidth: 100,
    maxWidth: 170,
    sortable: true,
    sortKey: 'paidAmount',
    sortType: 'number',
  },
  {
    id: 'difference',
    defaultWidth: 176,
    minWidth: 136,
    maxWidth: 230,
    sortable: true,
    sortKey: 'difference',
    sortType: 'number',
  },
  {
    id: 'pendingBalance',
    defaultWidth: 140,
    minWidth: 116,
    maxWidth: 185,
    sortable: true,
    sortKey: 'pendingBalance',
    sortType: 'number',
  },
  {
    id: 'scheduledPaymentDate',
    defaultWidth: 156,
    minWidth: 116,
    maxWidth: 195,
    sortable: true,
    sortKey: 'scheduledPaymentDate',
    sortType: 'date',
  },
  {
    id: 'effectivePaymentDate',
    defaultWidth: 144,
    minWidth: 112,
    maxWidth: 190,
    sortable: true,
    sortKey: 'effectivePaymentDate',
    sortType: 'date',
  },
  {
    id: 'financialStatus',
    defaultWidth: 146,
    minWidth: 116,
    maxWidth: 210,
    sortable: true,
    sortKey: 'financialStatus',
    sortType: 'text',
  },
  {
    id: 'monetaryStatus',
    defaultWidth: 132,
    minWidth: 112,
    maxWidth: 200,
    sortable: true,
    sortKey: 'monetaryStatus',
    sortType: 'text',
  },
  {
    id: 'receptionStatus',
    defaultWidth: 144,
    minWidth: 116,
    maxWidth: 210,
    sortable: true,
    sortKey: 'receptionStatus',
    sortType: 'text',
  },
]

const COLUMN_BY_ID = Object.fromEntries(
  CXP_BSALE_COLUMNS.map(col => [col.id, col]),
) as Record<string, OperationalTableColumn>

function semanticTextToneClass(tone: BsaleBadgeTone): string {
  switch (tone) {
    case 'emerald':
      return 'text-emerald-700 dark:text-emerald-400'
    case 'amber':
      return 'text-amber-700 dark:text-amber-400'
    case 'sky':
      return 'text-sky-700 dark:text-sky-400'
    case 'red':
      return 'text-red-700 dark:text-red-400'
    default:
      return 'text-theme-text-muted'
  }
}

function resolveCompactFinancialState(
  overlay: InvoiceFinancialStatusOverlay | undefined,
): { label: string; tone: BsaleBadgeTone; title: string } {
  if (!overlay) {
    return {
      label: 'Sin clasificar',
      tone: 'slate',
      title: 'No figura en Excel · No presunta impaga',
    }
  }

  const { financialBalance } = overlay
  switch (financialBalance.accreditationStatus) {
    case 'HISTORICAL_EXCEL_PAID': {
      const ev = financialBalance.historicalExcelEvidence
      const basis =
        ev?.paymentDateBasis === 'EXCEL_COLUMN_H' ? 'Informada' : 'Asumida'
      return {
        label: 'Pagadas según Excel',
        tone: 'emerald',
        title: `Pagada según Excel · Ref. ${ev?.referencePaymentDate ? formatCivilDate(ev.referencePaymentDate) : '—'} (${basis})`,
      }
    }
    case 'HISTORICAL_EXCEL_PENDING': {
      const ev = financialBalance.historicalPendingExcelEvidence
      const detail =
        ev && ev.creditNoteAmountClp > 0
          ? `Orig. ${formatClp(ev.originalAmountClp)} − NC ${formatClp(ev.creditNoteAmountClp)}`
          : 'Saldo según Excel col. K · Sin validar ERP'
      return {
        label: 'Por pagar según Excel',
        tone: 'amber',
        title: detail,
      }
    }
    case 'ACCREDITED_PAID':
      return {
        label: 'Pagada (ERP)',
        tone: 'emerald',
        title: financialBalance.accreditationDetail || 'Pagada y validada en ERP',
      }
    case 'ACCREDITED_PARTIAL_BALANCE':
      return {
        label: 'Abono parcial (ERP)',
        tone: 'sky',
        title:
          financialBalance.accreditationDetail ||
          'Obligación validada en ERP con abono parcial',
      }
    case 'ACCREDITED_OPEN_BALANCE':
      return {
        label: 'Confirmada (ERP)',
        tone: 'sky',
        title: 'Obligación validada pendiente en ERP',
      }
    case 'BLOCKED_BY_DISCREPANCY':
      return {
        label: 'Bloqueo doc.',
        tone: 'amber',
        title:
          financialBalance.accreditationDetail ||
          'Sin clasificar por discrepancia documental',
      }
    default:
      return {
        label: 'Sin clasificar',
        tone: 'slate',
        title: 'No figura en Excel · No presunta impaga',
      }
  }
}

function resolveCompactMonetaryLabel(entry: ReconciledInvoiceEntry): string {
  if (entry.directExpense) return 'No aplica'
  if (entry.monetary.status === 'EXACT_MATCH') return 'Exacta'
  if (entry.monetary.status === 'AMOUNT_DIFFERENCE') return 'Diferencia'
  if (entry.category === 'BSALE_INVOICE_WITHOUT_RECEIPT_HISTORICAL') {
    return 'Histórica'
  }
  if (entry.category === 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL') {
    return 'Sin cruce'
  }
  return 'No comparable'
}

function resolveCompactReceptionLabel(entry: ReconciledInvoiceEntry): string {
  if (entry.directExpense) return 'No aplica'
  if (entry.receptionStatus === 'COMPLETE') return 'Completa'
  if (entry.receptionStatus === 'PARTIAL') return 'Parcial'
  if (entry.receptionStatus === 'PENDING_DOCUMENT_LINK') return 'Vínculo pend.'
  if (entry.isHistoricalPreErpReceipts) return 'Histórica'
  return 'Sin recepción'
}

function adjustmentStatusLabel(status: string, isHistorical: boolean): string {
  if (isHistorical || status === 'CROSSCHECKED_EXCEL_BSALE') {
    return 'Histórica Excel'
  }
  if (status === 'VERIFIED_TAX_REFERENCE') return 'Validada automáticamente'
  return 'Evidencia tributaria'
}

export function InvoiceInbox({
  companyId,
  cacheUserKey,
  report,
  financialByKey,
  financialCounts,
  initialSyncStatus,
}: {
  companyId?: string | null
  cacheUserKey?: string | null
  report: BsaleBodegaReconciliationReport
  financialByKey?: Record<string, InvoiceFinancialStatusOverlay>
  financialCounts?: BsaleFinancialSummaryCounts
  initialSyncStatus?: CxpBsaleSyncStatusSummary
}) {
  const cacheScope = useMemo(
    () => buildCxpCacheScope({ companyId: companyId ?? report.companyId, userKey: cacheUserKey }),
    [companyId, report.companyId, cacheUserKey],
  )
  const initialUiState = useMemo(() => getCachedCxpUiState(cacheScope), [cacheScope])

  const router = useRouter()
  const [syncStatus, setSyncStatus] = useState<CxpBsaleSyncStatusSummary>(
    initialSyncStatus ?? {
      lastSuccessfulSyncAt: null,
      activeStatus: null,
      lastErrorMessage: null,
      lastErrorAt: null,
      isStaleOver2Hours: true,
    },
  )
  const [isTriggeringSync, setIsTriggeringSync] = useState(false)
  const [syncActionError, setSyncActionError] = useState<string | null>(null)
  const [directExpenseOpen, setDirectExpenseOpen] = useState(false)
  const [directEntryOverrides, setDirectEntryOverrides] = useState<
    Record<string, ReconciledInvoiceEntry>
  >({})
  const [directOverlayOverrides, setDirectOverlayOverrides] = useState<
    Record<string, InvoiceFinancialStatusOverlay>
  >({})

  const [activeTab, setActiveTab] = useState<InboxTabValue>(
    (initialUiState?.activeTab as InboxTabValue) ?? 'TO_PAY',
  )
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false)
  const [searchQuery, setSearchQuery] = useState(initialUiState?.searchQuery ?? '')
  const [supplierRut, setSupplierRut] = useState(initialUiState?.supplierRut ?? 'ALL')
  const [folioQuery, setFolioQuery] = useState(initialUiState?.folioQuery ?? '')
  const [dateFrom, setDateFrom] = useState(initialUiState?.dateFrom ?? '')
  const [dateTo, setDateTo] = useState(initialUiState?.dateTo ?? '')
  const [receiptDateFrom, setReceiptDateFrom] = useState(initialUiState?.receiptDateFrom ?? '')
  const [receiptDateTo, setReceiptDateTo] = useState(initialUiState?.receiptDateTo ?? '')
  const [reconciliationFilter, setReconciliationFilter] =
    useState<BsaleReconciliationFilterValue>(
      (initialUiState?.reconciliationFilter as BsaleReconciliationFilterValue) ?? 'ALL',
    )
  const [sortColumn, setSortColumn] =
    useState<BsaleInvoiceSortColumn>(
      (initialUiState?.sortColumn as BsaleInvoiceSortColumn) ?? 'emissionDate',
    )
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>(
    initialUiState?.sortDirection ?? 'desc',
  )
  const [page, setPage] = useState(initialUiState?.page ?? 1)
  const [pageSize, setPageSize] = useState(50)
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(null)
  const [associatedDocsEntry, setAssociatedDocsEntry] =
    useState<ReconciledInvoiceEntry | null>(null)
  const [expandedAdjustmentKey, setExpandedAdjustmentKey] = useState<string | null>(null)
  const [rawSelectedKeys, setSelectedKeys] = useState<string[]>([])
  const [scheduleOverrides, setScheduleOverrides] = useState<
    Record<string, ResolvedPaymentScheduleInfo>
  >({})
  const [dueDateOverrides, setDueDateOverrides] = useState<
    Record<
      string,
      {
        dueDateInfo: InvoiceFinancialStatusOverlay['dueDateInfo']
        cxpInvoiceId: string | null
      }
    >
  >({})
  const [isBulkScheduleModalOpen, setIsBulkScheduleModalOpen] = useState(false)
  const [isGroupedPaymentModalOpen, setIsGroupedPaymentModalOpen] =
    useState(false)
  const [singleScheduleTarget, setSingleScheduleTarget] =
    useState<ObligationScheduleTarget | null>(null)
  const [dueDateModalTarget, setDueDateModalTarget] =
    useState<DueDateModalTarget | null>(null)
  const [isRecognizeDebtModalOpen, setIsRecognizeDebtModalOpen] =
    useState(false)

  // Restore scroll position & persist UI state in memory cache
  useEffect(() => {
    const saved = getCachedCxpUiState(cacheScope)
    if (saved && saved.scrollY > 0) {
      requestAnimationFrame(() => window.scrollTo({ top: saved.scrollY, behavior: 'auto' }))
    }
    const handleScroll = () => {
      const current = getCachedCxpUiState(cacheScope)
      if (current) {
        setCachedCxpUiState(cacheScope, { ...current, scrollY: window.scrollY })
      }
    }
    window.addEventListener('scroll', handleScroll, { passive: true })
    return () => window.removeEventListener('scroll', handleScroll)
  }, [cacheScope])

  useEffect(() => {
    setCachedCxpUiState(cacheScope, {
      activeTab,
      searchQuery,
      supplierRut,
      folioQuery,
      dateFrom,
      dateTo,
      receiptDateFrom,
      receiptDateTo,
      reconciliationFilter,
      page,
      sortColumn,
      sortDirection,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    })
  }, [
    cacheScope,
    activeTab,
    searchQuery,
    supplierRut,
    folioQuery,
    dateFrom,
    dateTo,
    receiptDateFrom,
    receiptDateTo,
    reconciliationFilter,
    page,
    sortColumn,
    sortDirection,
  ])

  const {
    widths,
    setColumnWidth,
    persist: persistWidths,
    reset: resetWidths,
  } = useOperationalTableWidths(TABLE_PREFS_KEY, CXP_BSALE_COLUMNS)

  useEffect(() => {
    setDirectEntryOverrides({})
    setDirectOverlayOverrides({})
  }, [report, financialByKey])

  const effectiveReport = useMemo(() => {
    const overrideEntries = Object.values(directEntryOverrides)
    if (overrideEntries.length === 0) return report
    const byKey = new Map(
      report.entries.map(entry => [entry.reconciliationKey, entry]),
    )
    for (const entry of overrideEntries) {
      byKey.set(entry.reconciliationKey, entry)
    }
    return { ...report, entries: Array.from(byKey.values()) }
  }, [report, directEntryOverrides])

  const combinedFinancialByKey = useMemo(() => {
    if (Object.keys(directOverlayOverrides).length === 0) return financialByKey
    return {
      ...(financialByKey ?? {}),
      ...directOverlayOverrides,
    }
  }, [financialByKey, directOverlayOverrides])

  const inboxEntries = useMemo(
    () => extractCombinedInboxEntriesFromReport(effectiveReport),
    [effectiveReport],
  )

  const bodegaIncidents = useMemo(
    () => extractBodegaIncidentsFromReport(report),
    [report],
  )

  const supplierOptions = useMemo(
    () => buildBsaleSupplierFilterOptions(inboxEntries),
    [inboxEntries],
  )

  const effectiveFinancialByKey = useMemo(() => {
    if (!combinedFinancialByKey) return undefined
    const scheduleKeys = Object.keys(scheduleOverrides)
    const dueDateKeys = Object.keys(dueDateOverrides)
    if (scheduleKeys.length === 0 && dueDateKeys.length === 0) {
      return combinedFinancialByKey
    }
    const merged: Record<string, InvoiceFinancialStatusOverlay> = {}
    for (const [key, overlay] of Object.entries(combinedFinancialByKey)) {
      const schedOv = scheduleOverrides[key]
      const dueOv = dueDateOverrides[key]
      if (schedOv || dueOv) {
        merged[key] = {
          ...overlay,
          ...(schedOv ? { paymentSchedule: schedOv } : {}),
          ...(dueOv
            ? {
                dueDateInfo: dueOv.dueDateInfo,
                cxpInvoiceId: dueOv.cxpInvoiceId ?? overlay.cxpInvoiceId,
              }
            : {}),
        }
      } else {
        merged[key] = overlay
      }
    }
    return merged
  }, [combinedFinancialByKey, scheduleOverrides, dueDateOverrides])

  const financialSummary = useMemo(
    () => summarizeFinancialInboxGroups(inboxEntries, effectiveFinancialByKey),
    [inboxEntries, effectiveFinancialByKey],
  )

  const financialPrimaryFilter: FinancialPrimaryFilterValue = activeTab
  const isGlobalSearchActive = searchQuery.trim() !== ''

  const paginated = useMemo(
    () =>
      filterAndPaginateBsaleInvoices(inboxEntries, {
        searchQuery,
        supplierRut,
        folioQuery,
        dateFrom,
        dateTo,
        receiptDateFrom,
        receiptDateTo,
        financialPrimaryFilter,
        reconciliationFilter,
        sortColumn,
        sortDirection,
        page,
        pageSize,
        financialByKey: effectiveFinancialByKey,
      }),
    [
      inboxEntries,
      searchQuery,
      supplierRut,
      folioQuery,
      dateFrom,
      dateTo,
      receiptDateFrom,
      receiptDateTo,
      financialPrimaryFilter,
      reconciliationFilter,
      sortColumn,
      sortDirection,
      page,
      pageSize,
      effectiveFinancialByKey,
    ],
  )

  // Bounded background prefetch for first 4 visible rows (max concurrency 2, metadata only)
  useEffect(() => {
    const targets = paginated.items
      .slice(0, MAX_INITIAL_PREFETCH_INVOICES)
      .filter(entry => entry.hasBodegaAttachment && entry.receipts.length > 0)
      .map(entry => entry.receipts.map(r => r.receiptId))

    if (targets.length === 0) return

    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      void runWithConcurrency(targets, MAX_PREFETCH_CONCURRENCY, async receiptIds => {
        if (cancelled) return
        await prefetchWarehouseDocsCached(cacheScope, receiptIds, () =>
          getCxpWarehouseReceiptDocuments(receiptIds),
        )
      })
    }, 150)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [cacheScope, paginated.items])

  const eligibleKeySet = useMemo(() => {
    const keys = new Set<string>()
    for (const entry of inboxEntries) {
      const overlay = effectiveFinancialByKey?.[entry.reconciliationKey]
      if (resolveEffectiveOperableBalanceClp(overlay) > 0) {
        keys.add(entry.reconciliationKey)
      }
    }
    return keys
  }, [inboxEntries, effectiveFinancialByKey])

  const selectedKeys = useMemo(
    () => rawSelectedKeys.filter(key => eligibleKeySet.has(key)),
    [rawSelectedKeys, eligibleKeySet],
  )

  const selectedKeySet = useMemo(
    () => new Set(selectedKeys),
    [selectedKeys],
  )

  const selectedTotalPendingClp = useMemo(() => {
    let total = 0
    for (const key of selectedKeySet) {
      const pending = resolveEffectiveOperableBalanceClp(
        effectiveFinancialByKey?.[key],
      )
      if (pending > 0) {
        total += pending
      }
    }
    return total
  }, [selectedKeySet, effectiveFinancialByKey])

  const pageEligibleKeys = useMemo(
    () =>
      paginated.items
        .map(e => e.reconciliationKey)
        .filter(key => eligibleKeySet.has(key)),
    [paginated.items, eligibleKeySet],
  )

  const allPageEligibleSelected =
    pageEligibleKeys.length > 0 &&
    pageEligibleKeys.every(key => selectedKeySet.has(key))

  const bulkScheduleCandidates = useMemo<BulkScheduleCandidate[]>(() => {
    if (selectedKeys.length === 0) return []
    const entryByKey = new Map(inboxEntries.map(e => [e.reconciliationKey, e]))
    const list: BulkScheduleCandidate[] = []
    for (const key of selectedKeys) {
      const entry = entryByKey.get(key)
      const overlay = effectiveFinancialByKey?.[key]
      if (!entry || !overlay) continue
      const pendingClp = resolveEffectiveOperableBalanceClp(overlay)
      const supplierName =
        entry.bodegaSupplierName ||
        entry.bsaleSupplierName ||
        'Proveedor sin nombre'
      const folioLabel = entry.directExpense
        ? entry.documentFolio
          ? `Folio ${entry.documentFolio}`
          : entry.directExpense.concept
        : `FA ${entry.documentFolio ?? 'S/F'}`
      list.push({
        reconciliationKey: key,
        invoiceId: overlay.cxpInvoiceId,
        bsaleDocumentId: entry.bsaleDocumentId,
        folioLabel,
        supplierName,
        pendingBalanceClp: Math.round(pendingClp),
        alreadyScheduledClp: overlay.paymentSchedule.totalScheduledClp,
        availableToScheduleClp: overlay.paymentSchedule.availableToScheduleClp,
      })
    }
    return list
  }, [selectedKeys, inboxEntries, effectiveFinancialByKey])

  const selectedRecognizableTargets = useMemo<RecognizeDebtTarget[]>(() => {
    if (selectedKeys.length === 0) return []
    const entryByKey = new Map(inboxEntries.map(e => [e.reconciliationKey, e]))
    const list: RecognizeDebtTarget[] = []
    for (const key of selectedKeys) {
      const entry = entryByKey.get(key)
      const overlay = effectiveFinancialByKey?.[key]
      if (!entry || !overlay || entry.bsaleDocumentId === null) continue
      if (overlay.cxpInvoiceId || overlay.financialBalance.isFullyPaid) continue
      if (resolveFinancialInboxGroup(overlay) !== 'UNCLASSIFIED') continue
      const amountClp = resolveEffectiveOperableBalanceClp(overlay)
      if (amountClp <= 0) continue
      const supplierName =
        entry.bodegaSupplierName ||
        entry.bsaleSupplierName ||
        'Proveedor sin nombre'
      const folioPrefix = entry.codeSii === '34' ? 'FE' : 'FA'
      list.push({
        reconciliationKey: key,
        bsaleDocumentId: entry.bsaleDocumentId,
        folioTitle: entry.documentFolio
          ? `${folioPrefix} ${entry.documentFolio}`
          : `${folioPrefix} S/F`,
        supplierDisplayName: supplierName,
        amountClp: Math.round(amountClp),
      })
    }
    return list
  }, [selectedKeys, inboxEntries, effectiveFinancialByKey])

  const groupedPaymentSelection = useMemo(() => {
    if (selectedKeys.length === 0) {
      return {
        candidates: [] as GroupedPaymentCandidate[],
        canRegister: false,
        reason: null as string | null,
      }
    }
    const entryByKey = new Map(inboxEntries.map(e => [e.reconciliationKey, e]))
    const list: GroupedPaymentCandidate[] = []
    const supplierIds = new Set<string>()
    let missingSupplier = false
    let ambiguousSupplier = false

    for (const key of selectedKeys) {
      const entry = entryByKey.get(key)
      const overlay = effectiveFinancialByKey?.[key]
      if (!entry || !overlay) continue
      if (!entry.supplierId) {
        missingSupplier = true
        if (entry.supplierMasterMatchStatus === 'AMBIGUOUS') {
          ambiguousSupplier = true
        }
        continue
      }
      supplierIds.add(entry.supplierId)
      const pendingClp = resolveEffectiveOperableBalanceClp(overlay)
      const supplierName =
        entry.bodegaSupplierName ||
        entry.bsaleSupplierName ||
        'Proveedor sin nombre'
      const folioLabel = entry.directExpense
        ? entry.documentFolio
          ? `Folio ${entry.documentFolio}`
          : entry.directExpense.concept
        : `FA ${entry.documentFolio ?? 'S/F'}`
      list.push({
        reconciliationKey: key,
        invoiceId: overlay.cxpInvoiceId,
        bsaleDocumentId: entry.bsaleDocumentId,
        supplierId: entry.supplierId,
        supplierName,
        folioLabel,
        pendingBalanceClp: Math.round(pendingClp),
        scheduleItems: overlay.paymentSchedule.items,
      })
    }

    if (missingSupplier) {
      return {
        candidates: list,
        canRegister: false,
        reason: ambiguousSupplier
          ? 'Una o más obligaciones seleccionadas tienen coincidencia ambigua de RUT en el maestro de proveedores. Revise y unifique el proveedor en Adquisiciones → Proveedores antes de registrar el pago.'
          : 'Una o más obligaciones seleccionadas no tienen proveedor vinculado en el maestro. Cree o active el proveedor con el mismo RUT en Adquisiciones → Proveedores antes de registrar el pago.',
      }
    }
    if (supplierIds.size > 1) {
      return {
        candidates: list,
        canRegister: false,
        reason:
          'Seleccione obligaciones de un mismo beneficiario para registrar un pago agrupado.',
      }
    }
    return {
      candidates: list,
      canRegister: list.length > 0,
      reason: null,
    }
  }, [selectedKeys, inboxEntries, effectiveFinancialByKey])

  const filteredIncidents = useMemo(
    () =>
      filterBodegaIncidents(bodegaIncidents, {
        searchQuery,
        supplierRut,
        folioQuery,
        receiptDateFrom,
        receiptDateTo,
      }),
    [
      bodegaIncidents,
      searchQuery,
      supplierRut,
      folioQuery,
      receiptDateFrom,
      receiptDateTo,
    ],
  )

  const activeEntry = useMemo<ReconciledInvoiceEntry | null>(() => {
    if (!activeDetailKey) return null
    return (
      effectiveReport.entries.find(e => e.reconciliationKey === activeDetailKey) ??
      null
    )
  }, [activeDetailKey, effectiveReport.entries])

  const refreshDirectExpenseEntry = useCallback(async (invoiceId: string) => {
    const result = await getCxpDirectExpenseInboxEntry(invoiceId).catch(
      () => null,
    )
    if (!result?.ok) return
    setDirectEntryOverrides(prev => ({
      ...prev,
      [result.data.entry.reconciliationKey]: result.data.entry,
    }))
    setDirectOverlayOverrides(prev => ({
      ...prev,
      [result.data.overlay.reconciliationKey]: result.data.overlay,
    }))
  }, [])

  const totalTableWidth = useMemo(
    () =>
      CXP_BSALE_COLUMNS.reduce(
        (acc, col) => acc + (widths[col.id] ?? col.defaultWidth),
        0,
      ),
    [widths],
  )

  const advancedFilterCount = useMemo(() => {
    let count = 0
    if (folioQuery.trim() !== '') count++
    if (dateFrom !== '' || dateTo !== '') count++
    if (receiptDateFrom !== '' || receiptDateTo !== '') count++
    if (reconciliationFilter !== 'ALL') count++
    return count
  }, [
    folioQuery,
    dateFrom,
    dateTo,
    receiptDateFrom,
    receiptDateTo,
    reconciliationFilter,
  ])

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    supplierRut !== 'ALL' ||
    advancedFilterCount > 0

  const filteredTabSummary = useMemo(() => {
    const filtered = filterAndPaginateBsaleInvoices(inboxEntries, {
      searchQuery,
      supplierRut,
      folioQuery,
      dateFrom,
      dateTo,
      receiptDateFrom,
      receiptDateTo,
      // Tab metrics must be calculated from the complete filtered set.
      financialPrimaryFilter: 'ALL',
      reconciliationFilter,
      sortColumn,
      sortDirection,
      page: 1,
      pageSize: Math.max(1, inboxEntries.length),
      financialByKey: effectiveFinancialByKey,
    })
    return summarizeFinancialInboxGroups(
      filtered.allFilteredItems,
      effectiveFinancialByKey,
    )
  }, [
    inboxEntries,
    searchQuery,
    supplierRut,
    folioQuery,
    dateFrom,
    dateTo,
    receiptDateFrom,
    receiptDateTo,
    reconciliationFilter,
    sortColumn,
    sortDirection,
    effectiveFinancialByKey,
  ])

  const resetFilters = useCallback(() => {
    setSearchQuery('')
    setSupplierRut('ALL')
    setFolioQuery('')
    setDateFrom('')
    setDateTo('')
    setReceiptDateFrom('')
    setReceiptDateTo('')
    setReconciliationFilter('ALL')
    setPage(1)
  }, [])

  const selectTab = useCallback((tab: InboxTabValue) => {
    setActiveTab(tab)
    setPage(1)
    setSelectedKeys([])
  }, [])

  const handleSortColumn = useCallback(
    (colId: BsaleInvoiceSortColumn) => {
      if (sortColumn === colId) {
        setSortDirection(prev => (prev === 'desc' ? 'asc' : 'desc'))
      } else {
        setSortColumn(colId)
        setSortDirection(colId === 'supplier' ? 'asc' : 'desc')
      }
      setPage(1)
    },
    [sortColumn],
  )

  function renderSortableHeader(
    colId: BsaleInvoiceSortColumn,
    label: string,
    options?: {
      align?: 'left' | 'right' | 'center'
      title?: string
    },
  ) {
    const column = COLUMN_BY_ID[colId]
    const align = options?.align ?? 'left'
    const active = sortColumn === colId
    const isSectionEnd = colId === 'dueDate' || colId === 'pendingBalance'
    return (
      <th
        style={{ width: `${widths[colId] ?? column.defaultWidth}px` }}
        className={cn(
          'relative select-none border-r border-theme-border/50 px-2 py-1.5 align-middle last:border-r-0',
          isSectionEnd &&
            'border-r-2! border-r-slate-400! dark:border-r-slate-500!',
          align === 'right' && 'text-right',
          align === 'center' && 'text-center',
        )}
      >
        <button
          type="button"
          onClick={() => handleSortColumn(colId)}
          className={cn(
            'group flex w-full min-w-0 items-center gap-1 font-semibold uppercase tracking-wide transition-colors hover:text-theme-text',
            align === 'right'
              ? 'justify-end text-right'
              : align === 'center'
                ? 'justify-center text-center'
                : 'text-left',
            active && 'text-theme-accent',
          )}
          title={options?.title ?? `Ordenar por ${label}`}
        >
          <span className="min-w-0 whitespace-normal break-words leading-tight">
            {label}
          </span>
          <span className="shrink-0">
            <OperationalTableSortIndicator
              active={active}
              direction={active ? sortDirection : undefined}
            />
          </span>
        </button>
        <OperationalTableResizeHandle
          column={column}
          width={widths[colId] ?? column.defaultWidth}
          onResize={nextWidth => setColumnWidth(column, nextWidth)}
          onResizeEnd={persistWidths}
        />
      </th>
    )
  }

  const { counts } = report

  useEffect(() => {
    if (
      syncStatus.activeStatus !== 'RUNNING' &&
      syncStatus.activeStatus !== 'PENDING'
    ) {
      return
    }
    const timer = setInterval(async () => {
      const res = await getCxpBsaleSyncStatusAction().catch(() => null)
      if (res?.ok) {
        setSyncStatus(res.syncStatus)
        if (res.syncStatus.activeStatus === null) {
          router.refresh()
        }
      }
    }, 4000)
    return () => clearInterval(timer)
  }, [syncStatus.activeStatus, router])

  const handleTriggerBsaleSync = useCallback(async () => {
    if (isTriggeringSync) return
    setIsTriggeringSync(true)
    setSyncActionError(null)
    try {
      const res = await syncCxpBsaleThirdPartyDocumentsAction()
      if (!res.ok) {
        setSyncActionError(res.error)
      } else {
        setSyncStatus(res.syncStatus)
        if (res.syncStatus.activeStatus === null) {
          router.refresh()
        }
      }
    } catch (err) {
      setSyncActionError(
        err instanceof Error
          ? err.message
          : 'Error al solicitar sincronización de Bsale.',
      )
    } finally {
      setIsTriggeringSync(false)
    }
  }, [isTriggeringSync, router])

  return (
    <div className="flex w-full flex-col gap-1.5 md:h-[calc(100vh-5.75rem)]">
      {/* Encabezado compacto */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-theme-border pb-1.5">
        <div className="flex flex-wrap items-baseline gap-2 min-w-0">
          <h1 className="text-[15px] font-semibold tracking-tight text-theme-text">
            Cuentas por Pagar
          </h1>
          <span className="text-xs font-medium text-theme-text-muted">
            Caylo
          </span>
          <span className="hidden xl:inline text-[11px] text-theme-text-muted">
            · {financialSummary.totalInvoices} registros CxP ·{' '}
            {counts.deferredBsaleNotesTotal} notas 61/56 fuera de deuda
          </span>
        </div>

        <div
          role="region"
          aria-label="Indicadores financieros principales"
          className="flex flex-wrap items-baseline gap-x-3.5 gap-y-0.5 text-[11px]"
        >
          <div
            className="inline-flex items-baseline gap-1 whitespace-nowrap"
            title="Suma de todos los saldos pendientes reconocidos, independientemente de su recepción o programación."
          >
            <span className="text-theme-text-muted">Deuda total:</span>
            <span className="text-[12px] font-semibold tabular-nums text-theme-text">
              {formatClp(financialSummary.recognizedDebtTotalClp)}
            </span>
          </div>

          <div
            className="inline-flex items-baseline gap-1 whitespace-nowrap"
            title="Suma de saldos pendientes reconocidos con vencimiento confirmado anterior a la fecha actual de Chile (excluye vencimientos por confirmar o referenciales)."
          >
            <span className="text-theme-text-muted">Deuda atrasada:</span>
            <span className="text-[12px] font-semibold tabular-nums text-red-600 dark:text-red-400">
              {formatClp(financialSummary.overdueDebtTotalClp)}
            </span>
          </div>

          <div
            className="inline-flex items-baseline gap-1 whitespace-nowrap"
            title="Suma de los montos pendientes de las programaciones vigentes."
          >
            <span className="text-theme-text-muted">Deuda programada:</span>
            <span className="text-[12px] font-semibold tabular-nums text-blue-600 dark:text-blue-400">
              {formatClp(financialSummary.scheduledAmountTotalClp)}
            </span>
          </div>

          {(() => {
            const pct = calculateOverdueDebtPercentage(
              financialSummary.overdueDebtTotalClp,
              financialSummary.recognizedDebtTotalClp,
            )
            const barWidth = Math.min(100, Math.max(0, pct))
            return (
              <div
                className="inline-flex items-center gap-1.5 whitespace-nowrap"
                title="Porcentaje de deuda atrasada sobre la deuda total reconocida (deuda atrasada / deuda total × 100)."
              >
                <span className="text-theme-text-muted">% atrasada:</span>
                <span className="text-[12px] font-semibold tabular-nums text-red-600 dark:text-red-400">
                  {formatChileanPercentage(pct)}
                </span>
                <div
                  className="h-1.5 w-14 overflow-hidden rounded-full bg-red-100 dark:bg-red-950/60"
                  role="progressbar"
                  aria-label="Porcentaje de deuda atrasada"
                  aria-valuenow={Number(pct.toFixed(2))}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="h-full rounded-full bg-red-600 dark:bg-red-500 transition-[width] duration-300"
                    style={{ width: `${barWidth}%` }}
                  />
                </div>
              </div>
            )
          })()}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
          <span
            className="tabular-nums text-theme-text-muted"
            title={
              syncStatus.lastSuccessfulSyncAt
                ? `Última sincronización Bsale exitosa: ${formatInstantInSantiago(syncStatus.lastSuccessfulSyncAt)}`
                : 'Aún no se registra una sincronización Bsale exitosa'
            }
          >
            Bsale:{' '}
            {syncStatus.lastSuccessfulSyncAt
              ? formatInstantInSantiago(syncStatus.lastSuccessfulSyncAt)
              : 'Sin sincronizar'}
          </span>

          {(syncStatus.activeStatus === 'RUNNING' ||
            syncStatus.activeStatus === 'PENDING') && (
            <span className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400">
              <RefreshCw className="h-3 w-3 animate-spin" />
              {syncStatus.activeStatus === 'RUNNING'
                ? 'Sincronizando…'
                : 'En espera…'}
            </span>
          )}

          {(syncActionError || syncStatus.lastErrorMessage) && (
            <span
              className="inline-flex items-center gap-1 font-medium text-red-700 dark:text-red-400"
              title={syncActionError || syncStatus.lastErrorMessage || undefined}
            >
              <AlertTriangle className="h-3 w-3" />
              Error sync
            </span>
          )}

          {!syncActionError &&
            !syncStatus.lastErrorMessage &&
            !syncStatus.activeStatus &&
            syncStatus.isStaleOver2Hours && (
              <span
                className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400"
                title="Última sincronización Bsale con más de 2 horas de antigüedad"
              >
                <Clock className="h-3 w-3" />
                &gt;2 h
              </span>
            )}

          <button
            type="button"
            onClick={() => setDirectExpenseOpen(true)}
            className="inline-flex h-6.5 items-center gap-1.5 rounded bg-sky-600 px-2.5 text-[11px] font-semibold text-white transition-colors hover:bg-sky-700"
            title="Registrar un gasto directo sin factura (Pendiente o Pagado)"
          >
            <Plus className="h-3 w-3" />
            <span>Nuevo gasto</span>
          </button>

          <button
            type="button"
            onClick={handleTriggerBsaleSync}
            disabled={isTriggeringSync || syncStatus.activeStatus === 'RUNNING'}
            className="inline-flex h-6.5 items-center gap-1.5 rounded border border-theme-border bg-theme-surface px-2.5 text-[11px] font-medium text-theme-text transition-colors hover:bg-theme-surface-hover disabled:cursor-not-allowed disabled:opacity-55"
            title="Encolar sincronización de documentos de terceros (mes actual y anterior) desde Bsale"
          >
            <RefreshCw
              className={cn(
                'h-3 w-3 text-theme-text-muted',
                (isTriggeringSync || syncStatus.activeStatus === 'RUNNING') &&
                  'animate-spin',
              )}
            />
            <span>Sincronizar Bsale</span>
          </button>
        </div>
      </header>

      {/* Contenedor principal de pestañas, filtros y grilla */}
      <section className="flex min-h-0 flex-1 flex-col overflow-hidden border border-theme-border bg-theme-surface">
        {/* Barra de pestañas horizontales y filtros principales */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-theme-border bg-theme-surface-hover/50 px-3">
          <nav
            aria-label="Vistas de bandeja de Cuentas por Pagar"
            className="flex items-center gap-0.5 overflow-x-auto"
          >
            {(
              [
                {
                  id: 'SII_NO_RECEIPT',
                  label: 'Emitidas por SII',
                  count: filteredTabSummary.siiNoReceiptCount,
                  amount: filteredTabSummary.siiNoReceiptTotalClp,
                  amountTone: 'unrecognized',
                },
                {
                  id: 'TO_PAY',
                  label: 'Por pagar',
                  count: filteredTabSummary.toPayCount,
                  amount: filteredTabSummary.toPayTotalClp,
                  amountTone: 'default',
                },
                {
                  id: 'SCHEDULED',
                  label: 'Programados',
                  count: filteredTabSummary.scheduledCount,
                  amount: filteredTabSummary.scheduledTotalClp,
                  amountTone: 'scheduled',
                },
                {
                  id: 'PAID',
                  label: 'Pagadas',
                  count: filteredTabSummary.paidCount,
                  amount: filteredTabSummary.paidTotalClp,
                  amountTone: 'paid',
                },
                {
                  id: 'INCIDENTS',
                  label: 'Incidencias',
                  count:
                    filteredIncidents.length + filteredTabSummary.incidentsSiiCount,
                  amount: undefined,
                  amountTone: undefined,
                },
                {
                  id: 'ALL',
                  label: 'Todas',
                  count: filteredTabSummary.totalInvoices,
                  amount: undefined,
                  amountTone: undefined,
                },
              ] as const
            ).map(tab => {
              const isActive = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => selectTab(tab.id)}
                  className={cn(
                    '-mb-px inline-flex cursor-pointer items-center gap-1.5 rounded-t-md border border-b-0 px-3 py-1.5 text-[12px] whitespace-nowrap transition-colors',
                    isActive
                      ? 'border-emerald-300 bg-emerald-50 font-semibold text-emerald-900 shadow-[0_-1px_2px_rgba(16,185,129,0.12)] dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200'
                      : 'border-transparent font-medium text-theme-text-muted hover:bg-theme-surface/60 hover:text-theme-text',
                  )}
                >
                  <span>{tab.label}</span>
                  <span
                    className={cn(
                      'tabular-nums text-[11px]',
                      isActive
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-theme-text-muted',
                    )}
                  >
                    ({tab.count})
                  </span>
                  {tab.id === 'PAID' && hasActiveFilters && tab.amount !== undefined && (
                    <span
                      className="tabular-nums text-[10px] font-semibold text-emerald-700 dark:text-emerald-400"
                      title="Pagos registrados y acreditados en ERP. Los antecedentes históricos sin monto comprobable no se incluyen."
                    >
                      · {formatClp(tab.amount)} ERP
                    </span>
                  )}
                  {tab.id !== 'PAID' && tab.amount !== undefined && (
                    <span
                      className={cn(
                        'tabular-nums text-[10px] font-semibold',
                        tab.amountTone === 'unrecognized'
                          ? 'text-amber-700 dark:text-amber-400'
                          : tab.amountTone === 'scheduled'
                            ? 'text-sky-700 dark:text-sky-400'
                            : isActive
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : 'text-theme-text-muted',
                      )}
                    >
                      · {formatClp(tab.amount)}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>

          <div className="flex flex-wrap items-center gap-1.5 py-1.5 w-full xl:w-auto">
            {selectedKeySet.size > 0 && (
              <div
                role="region"
                aria-label="Acciones de selección múltiple"
                className="inline-flex h-7 items-center gap-1.5 rounded border border-sky-500/30 bg-sky-500/[0.08] px-2 text-[11px] whitespace-nowrap"
              >
                <span className="font-semibold tabular-nums text-sky-800 dark:text-sky-300">
                  {selectedKeySet.size} sel.
                </span>
                <span
                  className="text-sky-700/50 dark:text-sky-300/40"
                  aria-hidden="true"
                >
                  ·
                </span>
                <span className="font-bold tabular-nums text-sky-900 dark:text-sky-200">
                  {formatClp(selectedTotalPendingClp)}
                </span>
                {selectedRecognizableTargets.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsRecognizeDebtModalOpen(true)}
                    className="inline-flex h-5 items-center gap-1 rounded bg-amber-600 px-2 text-[10.5px] font-semibold text-white hover:bg-amber-700"
                    title="Reconocer financieramente las facturas seleccionadas sin clasificar"
                  >
                    <span>Reconocer deuda</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={!groupedPaymentSelection.canRegister}
                  onClick={() => setIsGroupedPaymentModalOpen(true)}
                  title={
                    groupedPaymentSelection.reason ??
                    'Registrar pago individual o agrupado del beneficiario'
                  }
                  className="inline-flex h-5 items-center gap-1 rounded bg-emerald-600 px-2 text-[10.5px] font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <CreditCard className="h-3 w-3" />
                  <span>Registrar pago</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsBulkScheduleModalOpen(true)}
                  className="inline-flex h-5 items-center gap-1 rounded bg-sky-600 px-2 text-[10.5px] font-semibold text-white hover:bg-sky-700"
                >
                  <Calendar className="h-3 w-3" />
                  <span>Programar pago</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedKeys([])}
                  title="Limpiar selección"
                  aria-label="Limpiar selección"
                  className="inline-flex h-5 items-center rounded border border-theme-border bg-theme-surface px-1.5 text-[10.5px] font-medium text-theme-text hover:bg-theme-surface-hover"
                >
                  Limpiar selección
                </button>
              </div>
            )}

            <label
              className={cn(
                'relative flex-1 sm:flex-none',
                selectedKeySet.size > 0 ? 'sm:w-44' : 'sm:w-56',
              )}
            >
              <span className="sr-only">
                Buscar por descripción, beneficiario, folio, proveedor, RUT u OC
              </span>
              <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-theme-text-muted" />
              <input
                value={searchQuery}
                onChange={e => {
                  setSearchQuery(e.target.value)
                  setPage(1)
                }}
                placeholder="Descripción, beneficiario, folio, proveedor, RUT, OC…"
                className={cn(
                  erpInputClass,
                  'h-7 w-full rounded pl-7 text-xs',
                  isGlobalSearchActive ? 'pr-7' : 'pr-2',
                )}
              />
              {isGlobalSearchActive && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    setPage(1)
                  }}
                  aria-label="Limpiar búsqueda"
                  title="Limpiar búsqueda y volver a la pestaña"
                  className="absolute right-1.5 top-1.5 inline-flex h-4 w-4 items-center justify-center rounded text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </label>

            {selectedKeySet.size === 0 && (
              <label className="sm:w-52">
                <span className="sr-only">Filtrar por proveedor</span>
                <select
                  value={supplierRut}
                  onChange={e => {
                    setSupplierRut(e.target.value)
                    setPage(1)
                  }}
                  className={cn(erpSelectClass, 'h-7 w-full rounded px-2 text-xs')}
                  aria-label="Filtrar por proveedor"
                >
                  <option value="ALL">
                    Todos los proveedores ({supplierOptions.length})
                  </option>
                  {supplierOptions.map(sup => (
                    <option key={sup.rutNormalized} value={sup.rutNormalized}>
                      {sup.supplierName} ({sup.invoiceCount})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <button
              type="button"
              onClick={() => setShowAdvancedFilters(prev => !prev)}
              aria-expanded={showAdvancedFilters}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded border px-2 text-[11px] font-medium transition-colors',
                showAdvancedFilters || advancedFilterCount > 0
                  ? 'border-theme-accent/60 bg-theme-accent/10 text-theme-text'
                  : 'border-theme-border bg-theme-surface text-theme-text-muted hover:bg-theme-surface-hover hover:text-theme-text',
              )}
              title="Mostrar u ocultar filtros avanzados"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Filtros</span>
              {advancedFilterCount > 0 && (
                <span className="tabular-nums font-semibold text-theme-accent">
                  ({advancedFilterCount})
                </span>
              )}
            </button>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                title="Limpiar filtros aplicados"
                className="inline-flex h-7 items-center gap-1 rounded border border-theme-border bg-theme-surface px-2 text-[11px] font-medium text-theme-text-muted transition-colors hover:bg-theme-surface-hover hover:text-theme-text"
              >
                <FilterX className="h-3.5 w-3.5" />
                <span>Limpiar</span>
              </button>
            )}

            {activeTab !== 'INCIDENTS' && (
              <button
                type="button"
                onClick={resetWidths}
                title="Restablecer anchos de columnas"
                aria-label="Restablecer anchos de columnas"
                className="inline-flex h-7 w-7 items-center justify-center rounded border border-theme-border bg-theme-surface text-theme-text-muted transition-colors hover:bg-theme-surface-hover hover:text-theme-text"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Panel discreto de filtros avanzados */}
        {showAdvancedFilters && (
          <div className="shrink-0 flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-theme-border bg-slate-50/60 px-3 py-2 text-xs dark:bg-slate-900/30">
            <label className="inline-flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-theme-text-muted">
                Folio
              </span>
              <input
                value={folioQuery}
                onChange={e => {
                  setFolioQuery(e.target.value)
                  setPage(1)
                }}
                placeholder="Ej. 163496"
                aria-label="Filtrar por folio"
                className={cn(erpInputClass, 'h-6.5 w-28 rounded px-2 font-mono text-xs')}
              />
            </label>

            {activeTab !== 'INCIDENTS' && (
              <div className="inline-flex items-center gap-1.5">
                <span className="text-[11px] font-medium text-theme-text-muted">
                  Emisión
                </span>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={e => {
                    setDateFrom(e.target.value)
                    setPage(1)
                  }}
                  aria-label="Fecha de emisión desde"
                  className={cn(erpInputClass, 'h-6.5 w-[124px] rounded px-1.5 text-xs')}
                />
                <span className="text-theme-text-muted">–</span>
                <input
                  type="date"
                  value={dateTo}
                  onChange={e => {
                    setDateTo(e.target.value)
                    setPage(1)
                  }}
                  aria-label="Fecha de emisión hasta"
                  className={cn(erpInputClass, 'h-6.5 w-[124px] rounded px-1.5 text-xs')}
                />
              </div>
            )}

            <div className="inline-flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-theme-text-muted">
                Recepción bodega
              </span>
              <input
                type="date"
                value={receiptDateFrom}
                onChange={e => {
                  setReceiptDateFrom(e.target.value)
                  setPage(1)
                }}
                aria-label="Fecha de recepción en bodega desde"
                className={cn(erpInputClass, 'h-6.5 w-[124px] rounded px-1.5 text-xs')}
              />
              <span className="text-theme-text-muted">–</span>
              <input
                type="date"
                value={receiptDateTo}
                onChange={e => {
                  setReceiptDateTo(e.target.value)
                  setPage(1)
                }}
                aria-label="Fecha de recepción en bodega hasta"
                className={cn(erpInputClass, 'h-6.5 w-[124px] rounded px-1.5 text-xs')}
              />
            </div>

            {activeTab !== 'INCIDENTS' && (
              <label className="inline-flex items-center gap-1.5">
                <span className="text-[11px] font-medium text-theme-text-muted">
                  Conciliación
                </span>
                <select
                  value={reconciliationFilter}
                  onChange={e => {
                    setReconciliationFilter(
                      e.target.value as BsaleReconciliationFilterValue,
                    )
                    setPage(1)
                  }}
                  aria-label="Filtrar por estado de conciliación"
                  className={cn(erpSelectClass, 'h-6.5 rounded px-2 text-xs')}
                >
                  <option value="ALL">
                    Todos los estados ({counts.totalBsaleInvoices})
                  </option>
                  <option value="MATCHED_ALL">
                    Conciliadas con Bodega ({counts.matchedInvoicesCount})
                  </option>
                  <option value="MONETARY_EXACT">
                    Coincidencia exacta $0 ({counts.monetaryExactMatchCount})
                  </option>
                  <option value="MONETARY_DIFFERENCE">
                    Con diferencia de monto ({counts.monetaryAmountDifferenceCount})
                  </option>
                  <option value="RECEPTION_COMPLETE">
                    Recepción completa (
                    {counts.byCategory.MATCHED_COMPLETE_EXACT +
                      counts.byCategory.MATCHED_COMPLETE_DIFFERENCE}
                    )
                  </option>
                  <option value="RECEPTION_PARTIAL">
                    Recepción parcial ({counts.receptionPartialCount})
                  </option>
                  <option value="NO_RECEIPT_OPERATIONAL">
                    Sin recepción · Período operativo (
                    {counts.bsaleInvoicesWithoutReceiptOperationalCount})
                  </option>
                  <option value="NO_RECEIPT_HISTORICAL">
                    Sin recepción · Históricas pre-Bodega (
                    {counts.bsaleInvoicesWithoutReceiptHistoricalCount})
                  </option>
                  {financialCounts &&
                    financialCounts.historicalExcelPaidCount > 0 && (
                      <option value="HISTORICAL_EXCEL_PAID">
                        Pagada históricamente · Excel (
                        {financialCounts.historicalExcelPaidCount})
                      </option>
                    )}
                </select>
              </label>
            )}
          </div>
        )}

            {isGlobalSearchActive && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-theme-border bg-sky-50/70 px-3 py-1 text-[11px] text-sky-900 dark:bg-sky-950/30 dark:text-sky-200">
                <span>
                  Búsqueda global en todas las pestañas:{' '}
                  <strong className="font-semibold tabular-nums">
                    {paginated.totalItems}
                  </strong>{' '}
                  {paginated.totalItems === 1 ? 'resultado' : 'resultados'} para{' '}
                  <strong className="font-semibold">
                    «{searchQuery.trim()}»
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    setPage(1)
                  }}
                  className="font-semibold text-sky-700 hover:underline dark:text-sky-300"
                >
                  Limpiar y volver a {formatOperationalInboxTabLabel(activeTab)}
                </button>
              </div>
            )}

            {/* Grilla de incidencias de Bodega (cuando aplica en pestaña Incidencias) */}
        {!isGlobalSearchActive &&
          activeTab === 'INCIDENTS' &&
          (filteredIncidents.length > 0 || paginated.totalItems === 0) && (
            <div
              className={cn(
                'overflow-auto border-x-2 border-x-emerald-300! dark:border-x-emerald-700/70!',
                paginated.totalItems > 0
                  ? 'shrink-0 max-h-[32vh] border-b border-theme-border'
                  : 'max-h-[68vh] flex-1 min-h-0 md:max-h-none',
              )}
            >
              <table
                aria-label="Incidencias de Bodega sin factura SII vinculada"
                className="w-full min-w-[820px] table-fixed border-separate border-spacing-0 text-left"
              >
              <colgroup>
                <col style={{ width: '28%' }} />
                <col style={{ width: '11%' }} />
                <col style={{ width: '13%' }} />
                <col style={{ width: '11%' }} />
                <col style={{ width: '11%' }} />
                <col style={{ width: '12%' }} />
                <col style={{ width: '14%' }} />
              </colgroup>
              <thead className="text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-theme-text-muted [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:border-r [&_th]:border-theme-border [&_th]:bg-slate-50 [&_th]:px-2 [&_th]:py-1.5 [&_th]:last:border-r-0 dark:[&_th]:bg-theme-surface">
                <tr>
                  <th>Proveedor</th>
                  <th>Documento</th>
                  <th>OC</th>
                  <th>Fecha recepción</th>
                  <th>Fecha documental</th>
                  <th className="text-right">Monto</th>
                  <th>Incidencia</th>
                </tr>
              </thead>
              <tbody className="text-[12.5px] [&_td]:border-b [&_td]:border-r [&_td]:border-theme-border/60 [&_td:last-child]:border-r-0 [&_tr:last-child_td]:border-b-0">
                {filteredIncidents.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-xs text-theme-text-muted"
                    >
                      No hay incidencias de Bodega para los filtros actuales.
                    </td>
                  </tr>
                ) : (
                  filteredIncidents.map(incident => {
                    const isGd =
                      incident.category === 'GD_RECEIPT_WITHOUT_LINKED_INVOICE'
                    const isFaNoSii =
                      incident.category === 'RECEIPT_WITHOUT_BSALE_INVOICE'
                    const docLabel = `${incident.bodegaDocumentType ?? 'DOC'} ${incident.documentFolio ?? 'S/F'}`
                    const latestReceivedDate =
                      getLatestReceiptReceivedDate(incident)
                    const docDate =
                      incident.dates.receiptDocumentDates[0] ?? null
                    const supplierName =
                      incident.bodegaSupplierName ?? 'Proveedor Bodega'
                    const isActiveRow =
                      activeDetailKey === incident.reconciliationKey

                    return (
                      <tr
                        key={incident.reconciliationKey}
                        onDoubleClick={() =>
                          setActiveDetailKey(incident.reconciliationKey)
                        }
                        className={cn(
                          'h-[30px] cursor-pointer transition-colors hover:bg-theme-surface-hover/70',
                          isActiveRow && 'bg-sky-500/[0.08]',
                        )}
                        title="Doble clic para abrir el detalle de la incidencia de Bodega"
                      >
                        <td
                          className="truncate px-2 py-0.5 font-medium text-theme-text"
                          title={
                            incident.issuerRutNormalized
                              ? `${supplierName} · RUT ${formatRut(incident.issuerRutNormalized)}`
                              : supplierName
                          }
                        >
                          {supplierName}
                        </td>
                        <td className="truncate px-2 py-0.5 font-mono tabular-nums text-theme-text">
                          {docLabel}
                        </td>
                        <td
                          className="truncate px-2 py-0.5 font-mono text-theme-text-muted"
                          title={incident.purchaseOrderCorrelatives.join(', ')}
                        >
                          {incident.purchaseOrderCorrelatives.join(', ') || '—'}
                        </td>
                        <td className="px-2 py-0.5 whitespace-nowrap tabular-nums text-theme-text">
                          {latestReceivedDate
                            ? formatCivilDate(latestReceivedDate)
                            : '—'}
                        </td>
                        <td className="px-2 py-0.5 whitespace-nowrap tabular-nums text-theme-text-muted">
                          {docDate ? formatCivilDate(docDate) : '—'}
                        </td>
                        <td className="px-2 py-0.5 text-right whitespace-nowrap font-medium tabular-nums text-theme-text">
                          {formatClp(incident.monetary.receivedGrossAmountClp)}
                        </td>
                        <td
                          className={cn(
                            'truncate px-2 py-0.5 font-medium',
                            isGd
                              ? 'text-amber-700 dark:text-amber-400'
                              : isFaNoSii
                                ? 'text-red-700 dark:text-red-400'
                                : 'text-amber-700 dark:text-amber-400',
                          )}
                        >
                          {isGd
                            ? 'Guía sin factura SII'
                            : isFaNoSii
                              ? 'FA Bodega sin par SII'
                              : 'Incidencia documental'}
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
          )}
        {(isGlobalSearchActive || activeTab !== 'INCIDENTS' || paginated.totalItems > 0) && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-x-2 border-emerald-300! dark:border-emerald-700/70!">
            <div className="max-h-[68vh] flex-1 min-h-0 overflow-auto md:max-h-none">
            <table
              style={{ width: `${totalTableWidth}px`, minWidth: '100%' }}
              className="table-fixed border-separate border-spacing-0 text-left"
            >
              <colgroup>
                {CXP_BSALE_COLUMNS.map(col => (
                  <col
                    key={col.id}
                    style={{ width: `${widths[col.id] ?? col.defaultWidth}px` }}
                  />
                ))}
              </colgroup>
              <thead className="text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-theme-text-muted">
                <tr>
                  <th
                    style={{ width: `${widths.select ?? 34}px` }}
                    aria-hidden="true"
                    className="sticky top-0 z-20 h-[22px] border-b border-r border-theme-border border-r-theme-border/50 bg-slate-100 px-2 py-0 dark:bg-theme-surface-hover"
                  />
                  <th
                    scope="colgroup"
                    colSpan={5}
                    className="sticky top-0 z-20 h-[22px] border-b border-theme-border border-r-2! border-r-slate-400! bg-slate-100 px-2 py-0 text-center text-[10px] font-bold tracking-wider text-slate-700 dark:border-r-slate-500! dark:bg-theme-surface-hover dark:text-theme-text"
                  >
                    Detalles de factura
                  </th>
                  <th
                    scope="colgroup"
                    colSpan={6}
                    className="sticky top-0 z-20 h-[22px] border-b border-theme-border border-r-2! border-r-slate-400! bg-slate-100 px-2 py-0 text-center text-[10px] font-bold tracking-wider text-slate-700 dark:border-r-slate-500! dark:bg-theme-surface-hover dark:text-theme-text"
                  >
                    Montos y saldos
                  </th>
                  <th
                    scope="colgroup"
                    colSpan={5}
                    className="sticky top-0 z-20 h-[22px] border-b border-theme-border bg-slate-100 px-2 py-0 text-center text-[10px] font-bold tracking-wider text-slate-700 dark:bg-theme-surface-hover dark:text-theme-text"
                  >
                    Estado y seguimiento
                  </th>
                </tr>
                <tr className="[&_th]:sticky [&_th]:top-[22px] [&_th]:z-10 [&_th]:border-b [&_th]:border-theme-border [&_th]:bg-slate-50 dark:[&_th]:bg-theme-surface">
                  <th
                    style={{ width: `${widths.select ?? 34}px` }}
                    className="border-r border-theme-border/50 px-2 py-1.5 text-center"
                  >
                    <input
                      type="checkbox"
                      aria-label="Seleccionar obligaciones elegibles de la página"
                      disabled={pageEligibleKeys.length === 0}
                      checked={allPageEligibleSelected}
                      onChange={e => {
                        if (e.target.checked) {
                          setSelectedKeys(prev =>
                            Array.from(new Set([...prev, ...pageEligibleKeys])),
                          )
                        } else {
                          const pageSet = new Set(pageEligibleKeys)
                          setSelectedKeys(prev => prev.filter(k => !pageSet.has(k)))
                        }
                      }}
                      className="h-3.5 w-3.5 rounded border-theme-border accent-sky-600"
                    />
                  </th>
                  {renderSortableHeader('emissionDate', 'Emisión')}
                  {renderSortableHeader('receiptDate', 'Recepción')}
                  {renderSortableHeader('supplier', 'Proveedor')}
                  {renderSortableHeader('folio', 'Folio')}
                  {renderSortableHeader('dueDate', 'Vencimiento')}
                    {renderSortableHeader('siiAmount', 'Documento', {
                      align: 'right',
                    })}
                   {renderSortableHeader('creditNoteAmount', 'Nota crédito', {
                     align: 'right',
                   })}
                    {renderSortableHeader('receivedAmount', 'Recepcionado', {
                     align: 'right',
                   })}
                    {renderSortableHeader('paidAmount', 'Pagado', {
                     align: 'right',
                   })}
                   {renderSortableHeader('difference', 'Dif. Doc. vs Recepción', {
                     align: 'right',
                     title:
                       'Diferencia = monto documento SII menos monto recepción. Positiva: documento superior a recepción. Negativa: recepción superior al documento. Cero: coincidencia de montos.',
                   })}
                  {renderSortableHeader('pendingBalance', 'Saldo pendiente', {
                    align: 'right',
                  })}
                  {renderSortableHeader(
                    'scheduledPaymentDate',
                    'Próximo pago programado',
                  )}
                  {renderSortableHeader(
                    'effectivePaymentDate',
                    'Último pago efectivo',
                  )}
                  {renderSortableHeader('financialStatus', 'Estado financiero')}
                  {renderSortableHeader('monetaryStatus', 'Conciliación')}
                  {renderSortableHeader('receptionStatus', 'Estado recepción')}
                </tr>
              </thead>
              <tbody className="text-[12.5px] [&_td]:border-b [&_td]:border-r [&_td]:border-theme-border/60 [&_td:last-child]:border-r-0 [&_tr:last-child_td]:border-b-0">
                {paginated.items.length === 0 ? (
                  <tr>
                    <td
                      colSpan={CXP_BSALE_COLUMNS.length}
                      className="px-4 py-8 text-center text-xs text-theme-text-muted"
                    >
                      No se encontraron obligaciones de Cuentas por Pagar con los filtros seleccionados.
                    </td>
                  </tr>
                ) : (
                  paginated.items.map(entry => {
                    const financialOverlay =
                      effectiveFinancialByKey?.[entry.reconciliationKey]
                    const financialGroup =
                      resolveFinancialInboxGroup(financialOverlay)
                    const pendingBalanceClp =
                      resolvePendingBalanceClp(financialOverlay)
                    const paidAmountClp =
                      financialOverlay?.financialBalance.totalPaidAmountClp ??
                      null
                    const compactFinancial =
                      resolveCompactFinancialState(financialOverlay)
                    const monetaryBadge = resolveMonetaryReconciliationBadge(entry)
                    const receptionBadge = resolvePhysicalReceptionBadge(entry)
                    const dueDateInfo = financialOverlay?.dueDateInfo
                    const latestReceivedDate =
                      getLatestReceiptReceivedDate(entry)
                    const directExpenseDescription = entry.directExpense
                      ? (entry.directExpense.concept ?? '').trim() || 'Sin descripción'
                      : null
                    const directExpenseBeneficiary = entry.directExpense
                      ? (entry.directExpense.beneficiaryName ?? '').trim() || null
                      : null
                    const supplierName = entry.directExpense
                      ? 'Gasto directo'
                      : entry.bodegaSupplierName ||
                        entry.bsaleSupplierName ||
                        'Proveedor sin nombre'
                    const linkedAdjustments = financialOverlay?.linkedAdjustments ?? []
                    const linkedCreditNoteAmountClp = linkedAdjustments
                      .filter(adjustment => adjustment.adjustmentCodeSii === '61')
                      .reduce((total, adjustment) => total + adjustment.effectiveAmountClp, 0)
                    const linkedDebitNoteAmountClp = linkedAdjustments
                      .filter(adjustment => adjustment.adjustmentCodeSii === '56')
                      .reduce((total, adjustment) => total + adjustment.effectiveAmountClp, 0)
                    const historicalExcelCreditNoteAmountClp =
                      resolveUndocumentedHistoricalCreditClp(financialOverlay)
                    const hasUndocumentedHistoricalCredit = historicalExcelCreditNoteAmountClp > 0
                    const isAdjustmentsExpanded =
                      expandedAdjustmentKey === entry.reconciliationKey
                    const creditNoteAmountClp = Math.max(
                      0,
                      Math.round(
                        Number(
                          financialOverlay?.financialBalance.creditNoteAmountClp ??
                            linkedCreditNoteAmountClp,
                        ),
                      ),
                    )
                    const debitNoteAmountClp = Math.max(
                      0,
                      Math.round(
                        Number(
                          financialOverlay?.financialBalance.debitNoteAmountClp ??
                            linkedDebitNoteAmountClp,
                        ),
                      ),
                    )
                    const hasAdjustments =
                      linkedAdjustments.length > 0 ||
                      hasUndocumentedHistoricalCredit ||
                      creditNoteAmountClp > 0 ||
                      debitNoteAmountClp > 0
                    const isActiveRow =
                      activeDetailKey === entry.reconciliationKey
                    const isEligibleForSchedule = eligibleKeySet.has(
                      entry.reconciliationKey,
                    )
                    const isSelected = selectedKeySet.has(entry.reconciliationKey)
                    const scheduleInfo = financialOverlay?.paymentSchedule
                    const activeScheduledDate = scheduleInfo?.isScheduledActive
                      ? scheduleInfo.scheduledPaymentDate
                      : null
                    const openScheduleTarget = () => {
                      if (!financialOverlay) return
                      const pendingClp =
                        resolveEffectiveOperableBalanceClp(financialOverlay)
                      setSingleScheduleTarget({
                        reconciliationKey: entry.reconciliationKey,
                        invoiceId: financialOverlay.cxpInvoiceId,
                        bsaleDocumentId: entry.bsaleDocumentId,
                        folioLabel: entry.directExpense
                          ? entry.documentFolio
                            ? `Folio ${entry.documentFolio}`
                            : entry.directExpense.concept
                          : `FA ${entry.documentFolio ?? 'S/F'}`,
                        supplierName,
                        dueDate: financialOverlay.dueDateInfo.dueDate,
                        pendingBalanceClp: Math.round(pendingClp),
                        isFullyPaid:
                          financialOverlay.financialBalance.isFullyPaid,
                        scheduleInfo: financialOverlay.paymentSchedule,
                      })
                    }

                    return (
                      <tr
                        key={entry.reconciliationKey}
                        onDoubleClick={event => {
                          const target = event.target as HTMLElement
                          if (target.closest('button, a, input')) return
                          setActiveDetailKey(entry.reconciliationKey)
                        }}
                        className={cn(
                          'h-[30px] cursor-pointer transition-colors hover:bg-theme-surface-hover/70',
                          entry.isHistoricalPreErpReceipts && 'opacity-85',
                          isActiveRow && 'bg-sky-500/[0.08]',
                        )}
                        title="Doble clic para abrir el panel lateral de conciliación y respaldos"
                      >
                        {/* 0. Selección */}
                        <td className="px-2 py-0.5 text-center">
                          {isEligibleForSchedule ? (
                            <input
                              type="checkbox"
                              aria-label={`Seleccionar obligación ${entry.documentFolio ?? entry.directExpense?.concept ?? ''}`}
                              checked={isSelected}
                              onChange={e => {
                                const rowKey = entry.reconciliationKey
                                setSelectedKeys(prev =>
                                  e.target.checked
                                    ? prev.includes(rowKey)
                                      ? prev
                                      : [...prev, rowKey]
                                    : prev.filter(k => k !== rowKey),
                                )
                              }}
                              className="h-3.5 w-3.5 rounded border-theme-border accent-sky-600"
                            />
                          ) : (
                            <span className="text-theme-text-muted/40">—</span>
                          )}
                        </td>

                        {/* 1. Emisión */}
                        <td className="px-2 py-0.5 whitespace-nowrap tabular-nums text-theme-text">
                          {entry.dates.siiEmissionDate
                            ? formatCivilDate(entry.dates.siiEmissionDate)
                            : '—'}
                        </td>

                        {/* 2. Recepción */}
                        <td
                          className="px-2 py-0.5 whitespace-nowrap tabular-nums text-theme-text"
                          title={
                            entry.dates.receiptReceivedDates.length > 0
                              ? `Recepciones en Bodega: ${entry.dates.receiptReceivedDates.map(d => formatCivilDate(d)).join(', ')}`
                              : 'Sin recepción física registrada en Bodega'
                          }
                        >
                          {latestReceivedDate
                            ? formatCivilDate(latestReceivedDate)
                            : '—'}
                        </td>

                        {/* 3. Proveedor */}
                        <td
                          className="px-2 py-0.5 font-medium text-theme-text"
                          title={
                            entry.directExpense
                              ? `${directExpenseDescription}${directExpenseBeneficiary ? ` · Beneficiario: ${directExpenseBeneficiary}` : ''}`
                              : `${supplierName} · RUT ${formatRut(entry.issuerRutNormalized)}`
                          }
                        >
                          {entry.directExpense ? (
                            <div className="min-w-0 leading-tight">
                              <div className="truncate font-semibold text-theme-text">
                                Gasto directo
                              </div>
                              <div
                                className="truncate text-[10.5px] font-normal text-theme-text-muted"
                                title={directExpenseDescription ?? undefined}
                              >
                                {directExpenseDescription}
                              </div>
                            </div>
                          ) : (
                            <div className="min-w-0 truncate">{supplierName}</div>
                          )}
                          {hasAdjustments && (
                            <div className="mt-0.5">
                              <button
                                type="button"
                                onMouseDown={event => event.stopPropagation()}
                                onClick={event => {
                                  event.stopPropagation()
                                  setExpandedAdjustmentKey(current =>
                                    current === entry.reconciliationKey
                                      ? null
                                      : entry.reconciliationKey,
                                  )
                                }}
                                className="inline-flex max-w-full items-center gap-1 rounded border border-amber-400/40 bg-amber-300/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 transition-colors hover:bg-amber-300/35 dark:text-amber-200"
                                aria-expanded={isAdjustmentsExpanded}
                                aria-label={`${isAdjustmentsExpanded ? 'Ocultar' : 'Mostrar'} notas de ${supplierName}`}
                              >
                                {hasUndocumentedHistoricalCredit ? (
                                  <span>NC histórica · {formatClp(historicalExcelCreditNoteAmountClp)}</span>
                                ) : (
                                  <span>NC/ND · {linkedAdjustments.length}</span>
                                )}
                                {hasUndocumentedHistoricalCredit && linkedAdjustments.length > 0 && <span>· NC/ND {linkedAdjustments.length}</span>}
                                {!hasUndocumentedHistoricalCredit && creditNoteAmountClp > 0 && <span>NC {formatClp(creditNoteAmountClp)}</span>}
                                {debitNoteAmountClp > 0 && <span>ND {formatClp(debitNoteAmountClp)}</span>}
                                <ChevronDown
                                  className={cn(
                                    'h-3 w-3 transition-transform',
                                    isAdjustmentsExpanded && 'rotate-180',
                                  )}
                                />
                              </button>
                              {isAdjustmentsExpanded && (
                                <div className="mt-1 max-w-[380px] rounded border border-amber-400/30 bg-amber-50/70 p-1.5 text-[10px] dark:bg-amber-950/20">
                                  {hasUndocumentedHistoricalCredit && (
                                    <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-0.5 border-b border-amber-400/20 py-1">
                                      <span className="font-bold text-amber-900 dark:text-amber-100">NC histórica</span>
                                      <span className="min-w-0 truncate text-theme-text">Folio y documento tributario no disponibles</span>
                                      <span className="font-bold tabular-nums text-theme-text">{formatClp(historicalExcelCreditNoteAmountClp)}</span>
                                      <span className="col-span-2 text-theme-text-muted">Origen Excel · sin respaldo documental individualizado</span>
                                    </div>
                                  )}
                                  {linkedAdjustments.length > 0 ? linkedAdjustments.map(adjustment => (
                                    <div
                                      key={adjustment.id}
                                      className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-0.5 border-b border-amber-400/20 py-1 last:border-b-0"
                                    >
                                      <span className="font-bold text-amber-900 dark:text-amber-100">
                                        {adjustment.adjustmentCodeSii === '56' ? 'ND' : 'NC'}
                                      </span>
                                      <span className="min-w-0 truncate text-theme-text">
                                        Folio {adjustment.adjustmentFolio} · {adjustment.adjustmentEmissionDate ? formatCivilDate(adjustment.adjustmentEmissionDate) : 'Fecha no informada'}
                                      </span>
                                      <span className="font-bold tabular-nums text-theme-text">
                                        {formatClp(adjustment.effectiveAmountClp)}
                                      </span>
                                      <span className="col-span-2 text-theme-text-muted">
                                        {adjustmentStatusLabel(adjustment.evidenceStatus, adjustment.isCrosscheckedExcelBsale)}
                                      </span>
                                      {adjustment.adjustmentPdfUrl && (
                                        <a
                                          href={adjustment.adjustmentPdfUrl}
                                          target="_blank"
                                          rel="noreferrer"
                                          onClick={event => event.stopPropagation()}
                                          className="inline-flex items-center gap-0.5 font-semibold text-sky-700 hover:underline dark:text-sky-300"
                                        >
                                          PDF <ExternalLink className="h-2.5 w-2.5" />
                                        </a>
                                      )}
                                    </div>
                                  )) : !hasUndocumentedHistoricalCredit && (
                                    <p className="py-1 text-theme-text-muted">
                                      Ajuste financiero registrado; el detalle documental no está disponible en este resumen.
                                    </p>
                                  )}
                                  <p className="mt-1 text-[9.5px] text-theme-text-muted">
                                    Solo consulta. Las notas no tienen acciones independientes de pago o programación.
                                  </p>
                                </div>
                              )}
                            </div>
                          )}
                        </td>

                        {/* 4. Folio */}
                        <td
                          className="truncate px-2 py-0.5 whitespace-nowrap font-mono tabular-nums text-theme-text"
                          title={
                            entry.directExpense
                              ? entry.documentFolio
                                ? `Documento ${entry.documentFolio}`
                                : 'Gasto directo sin folio'
                              : entry.codeSii === '34'
                                ? `Factura Exenta Electrónica (SII 34) · Folio ${entry.documentFolio}`
                                : `Factura Electrónica Afecta (SII 33) · Folio ${entry.documentFolio}`
                          }
                        >
                          <div className="inline-flex items-center gap-1.5">
                            {entry.directExpense ? (
                              <span className="font-sans text-[11px] font-medium text-theme-text-muted">
                                {entry.documentFolio ?? 'Sin folio'}
                              </span>
                            ) : (
                              <span>
                                {entry.codeSii === '34'
                                  ? `FE ${entry.documentFolio}`
                                  : `FA ${entry.documentFolio}`}
                              </span>
                            )}
                            {(entry.bsaleDocumentId !== null || entry.receipts.length > 0) && (
                              <button
                                type="button"
                                onMouseEnter={() => {
                                  const rids = entry.receipts.map(r => r.receiptId)
                                  if (rids.length > 0 && entry.hasBodegaAttachment) {
                                    void prefetchWarehouseDocsCached(cacheScope, rids, () =>
                                      getCxpWarehouseReceiptDocuments(rids),
                                    )
                                  }
                                }}
                                onFocus={() => {
                                  const rids = entry.receipts.map(r => r.receiptId)
                                  if (rids.length > 0 && entry.hasBodegaAttachment) {
                                    void prefetchWarehouseDocsCached(cacheScope, rids, () =>
                                      getCxpWarehouseReceiptDocuments(rids),
                                    )
                                  }
                                }}
                                onClick={e => {
                                  e.stopPropagation()
                                  setAssociatedDocsEntry(entry)
                                }}
                                title="Ver documentos asociados"
                                aria-label="Ver documentos asociados"
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-semibold text-theme-accent transition-colors hover:bg-theme-accent/15"
                              >
                                <FolderOpen className="h-3 w-3 shrink-0" />
                                <span className="tabular-nums">
                                  {(entry.bsaleDocumentId !== null ? 1 : 0) + entry.receipts.length}
                                </span>
                              </button>
                            )}
                          </div>
                        </td>

                        {/* 5. Vencimiento */}
                        <td className="truncate border-r-2! border-r-slate-400! px-2 py-0.5 whitespace-nowrap tabular-nums dark:border-r-slate-500!">
                          <div className="inline-flex items-center gap-1 max-w-full">
                            <span className="truncate">
                              {financialGroup === 'PAID' && !entry.directExpense ? (
                                <span className="text-emerald-700 dark:text-emerald-400">
                                  Sin obligación
                                </span>
                              ) : dueDateInfo?.dueDate &&
                                (dueDateInfo.source === 'SAVED' ||
                                  dueDateInfo.source === 'MANUAL') ? (
                                <span className="font-medium text-sky-700 dark:text-sky-400">
                                  {formatCivilDate(dueDateInfo.dueDate)}
                                </span>
                              ) : financialGroup === 'TO_PAY_EXCEL' ? (
                                <span
                                  className="text-theme-text-muted"
                                  title="El Excel no informa vencimiento para estas facturas."
                                >
                                  Por confirmar
                                </span>
                              ) : (
                                <span
                                  className="text-theme-text-muted"
                                  title={
                                    dueDateInfo?.dueDate
                                      ? `Estimación referencial (${dueDateInfo.sourceLabel}): ${formatCivilDate(dueDateInfo.dueDate)}`
                                      : 'Sin acreditar'
                                  }
                                >
                                  {dueDateInfo?.dueDate
                                    ? `Ref. ${formatCivilDate(dueDateInfo.dueDate)}`
                                    : '—'}
                                </span>
                              )}
                            </span>
                            {financialGroup !== 'PAID' &&
                              !entry.siiStatus?.some(s =>
                                s.trim().toUpperCase().includes('ANU'),
                              ) &&
                              (Boolean(dueDateInfo?.canEditDueDate) ||
                                entry.bsaleDocumentId !== null) && (
                                <button
                                  type="button"
                                  onMouseDown={e => e.stopPropagation()}
                                  onClick={e => {
                                    e.stopPropagation()
                                    const folioPrefix =
                                      entry.codeSii === '34' ? 'FE' : 'FA'
                                    setDueDateModalTarget({
                                      reconciliationKey: entry.reconciliationKey,
                                      folioTitle: entry.documentFolio
                                        ? `${folioPrefix} ${entry.documentFolio}`
                                        : `${folioPrefix} S/F`,
                                      supplierDisplayName: supplierName,
                                      issueDate:
                                        entry.dates.siiEmissionDate ??
                                        entry.dates.receiptDocumentDates[0] ??
                                        null,
                                      candidateId:
                                        financialOverlay?.cxpCandidateId ?? null,
                                      invoiceId:
                                        financialOverlay?.cxpInvoiceId ?? null,
                                      bsaleDocumentId: entry.bsaleDocumentId,
                                      dueDateInfo: dueDateInfo ?? null,
                                    })
                                  }}
                                  title="Editar o confirmar vencimiento"
                                  aria-label={`Editar vencimiento de ${entry.documentFolio ?? 'factura'}`}
                                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-theme-text-muted opacity-70 transition-colors hover:bg-theme-bg hover:text-sky-600 hover:opacity-100 dark:hover:text-sky-400"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                              )}
                          </div>
                        </td>

                        {/* 6. Monto SII */}
                        <td
                          className="px-2 py-0.5 text-right whitespace-nowrap font-medium tabular-nums text-theme-text"
                          title={
                            entry.monetary.siiSpecificTaxAmount !== null &&
                            entry.monetary.siiSpecificTaxAmount > 0
                              ? `Incluye impuesto específico por ${formatClp(entry.monetary.siiSpecificTaxAmount)}`
                              : undefined
                          }
                        >
                          {formatClp(entry.monetary.siiTotalAmountClp)}
                        </td>

                        {/* 7. Monto NC */}
                        <td className="px-2 py-0.5 text-right whitespace-nowrap font-medium tabular-nums text-amber-800 dark:text-amber-200">
                          {creditNoteAmountClp > 0 ? formatClp(creditNoteAmountClp) : '—'}
                        </td>

                        {/* 8. Monto recibido */}
                        <td
                          className="px-2 py-0.5 text-right whitespace-nowrap tabular-nums text-theme-text"
                          title={
                            entry.receiptCount > 1
                              ? `${entry.receiptCount} recepciones · ${entry.purchaseOrderCount} OC`
                              : undefined
                          }
                        >
                          {entry.monetary.receivedGrossAmountClp !== null ? (
                            formatClp(entry.monetary.receivedGrossAmountClp)
                          ) : financialGroup === 'PAID' &&
                            !hasRegisteredReception(entry) ? (
                            <span
                              className="inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400"
                              title="Factura pagada sin recepción física o administrativa registrada"
                            >
                              $0 · Sin rec.
                            </span>
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>

                        {/* 8b. Monto pagado */}
                        <td
                          className="px-2 py-0.5 text-right whitespace-nowrap tabular-nums text-theme-text"
                          title="Total pagado acreditado: pagos históricos previos y pagos registrados en el módulo."
                        >
                          {paidAmountClp !== null ? (
                            formatClp(paidAmountClp)
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>

                        {/* 9. Diferencia */}
                        <td
                          className="px-2 py-0.5 text-right whitespace-nowrap tabular-nums"
                          title={
                            entry.monetary.hasSubPesoRoundingOnly
                              ? 'Diferencia $0 (redondeo CLP)'
                              : undefined
                          }
                        >
                          {entry.monetary.differenceClp !== null ? (
                            <span
                              className={cn(
                                'font-medium',
                                entry.monetary.differenceClp === 0
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-amber-700 dark:text-amber-400',
                              )}
                            >
                              {formatSignedClpDifference(
                                entry.monetary.differenceClp,
                              )}
                            </span>
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>

                        {/* 9. Saldo pendiente */}
                        <td
                          className="border-r-2! border-r-slate-400! px-2 py-0.5 text-right whitespace-nowrap font-medium tabular-nums dark:border-r-slate-500!"
                          title={compactFinancial.title}
                        >
                          {pendingBalanceClp !== null ? (
                            <span
                              className={cn(
                                pendingBalanceClp === 0
                                  ? 'text-theme-text-muted'
                                  : financialGroup === 'CONFIRMED_DEBT'
                                    ? 'text-sky-700 dark:text-sky-400'
                                    : 'text-amber-700 dark:text-amber-400',
                              )}
                            >
                              {formatClp(pendingBalanceClp)}
                            </span>
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>

                        {/* 9b. Próximo pago programado */}
                        <td className="px-2 py-0.5 whitespace-nowrap tabular-nums">
                          {activeScheduledDate && scheduleInfo ? (
                            <button
                              type="button"
                              onClick={openScheduleTarget}
                              className={cn(
                                'inline-flex items-center gap-1 font-medium hover:underline',
                                scheduleInfo.nextTimingStatus === 'OVERDUE'
                                  ? 'text-red-600 dark:text-red-400'
                                  : scheduleInfo.nextTimingStatus === 'TODAY'
                                    ? 'text-amber-700 dark:text-amber-400'
                                    : 'text-sky-700 dark:text-sky-400',
                              )}
                              title={`Programado: ${formatClp(scheduleInfo.totalScheduledClp)} en ${scheduleInfo.activeCount} cuota(s). Clic para editar o fraccionar.`}
                            >
                              <Calendar className="h-3 w-3 shrink-0" />
                              <span>{formatCivilDate(activeScheduledDate)}</span>
                              {scheduleInfo.activeCount > 1 && (
                                <span className="rounded bg-sky-500/15 px-1 text-[9.5px] font-semibold text-sky-700 dark:text-sky-300">
                                  +{scheduleInfo.activeCount - 1}
                                </span>
                              )}
                              <span className="text-[10.5px] font-normal text-theme-text-muted">
                                · Prog. {formatClp(scheduleInfo.totalScheduledClp)} / Sin prog.{' '}
                                {formatClp(scheduleInfo.availableToScheduleClp)}
                              </span>
                              {(scheduleInfo.nextTimingStatus === 'OVERDUE' ||
                                scheduleInfo.nextTimingStatus === 'TODAY') && (
                                <ScheduleTimingBadge
                                  status={scheduleInfo.nextTimingStatus}
                                  compact
                                />
                              )}
                            </button>
                          ) : isEligibleForSchedule ? (
                            <button
                              type="button"
                              onClick={openScheduleTarget}
                              className="text-[11px] font-medium text-theme-text-muted hover:text-sky-700 dark:hover:text-sky-400"
                              title="Programar fecha y monto de pago"
                            >
                              Programar
                            </button>
                          ) : scheduleInfo?.nextTimingStatus === 'FULFILLED' ? (
                            <button
                              type="button"
                              onClick={openScheduleTarget}
                              className="inline-flex items-center"
                              title="Ver historial de programaciones cumplidas"
                            >
                              <ScheduleTimingBadge status="FULFILLED" compact />
                            </button>
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>

                        {/* 9c. Último pago efectivo */}
                        <td className="px-2 py-0.5 whitespace-nowrap tabular-nums text-theme-text">
                          {financialOverlay?.effectivePaymentDate ? (
                            formatCivilDate(financialOverlay.effectivePaymentDate)
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>

                        {/* 10. Estado financiero */}
                        <td
                          className={cn(
                            'truncate px-2 py-0.5 font-medium',
                            isHistoricalUnreconciledEntry(entry, financialOverlay)
                              ? 'text-amber-700 dark:text-amber-400'
                              : semanticTextToneClass(compactFinancial.tone),
                          )}
                          title={
                            isHistoricalUnreconciledEntry(entry, financialOverlay)
                              ? 'Documento histórico sin conciliar en Excel ni incorporado en Cuentas por Pagar.'
                              : compactFinancial.title
                          }
                        >
                          <div className="inline-flex items-center gap-1.5 max-w-full">
                            <span className="truncate">
                              {isHistoricalUnreconciledEntry(entry, financialOverlay)
                                ? 'Histórico sin conciliar'
                                : compactFinancial.label}
                            </span>
                            {isGlobalSearchActive && (
                              <span className="shrink-0 rounded border border-theme-border bg-theme-bg px-1 py-0 text-[9.5px] font-medium text-theme-text-muted">
                                {formatOperationalInboxTabLabel(
                                  resolveOperationalInboxTab(
                                    entry,
                                    financialOverlay,
                                  ),
                                )}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* 11. Conciliación */}
                        <td
                          className={cn(
                            'truncate px-2 py-0.5 font-medium',
                            semanticTextToneClass(monetaryBadge.tone),
                          )}
                          title={
                            [
                              monetaryBadge.label,
                              monetaryBadge.detail,
                              entry.dates.hasDocumentDateMismatch &&
                              entry.receiptCount > 0
                                ? `Fecha doc. Bodega: ${entry.dates.receiptDocumentDates.map(d => formatCivilDate(d)).join(', ') || 'Sin fecha'}`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          }
                        >
                          {resolveCompactMonetaryLabel(entry)}
                        </td>

                        {/* 12. Estado recepción */}
                        <td
                          className={cn(
                            'truncate px-2 py-0.5 font-medium',
                            semanticTextToneClass(receptionBadge.tone),
                          )}
                          title={
                            receptionBadge.detail
                              ? `${receptionBadge.label} · ${receptionBadge.detail}`
                              : receptionBadge.label
                          }
                        >
                          {resolveCompactReceptionLabel(entry)}
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
          </div>
        )}

        {/* Pie de tabla compacto */}
        <footer className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-x-2 border-theme-border border-x-emerald-300! bg-slate-50/60 px-3 py-1.5 text-[11.5px] text-theme-text-muted dark:border-x-emerald-700/70! dark:bg-slate-900/30">
          <div className="flex flex-wrap items-center gap-2">
            {!isGlobalSearchActive && activeTab === 'INCIDENTS' ? (
              <span>
                Mostrando{' '}
                <strong className="font-semibold tabular-nums text-theme-text">
                  {filteredIncidents.length}
                </strong>{' '}
                de{' '}
                <strong className="font-semibold tabular-nums text-theme-text">
                  {bodegaIncidents.length}
                </strong>{' '}
                incidencias de Bodega
                {paginated.totalItems > 0 && (
                  <>
                    {' · '}
                    <strong className="font-semibold tabular-nums text-theme-text">
                      {paginated.startIndex}–{paginated.endIndex}
                    </strong>{' '}
                    de{' '}
                    <strong className="font-semibold tabular-nums text-theme-text">
                      {paginated.totalItems}
                    </strong>{' '}
                    registros CxP
                  </>
                )}
              </span>
            ) : (
              <span>
                Mostrando{' '}
                <strong className="font-semibold tabular-nums text-theme-text">
                  {paginated.startIndex}–{paginated.endIndex}
                </strong>{' '}
                de{' '}
                <strong className="font-semibold tabular-nums text-theme-text">
                  {paginated.totalItems}
                </strong>{' '}
                registros CxP
              </span>
            )}
            <span className="hidden md:inline text-theme-border">|</span>
            <span className="hidden md:inline text-[11px]">
              Doble clic en cualquier fila para abrir el detalle.
            </span>
          </div>

          {(isGlobalSearchActive || activeTab !== 'INCIDENTS' || paginated.totalItems > 0) && (
            <div className="flex items-center gap-1.5">
              <label className="inline-flex items-center gap-1 text-[11px]">
                <span>Filas:</span>
                <select
                  value={pageSize}
                  onChange={e => {
                    setPageSize(Number(e.target.value))
                    setPage(1)
                  }}
                  aria-label="Cantidad de filas por página"
                  className={cn(erpSelectClass, 'h-6 rounded px-1.5 text-[11px]')}
                >
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </label>

              <button
                type="button"
                disabled={paginated.currentPage <= 1}
                onClick={() => setPage(p => Math.max(1, p - 1))}
                className="inline-flex h-6 items-center gap-0.5 rounded border border-theme-border bg-theme-surface px-2 text-[11px] font-medium text-theme-text transition-colors hover:bg-theme-surface-hover disabled:cursor-not-allowed disabled:opacity-45"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>Anterior</span>
              </button>

              <span className="px-1.5 text-[11px] font-medium tabular-nums text-theme-text">
                {paginated.currentPage} / {paginated.totalPages}
              </span>

              <button
                type="button"
                disabled={paginated.currentPage >= paginated.totalPages}
                onClick={() =>
                  setPage(p => Math.min(paginated.totalPages, p + 1))
                }
                className="inline-flex h-6 items-center gap-0.5 rounded border border-theme-border bg-theme-surface px-2 text-[11px] font-medium text-theme-text transition-colors hover:bg-theme-surface-hover disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>Siguiente</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </footer>
      </section>

      <BsaleReconciliationDetailPanel
        entry={activeEntry}
        cacheScope={cacheScope}
        financial={
          activeEntry
            ? (effectiveFinancialByKey?.[activeEntry.reconciliationKey] ?? null)
            : null
        }
        onClose={() => setActiveDetailKey(null)}
        onDirectExpensePaymentUpdated={invoiceId => {
          void refreshDirectExpenseEntry(invoiceId)
        }}
        onFinancialUpdated={() => {
          if (activeEntry) {
            invalidateCxpReceiptDocsCache(activeEntry.receipts.map(r => r.receiptId))
          }
          router.refresh()
        }}
        onScheduleUpdated={(reconciliationKey, next) => {
          setScheduleOverrides(prev => ({
            ...prev,
            [reconciliationKey]: next,
          }))
          router.refresh()
        }}
        onDueDateUpdated={(reconciliationKey, next) => {
          setDueDateOverrides(prev => ({
            ...prev,
            [reconciliationKey]: next,
          }))
          router.refresh()
        }}
      />

      <DueDateEditModal
        target={dueDateModalTarget}
        onClose={() => setDueDateModalTarget(null)}
        onSaved={({ reconciliationKey, dueDateInfo, cxpInvoiceId }) => {
          setDueDateOverrides(prev => ({
            ...prev,
            [reconciliationKey]: { dueDateInfo, cxpInvoiceId },
          }))
          router.refresh()
        }}
      />

      <RecognizeDebtModal
        targets={isRecognizeDebtModalOpen ? selectedRecognizableTargets : []}
        onClose={() => setIsRecognizeDebtModalOpen(false)}
        onSuccess={() => {
          setSelectedKeys([])
          router.refresh()
        }}
      />

      <DirectExpenseModal
        open={directExpenseOpen}
        onClose={() => setDirectExpenseOpen(false)}
        onCreated={data => {
          void refreshDirectExpenseEntry(data.invoiceId)
        }}
      />

      {isBulkScheduleModalOpen && bulkScheduleCandidates.length > 0 && (
        <BulkScheduleModal
          candidates={bulkScheduleCandidates}
          onClose={() => setIsBulkScheduleModalOpen(false)}
          onSaved={() => {
            setSelectedKeys([])
            router.refresh()
          }}
        />
      )}

      {isGroupedPaymentModalOpen &&
        groupedPaymentSelection.canRegister &&
        groupedPaymentSelection.candidates.length > 0 && (
          <GroupedPaymentModal
            candidates={groupedPaymentSelection.candidates}
            onClose={() => setIsGroupedPaymentModalOpen(false)}
            onRegistered={() => {
              setSelectedKeys([])
              router.refresh()
            }}
          />
        )}

      {singleScheduleTarget && (
        <ObligationScheduleModal
          target={singleScheduleTarget}
          onClose={() => setSingleScheduleTarget(null)}
          onSaved={(reconciliationKey, resolved) => {
            setScheduleOverrides(prev => ({
              ...prev,
              [reconciliationKey]: resolved,
            }))
            router.refresh()
          }}
        />
      )}
      {associatedDocsEntry && (
        <AssociatedDocumentsModal
          entry={associatedDocsEntry}
          cacheScope={cacheScope}
          onClose={() => setAssociatedDocsEntry(null)}
        />
      )}
    </div>
  )
}
