'use client'

import { resolveUndocumentedHistoricalCreditClp } from './historical-credit-display'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Clock,
  Columns3,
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
} from '@/components/ui/operational-table'
import { formatCivilDate, formatInstantInSantiago } from '@/lib/datetime'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import type {
  BsaleBodegaReconciliationReport,
  ReconciledInvoiceEntry,
} from './bsale-bodega-reconciliation'
import {
  getChileTodayCivilDate,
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
import {
  CXP_BSALE_COLUMNS,
  DEFAULT_TAB_COLUMNS,
  TOGGLEABLE_CXP_COLUMNS,
  computeFluidColumnPercentages,
  isOverdueRecognizedEntry,
  resolveSectionDividerColumnIds,
  resolveVisibleCxpColumns,
  type CxpInboxColumnDef,
  type CxpInboxColumnId,
  type CxpInboxColumnMode,
} from './inbox-table-layout'
import { SupplierSmartCombobox } from './supplier-smart-combobox'

const TABLE_PREFS_KEY = 'mym:cxp-bsale-reconciliation:table-v6'
const CXP_BREADCRUMB_ACCESSORY_ID = 'cxp-breadcrumb-accessory'

type InboxTabValue = FinancialPrimaryFilterValue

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
  const [overdueOnly, setOverdueOnly] = useState(false)
  const filtersPopoverRef = useRef<HTMLDivElement | null>(null)
  const [columnMode, setColumnMode] = useState<CxpInboxColumnMode>('auto')
  const [customVisibleIds, setCustomVisibleIds] = useState<CxpInboxColumnId[]>(
    () => DEFAULT_TAB_COLUMNS.TO_PAY.filter(id => id !== 'select'),
  )
  const [columnsPopoverOpen, setColumnsPopoverOpen] = useState(false)
  const columnsPopoverRef = useRef<HTMLDivElement | null>(null)
  const [breadcrumbTarget, setBreadcrumbTarget] = useState<HTMLElement | null>(null)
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

  useEffect(() => {
    const existing = document.getElementById(CXP_BREADCRUMB_ACCESSORY_ID)
    if (existing) {
      const timer = window.setTimeout(() => setBreadcrumbTarget(existing), 0)
      return () => window.clearTimeout(timer)
    }
    const observer = new MutationObserver(() => {
      const found = document.getElementById(CXP_BREADCRUMB_ACCESSORY_ID)
      if (found) {
        setBreadcrumbTarget(found)
        observer.disconnect()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!columnsPopoverOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      if (
        columnsPopoverRef.current &&
        !columnsPopoverRef.current.contains(event.target as Node)
      ) {
        setColumnsPopoverOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setColumnsPopoverOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [columnsPopoverOpen])

  useEffect(() => {
    if (!showAdvancedFilters) return
    const handlePointerDown = (event: MouseEvent) => {
      if (
        filtersPopoverRef.current &&
        !filtersPopoverRef.current.contains(event.target as Node)
      ) {
        setShowAdvancedFilters(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowAdvancedFilters(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [showAdvancedFilters])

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

  const todayChileDate = useMemo(() => getChileTodayCivilDate(), [])

  const financialSummary = useMemo(
    () =>
      summarizeFinancialInboxGroups(
        inboxEntries,
        effectiveFinancialByKey,
        todayChileDate,
      ),
    [inboxEntries, effectiveFinancialByKey, todayChileDate],
  )

  const financialPrimaryFilter: FinancialPrimaryFilterValue = activeTab
  const isGlobalSearchActive = searchQuery.trim() !== ''

  const effectiveInboxEntries = useMemo(
    () =>
      overdueOnly
        ? inboxEntries.filter(entry =>
            isOverdueRecognizedEntry(
              effectiveFinancialByKey?.[entry.reconciliationKey],
              todayChileDate,
            ),
          )
        : inboxEntries,
    [overdueOnly, inboxEntries, effectiveFinancialByKey, todayChileDate],
  )

  const paginated = useMemo(
    () =>
      filterAndPaginateBsaleInvoices(effectiveInboxEntries, {
        searchQuery,
        supplierRut,
        folioQuery,
        dateFrom,
        dateTo,
        receiptDateFrom,
        receiptDateTo,
        financialPrimaryFilter: overdueOnly ? 'ALL' : financialPrimaryFilter,
        reconciliationFilter,
        sortColumn,
        sortDirection,
        page,
        pageSize,
        financialByKey: effectiveFinancialByKey,
      }),
    [
      effectiveInboxEntries,
      overdueOnly,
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

  const visibleColumns = useMemo(
    () =>
      resolveVisibleCxpColumns({
        activeTab,
        isGlobalSearchActive,
        columnMode,
        customVisibleIds,
      }),
    [activeTab, isGlobalSearchActive, columnMode, customVisibleIds],
  )

  const sectionDividerIds = useMemo(
    () => resolveSectionDividerColumnIds(visibleColumns),
    [visibleColumns],
  )

  const fluidLayout = useMemo(
    () => computeFluidColumnPercentages(visibleColumns, widths, columnMode),
    [visibleColumns, widths, columnMode],
  )

  const toggleCustomColumn = useCallback(
    (colId: CxpInboxColumnId) => {
      setColumnMode(prevMode => {
        const baseIds =
          prevMode === 'custom'
            ? customVisibleIds
            : visibleColumns.map(c => c.id).filter(id => id !== 'select')
        const nextSet = new Set(baseIds)
        if (nextSet.has(colId)) {
          if (nextSet.size <= 1) return prevMode
          nextSet.delete(colId)
        } else {
          nextSet.add(colId)
        }
        setCustomVisibleIds(Array.from(nextSet))
        return 'custom'
      })
    },
    [customVisibleIds, visibleColumns],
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
    overdueOnly ||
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
    setOverdueOnly(false)
    setPage(1)
  }, [])

  const selectTab = useCallback((tab: InboxTabValue) => {
    setOverdueOnly(false)
    setActiveTab(tab)
    setPage(1)
    setSelectedKeys([])
  }, [])

  const toggleOverdueFilter = useCallback(() => {
    setOverdueOnly(prev => {
      const next = !prev
      if (next) {
        setActiveTab('TO_PAY')
        setSearchQuery('')
        setSortColumn('dueDate')
        setSortDirection('asc')
        setSelectedKeys([])
      } else {
        setSortColumn('emissionDate')
        setSortDirection('desc')
      }
      setPage(1)
      return next
    })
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

  function renderSortableHeader(col: CxpInboxColumnDef) {
    const colId = col.id as BsaleInvoiceSortColumn
    const align = col.align ?? 'left'
    const active = sortColumn === colId
    const isSectionEnd = sectionDividerIds.has(col.id)
    const widthPct = fluidLayout.percentages[col.id] ?? 0
    return (
      <th
        key={col.id}
        style={{ width: `${widthPct}%` }}
        className={cn(
          'relative select-none border-r border-theme-border/50 px-1 py-1 align-middle last:border-r-0 xl:px-1.5',
          isSectionEnd &&
            'border-r-2! border-r-slate-300! dark:border-r-slate-600!',
          align === 'right' && 'text-right',
          align === 'center' && 'text-center',
        )}
      >
        <button
          type="button"
          onClick={() => handleSortColumn(colId)}
          className={cn(
            'group flex w-full min-w-0 items-center gap-0.5 font-semibold uppercase tracking-normal transition-colors hover:text-theme-text',
            align === 'right'
              ? 'justify-end text-right'
              : align === 'center'
                ? 'justify-center text-center'
                : 'text-left',
            active && 'text-theme-accent',
          )}
          title={col.title ?? `Ordenar por ${col.fullLabel}`}
        >
          <span className="truncate whitespace-nowrap leading-tight">
            {col.shortLabel}
          </span>
          <span className="shrink-0">
            <OperationalTableSortIndicator
              active={active}
              direction={active ? sortDirection : undefined}
            />
          </span>
        </button>
        <OperationalTableResizeHandle
          column={col}
          width={widths[col.id] ?? col.defaultWidth}
          onResize={nextWidth => setColumnWidth(col, nextWidth)}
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

  const headerActionsContent = (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 text-[11px]">
      <span className="hidden sm:inline font-medium text-theme-text-muted">
        Caylo
      </span>
      <span
        className="tabular-nums text-[10.5px] text-theme-text-muted whitespace-nowrap"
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
        <span className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400 whitespace-nowrap">
          <RefreshCw className="h-3 w-3 animate-spin" />
          {syncStatus.activeStatus === 'RUNNING'
            ? 'Sincronizando…'
            : 'En espera…'}
        </span>
      )}

      {(syncActionError || syncStatus.lastErrorMessage) && (
        <span
          className="inline-flex items-center gap-1 font-medium text-red-700 dark:text-red-400 whitespace-nowrap"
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
            className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap"
            title="Última sincronización Bsale con más de 2 horas de antigüedad"
          >
            <Clock className="h-3 w-3" />
            &gt;2 h
          </span>
        )}

      <button
        type="button"
        onClick={() => setDirectExpenseOpen(true)}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded bg-sky-600 px-2 text-[11px] font-semibold text-white whitespace-nowrap transition-colors hover:bg-sky-700"
        title="Registrar un gasto directo sin factura (Pendiente o Pagado)"
      >
        <Plus className="h-3 w-3" />
        <span>Nuevo gasto</span>
      </button>

      <button
        type="button"
        onClick={handleTriggerBsaleSync}
        disabled={isTriggeringSync || syncStatus.activeStatus === 'RUNNING'}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-theme-border bg-theme-surface px-2 text-[11px] font-medium text-theme-text whitespace-nowrap transition-colors hover:bg-theme-surface-hover disabled:cursor-not-allowed disabled:opacity-55"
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
  )

  return (
    <div className="flex flex-col gap-1 -mt-2 -mb-3 -mx-1 md:-mx-3 md:h-[calc(100vh-6.6rem)]">
      {breadcrumbTarget
        ? createPortal(headerActionsContent, breadcrumbTarget)
        : (
          <header className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-theme-border pb-1">
            <h1 className="text-[14px] font-semibold tracking-tight text-theme-text">
              Cuentas por Pagar
            </h1>
            {headerActionsContent}
          </header>
        )}

      {/* Contenedor principal de KPIs, pestañas, filtros y grilla */}
      <section className="flex min-h-0 flex-1 flex-col overflow-visible border border-theme-border bg-theme-surface">
        {/* Banda ultra-compacta de KPIs en una sola línea */}
        <div
          role="region"
          aria-label="Indicadores financieros principales"
          className="shrink-0 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-theme-border bg-theme-surface px-2.5 py-1 text-[11px]"
        >
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <div
              className="inline-flex items-baseline gap-1 whitespace-nowrap"
              title="Suma de todos los saldos pendientes reconocidos, independientemente de su recepción o programación."
            >
              <span className="text-theme-text-muted">Deuda total:</span>
              <span className="text-[11.5px] font-semibold tabular-nums text-theme-text">
                {formatClp(financialSummary.recognizedDebtTotalClp)}
              </span>
            </div>

            <button
              type="button"
              onClick={toggleOverdueFilter}
              aria-pressed={overdueOnly}
              className={cn(
                'inline-flex cursor-pointer items-baseline gap-1 whitespace-nowrap rounded px-1 -mx-1 py-0.5 transition-colors hover:bg-red-50 dark:hover:bg-red-950/40',
                overdueOnly &&
                  'bg-red-50 ring-1 ring-red-300 dark:bg-red-950/50 dark:ring-red-700',
              )}
              title={
                overdueOnly
                  ? 'Mostrando solo facturas vencidas ordenadas de la más antigua a la más nueva. Clic para quitar filtro.'
                  : 'Filtrar facturas vencidas en Por pagar (ordenadas de la más antigua a la más nueva).'
              }
            >
              <span className="text-theme-text-muted">Deuda atrasada:</span>
              <span className="text-[11.5px] font-semibold tabular-nums text-red-600 dark:text-red-400">
                {formatClp(financialSummary.overdueDebtTotalClp)}
              </span>
              {overdueOnly && (
                <X className="h-3 w-3 self-center text-red-600 dark:text-red-400" />
              )}
            </button>

            <div
              className="inline-flex items-baseline gap-1 whitespace-nowrap"
              title="Suma de los montos pendientes de las programaciones vigentes."
            >
              <span className="text-theme-text-muted">Deuda programada:</span>
              <span className="text-[11.5px] font-semibold tabular-nums text-blue-600 dark:text-blue-400">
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
                  className="inline-flex items-center gap-1 whitespace-nowrap"
                  title="Porcentaje de deuda atrasada sobre la deuda total reconocida (deuda atrasada / deuda total × 100)."
                >
                  <span className="text-theme-text-muted">% atrasada:</span>
                  <span className="text-[11.5px] font-semibold tabular-nums text-red-600 dark:text-red-400">
                    {formatChileanPercentage(pct)}
                  </span>
                  <div
                    className="h-1.5 w-11 overflow-hidden rounded-full bg-red-100 dark:bg-red-950/60"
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

          <span className="hidden xl:inline text-[10.5px] text-theme-text-muted whitespace-nowrap tabular-nums">
            {financialSummary.totalInvoices} registros CxP ·{' '}
            {counts.deferredBsaleNotesTotal} notas 61/56 fuera de deuda
          </span>
        </div>

        {/* Barra de pestañas horizontales y filtros principales (siempre en la misma fila) */}
        <div className="relative z-30 shrink-0 flex flex-nowrap items-center justify-between gap-1.5 border-b border-theme-border bg-theme-surface-hover/50 px-1.5">
          <nav
            aria-label="Vistas de bandeja de Cuentas por Pagar"
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                    '-mb-px inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-t-md border border-b-0 px-1.5 py-1 text-[10.5px] whitespace-nowrap transition-colors xl:gap-1 xl:px-2 xl:text-[11px]',
                    isActive
                      ? 'border-emerald-300 bg-emerald-50 font-semibold text-emerald-900 shadow-[0_-1px_2px_rgba(16,185,129,0.12)] dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200'
                      : 'border-transparent font-medium text-theme-text-muted hover:bg-theme-surface/60 hover:text-theme-text',
                  )}
                >
                  <span>{tab.label}</span>
                  <span
                    className={cn(
                      'tabular-nums text-[10px] xl:text-[10.5px]',
                      isActive
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-theme-text-muted',
                    )}
                  >
                    ({tab.count})
                  </span>
                  {tab.id === 'PAID' && hasActiveFilters && tab.amount !== undefined && (
                    <span
                      className="hidden 2xl:inline tabular-nums text-[10px] font-semibold text-emerald-700 dark:text-emerald-400"
                      title="Pagos registrados y acreditados en ERP. Los antecedentes históricos sin monto comprobable no se incluyen."
                    >
                      · {formatClp(tab.amount)} ERP
                    </span>
                  )}
                  {tab.id !== 'PAID' && tab.amount !== undefined && (
                    <span
                      className={cn(
                        'hidden 2xl:inline tabular-nums text-[10px] font-semibold',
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

          <div className="flex shrink-0 flex-nowrap items-center gap-1 py-0.5">
            {selectedKeySet.size > 0 && (
              <div
                role="region"
                aria-label="Acciones de selección múltiple"
                className="inline-flex h-6 items-center gap-1 rounded border border-sky-500/30 bg-sky-500/[0.08] px-1.5 text-[10.5px] whitespace-nowrap"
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
                    className="inline-flex h-4.5 items-center gap-1 rounded bg-amber-600 px-1.5 text-[10px] font-semibold text-white hover:bg-amber-700"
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
                  className="inline-flex h-4.5 items-center gap-1 rounded bg-emerald-600 px-1.5 text-[10px] font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <CreditCard className="h-3 w-3" />
                  <span>Registrar pago</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsBulkScheduleModalOpen(true)}
                  className="inline-flex h-4.5 items-center gap-1 rounded bg-sky-600 px-1.5 text-[10px] font-semibold text-white hover:bg-sky-700"
                >
                  <Calendar className="h-3 w-3" />
                  <span>Programar pago</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedKeys([])}
                  title="Limpiar selección"
                  aria-label="Limpiar selección"
                  className="inline-flex h-4.5 items-center rounded border border-theme-border bg-theme-surface px-1.5 text-[10px] font-medium text-theme-text hover:bg-theme-surface-hover"
                >
                  Limpiar selección
                </button>
              </div>
            )}

            <label
              className={cn(
                'relative shrink-0',
                selectedKeySet.size > 0
                  ? 'w-24 md:w-28 lg:w-32'
                  : 'w-28 md:w-32 lg:w-36 xl:w-44 2xl:w-52',
              )}
            >
              <span className="sr-only">
                Buscar por descripción, beneficiario, folio, proveedor, RUT u OC
              </span>
              <Search className="pointer-events-none absolute left-1.5 top-1.5 h-3 w-3 text-theme-text-muted" />
              <input
                value={searchQuery}
                onChange={e => {
                  setSearchQuery(e.target.value)
                  setPage(1)
                }}
                placeholder="Descripción, beneficiario, folio, proveedor, RUT, OC…"
                className={cn(
                  erpInputClass,
                  'h-6 w-full rounded pl-6 text-[11px]',
                  isGlobalSearchActive ? 'pr-6' : 'pr-1.5',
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
                  className="absolute right-1 top-1 inline-flex h-4 w-4 items-center justify-center rounded text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </label>

            {selectedKeySet.size === 0 && (
              <SupplierSmartCombobox
                options={supplierOptions}
                value={supplierRut}
                onChange={nextRut => {
                  setSupplierRut(nextRut)
                  setPage(1)
                }}
                className="w-32 shrink-0 md:w-36 lg:w-40 xl:w-48 2xl:w-52"
              />
            )}

            <div ref={filtersPopoverRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setShowAdvancedFilters(prev => !prev)}
                aria-expanded={showAdvancedFilters}
                aria-haspopup="dialog"
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 text-[10.5px] font-medium whitespace-nowrap transition-colors xl:text-[11px]',
                  showAdvancedFilters || advancedFilterCount > 0
                    ? 'border-theme-accent/60 bg-theme-accent/10 text-theme-text'
                    : 'border-theme-border bg-theme-surface text-theme-text-muted hover:bg-theme-surface-hover hover:text-theme-text',
                )}
                title="Mostrar u ocultar filtros avanzados"
              >
                <SlidersHorizontal className="h-3 w-3" />
                <span>Filtros</span>
                {advancedFilterCount > 0 && (
                  <span className="tabular-nums font-semibold text-theme-accent">
                    ({advancedFilterCount})
                  </span>
                )}
              </button>

              {showAdvancedFilters && (
                <div
                  role="dialog"
                  aria-label="Filtros avanzados"
                  className="absolute right-0 top-full z-50 mt-1 w-80 rounded-md border border-theme-border bg-theme-surface p-2.5 text-xs shadow-lg"
                >
                  <div className="flex flex-col gap-2">
                    <label className="flex items-center justify-between gap-2">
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
                        className={cn(erpInputClass, 'h-6.5 w-44 rounded px-2 font-mono text-xs')}
                      />
                    </label>

                    {activeTab !== 'INCIDENTS' && (
                      <div className="flex flex-col gap-1">
                        <span className="text-[11px] font-medium text-theme-text-muted">
                          Emisión
                        </span>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="date"
                            value={dateFrom}
                            onChange={e => {
                              setDateFrom(e.target.value)
                              setPage(1)
                            }}
                            aria-label="Fecha de emisión desde"
                            className={cn(erpInputClass, 'h-6.5 min-w-0 flex-1 rounded px-1.5 text-xs')}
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
                            className={cn(erpInputClass, 'h-6.5 min-w-0 flex-1 rounded px-1.5 text-xs')}
                          />
                        </div>
                      </div>
                    )}

                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-theme-text-muted">
                        Recepción bodega
                      </span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="date"
                          value={receiptDateFrom}
                          onChange={e => {
                            setReceiptDateFrom(e.target.value)
                            setPage(1)
                          }}
                          aria-label="Fecha de recepción en bodega desde"
                          className={cn(erpInputClass, 'h-6.5 min-w-0 flex-1 rounded px-1.5 text-xs')}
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
                          className={cn(erpInputClass, 'h-6.5 min-w-0 flex-1 rounded px-1.5 text-xs')}
                        />
                      </div>
                    </div>

                    {activeTab !== 'INCIDENTS' && (
                      <label className="flex flex-col gap-1">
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
                          className={cn(erpSelectClass, 'h-6.5 w-full rounded px-2 text-xs')}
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
                </div>
              )}
            </div>

            <div ref={columnsPopoverRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setColumnsPopoverOpen(prev => !prev)}
                aria-expanded={columnsPopoverOpen}
                aria-haspopup="menu"
                aria-label="Columnas"
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 text-[11px] font-medium transition-colors',
                  columnsPopoverOpen || columnMode !== 'auto'
                    ? 'border-theme-accent/60 bg-theme-accent/10 text-theme-text'
                    : 'border-theme-border bg-theme-surface text-theme-text-muted hover:bg-theme-surface-hover hover:text-theme-text',
                )}
                title="Elegir columnas visibles"
              >
                <Columns3 className="h-3 w-3" />
                <span className="hidden 2xl:inline">Columnas</span>
              </button>

              {columnsPopoverOpen && (
                <div
                  role="menu"
                  aria-label="Configurar columnas visibles"
                  className="absolute right-0 top-full z-50 mt-1 w-64 rounded-md border border-theme-border bg-theme-surface p-2 text-[11px] shadow-lg"
                >
                  <div className="mb-1.5 flex items-center gap-1 border-b border-theme-border pb-1.5">
                    <button
                      type="button"
                      onClick={() => setColumnMode('auto')}
                      className={cn(
                        'flex-1 rounded px-2 py-1 text-[10.5px] font-medium transition-colors',
                        columnMode === 'auto'
                          ? 'bg-sky-600 text-white'
                          : 'bg-theme-surface-hover text-theme-text hover:bg-theme-bg',
                      )}
                    >
                      Auto por pestaña
                    </button>
                    <button
                      type="button"
                      onClick={() => setColumnMode('all')}
                      className={cn(
                        'flex-1 rounded px-2 py-1 text-[10.5px] font-medium transition-colors',
                        columnMode === 'all'
                          ? 'bg-sky-600 text-white'
                          : 'bg-theme-surface-hover text-theme-text hover:bg-theme-bg',
                      )}
                    >
                      Todas (17)
                    </button>
                  </div>

                  <div className="max-h-64 space-y-0.5 overflow-y-auto pr-0.5">
                    {TOGGLEABLE_CXP_COLUMNS.map(col => {
                      const checked = visibleColumns.some(v => v.id === col.id)
                      return (
                        <label
                          key={col.id}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-theme-surface-hover"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleCustomColumn(col.id)}
                              className="h-3.5 w-3.5 shrink-0 rounded border-theme-border accent-sky-600"
                            />
                            <span className="truncate text-theme-text">
                              {col.fullLabel}
                            </span>
                          </span>
                          <span className="shrink-0 text-[10px] text-theme-text-muted">
                            {col.shortLabel}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                title="Limpiar filtros aplicados"
                aria-label="Limpiar filtros aplicados"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-theme-border bg-theme-surface px-1.5 text-[10.5px] font-medium text-theme-text-muted transition-colors hover:bg-theme-surface-hover hover:text-theme-text"
              >
                <FilterX className="h-3 w-3" />
                <span className="hidden xl:inline">Limpiar</span>
              </button>
            )}

            {activeTab !== 'INCIDENTS' && (
              <button
                type="button"
                onClick={resetWidths}
                title="Restablecer anchos de columnas"
                aria-label="Restablecer anchos de columnas"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-theme-border bg-theme-surface text-theme-text-muted transition-colors hover:bg-theme-surface-hover hover:text-theme-text"
              >
                <RotateCcw className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>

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
                className="w-full min-w-[740px] table-fixed border-separate border-spacing-0 text-left"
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
              <thead className="text-[10.5px] font-semibold uppercase tracking-normal text-slate-600 dark:text-theme-text-muted [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:border-r [&_th]:border-theme-border [&_th]:bg-slate-50 [&_th]:px-1.5 [&_th]:py-1 [&_th]:last:border-r-0 dark:[&_th]:bg-theme-surface">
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
              <tbody className="text-[11.5px] [&_td]:border-b [&_td]:border-r [&_td]:border-theme-border/60 [&_td:last-child]:border-r-0 [&_tr:last-child_td]:border-b-0">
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
                          'h-[28px] cursor-pointer transition-colors hover:bg-theme-surface-hover/70',
                          isActiveRow && 'bg-sky-500/[0.08]',
                        )}
                        title="Doble clic para abrir el detalle de la incidencia de Bodega"
                      >
                        <td
                          className="truncate px-1.5 py-0.5 font-medium text-theme-text"
                          title={
                            incident.issuerRutNormalized
                              ? `${supplierName} · RUT ${formatRut(incident.issuerRutNormalized)}`
                              : supplierName
                          }
                        >
                          {supplierName}
                        </td>
                        <td className="truncate px-1.5 py-0.5 font-mono tabular-nums text-theme-text">
                          {docLabel}
                        </td>
                        <td
                          className="truncate px-1.5 py-0.5 font-mono text-theme-text-muted"
                          title={incident.purchaseOrderCorrelatives.join(', ')}
                        >
                          {incident.purchaseOrderCorrelatives.join(', ') || '—'}
                        </td>
                        <td className="px-1.5 py-0.5 whitespace-nowrap tabular-nums text-theme-text">
                          {latestReceivedDate
                            ? formatCivilDate(latestReceivedDate)
                            : '—'}
                        </td>
                        <td className="px-1.5 py-0.5 whitespace-nowrap tabular-nums text-theme-text-muted">
                          {docDate ? formatCivilDate(docDate) : '—'}
                        </td>
                        <td className="px-1.5 py-0.5 text-right whitespace-nowrap font-medium tabular-nums text-theme-text">
                          {formatClp(incident.monetary.receivedGrossAmountClp)}
                        </td>
                        <td
                          className={cn(
                            'truncate px-1.5 py-0.5 font-medium',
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
              style={{
                width: '100%',
                minWidth: `${fluidLayout.minTableWidthPx}px`,
              }}
              className="table-fixed border-separate border-spacing-0 text-left"
            >
              <colgroup>
                {visibleColumns.map(col => (
                  <col
                    key={col.id}
                    style={{ width: `${fluidLayout.percentages[col.id] ?? 0}%` }}
                  />
                ))}
              </colgroup>
              <thead className="text-[9.5px] font-semibold uppercase tracking-normal text-slate-600 dark:text-theme-text-muted xl:text-[10.5px]">
                <tr className="[&_th]:sticky [&_th]:top-0 [&_th]:z-20 [&_th]:h-[28px] [&_th]:border-b [&_th]:border-theme-border [&_th]:bg-slate-50 dark:[&_th]:bg-theme-surface">
                  {visibleColumns.map(col =>
                    col.id === 'select' ? (
                      <th
                        key={col.id}
                        style={{
                          width: `${fluidLayout.percentages[col.id] ?? 0}%`,
                        }}
                        className="border-r border-theme-border/50 px-1 py-1 text-center"
                      >
                        <input
                          type="checkbox"
                          aria-label="Seleccionar obligaciones elegibles de la página"
                          disabled={pageEligibleKeys.length === 0}
                          checked={allPageEligibleSelected}
                          onChange={e => {
                            if (e.target.checked) {
                              setSelectedKeys(prev =>
                                Array.from(
                                  new Set([...prev, ...pageEligibleKeys]),
                                ),
                              )
                            } else {
                              const pageSet = new Set(pageEligibleKeys)
                              setSelectedKeys(prev =>
                                prev.filter(k => !pageSet.has(k)),
                              )
                            }
                          }}
                          className="h-3.5 w-3.5 rounded border-theme-border accent-sky-600"
                        />
                      </th>
                    ) : (
                      renderSortableHeader(col)
                    ),
                  )}
                </tr>
              </thead>
              <tbody className="text-[11px] xl:text-[11.5px] 2xl:text-[12px] [&_td]:border-b [&_td]:border-r [&_td]:border-theme-border/60 [&_td:last-child]:border-r-0 [&_tr:last-child_td]:border-b-0">
                {paginated.items.length === 0 ? (
                  <tr>
                    <td
                      colSpan={visibleColumns.length}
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

                    const renderCell = (col: CxpInboxColumnDef) => {
                      const dividerClass = sectionDividerIds.has(col.id)
                        ? 'border-r-2! border-r-slate-300! dark:border-r-slate-600!'
                        : undefined
                      const cellPad = 'px-1.5 py-0.5 xl:px-2'

                      switch (col.id) {
                        case 'select':
                          return (
                            <td
                              key={col.id}
                              className={cn('px-1 py-0.5 text-center', dividerClass)}
                            >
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
                          )

                        case 'emissionDate':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'whitespace-nowrap tabular-nums text-theme-text',
                                dividerClass,
                              )}
                            >
                              {entry.dates.siiEmissionDate
                                ? formatCivilDate(entry.dates.siiEmissionDate)
                                : '—'}
                            </td>
                          )

                        case 'receiptDate':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'whitespace-nowrap tabular-nums text-theme-text',
                                dividerClass,
                              )}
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
                          )

                        case 'supplier':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'font-medium text-theme-text',
                                dividerClass,
                              )}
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
                                    className="truncate text-[10px] font-normal text-theme-text-muted"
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
                          )

                        case 'folio':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'truncate whitespace-nowrap font-mono tabular-nums text-theme-text',
                                dividerClass,
                              )}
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
                              <div className="inline-flex items-center gap-1">
                                {entry.directExpense ? (
                                  <span className="font-sans text-[10.5px] font-medium text-theme-text-muted">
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
                                    className="inline-flex items-center gap-0.5 rounded px-0.5 py-0.5 text-[10px] font-semibold text-theme-accent transition-colors hover:bg-theme-accent/15"
                                  >
                                    <FolderOpen className="h-3 w-3 shrink-0" />
                                    <span className="tabular-nums">
                                      {(entry.bsaleDocumentId !== null ? 1 : 0) + entry.receipts.length}
                                    </span>
                                  </button>
                                )}
                              </div>
                            </td>
                          )

                        case 'dueDate':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'truncate whitespace-nowrap tabular-nums',
                                dividerClass,
                              )}
                            >
                              <div className="inline-flex max-w-full items-center gap-0.5">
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
                                        ? `~${formatCivilDate(dueDateInfo.dueDate)}`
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
                                      <Pencil className="h-2.5 w-2.5" />
                                    </button>
                                  )}
                              </div>
                            </td>
                          )

                        case 'siiAmount':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'text-right whitespace-nowrap font-medium tabular-nums text-theme-text',
                                dividerClass,
                              )}
                              title={
                                entry.monetary.siiSpecificTaxAmount !== null &&
                                entry.monetary.siiSpecificTaxAmount > 0
                                  ? `Incluye impuesto específico por ${formatClp(entry.monetary.siiSpecificTaxAmount)}`
                                  : undefined
                              }
                            >
                              {formatClp(entry.monetary.siiTotalAmountClp)}
                            </td>
                          )

                        case 'creditNoteAmount':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'text-right whitespace-nowrap font-medium tabular-nums text-amber-800 dark:text-amber-200',
                                dividerClass,
                              )}
                            >
                              {creditNoteAmountClp > 0 ? formatClp(creditNoteAmountClp) : '—'}
                            </td>
                          )

                        case 'receivedAmount':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'text-right whitespace-nowrap tabular-nums text-theme-text',
                                dividerClass,
                              )}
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
                          )

                        case 'paidAmount':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'text-right whitespace-nowrap tabular-nums text-theme-text',
                                dividerClass,
                              )}
                              title="Total pagado acreditado: pagos históricos previos y pagos registrados en el módulo."
                            >
                              {paidAmountClp !== null ? (
                                formatClp(paidAmountClp)
                              ) : (
                                <span className="text-theme-text-muted">—</span>
                              )}
                            </td>
                          )

                        case 'difference':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'text-right whitespace-nowrap tabular-nums',
                                dividerClass,
                              )}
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
                          )

                        case 'pendingBalance':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'text-right whitespace-nowrap font-medium tabular-nums',
                                dividerClass,
                              )}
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
                          )

                        case 'scheduledPaymentDate':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'truncate whitespace-nowrap tabular-nums',
                                dividerClass,
                              )}
                            >
                              {activeScheduledDate && scheduleInfo ? (
                                <button
                                  type="button"
                                  onClick={openScheduleTarget}
                                  className={cn(
                                    'inline-flex max-w-full items-center gap-1 font-medium hover:underline',
                                    scheduleInfo.nextTimingStatus === 'OVERDUE'
                                      ? 'text-red-600 dark:text-red-400'
                                      : scheduleInfo.nextTimingStatus === 'TODAY'
                                        ? 'text-amber-700 dark:text-amber-400'
                                        : 'text-sky-700 dark:text-sky-400',
                                  )}
                                  title={`Programado: ${formatClp(scheduleInfo.totalScheduledClp)} en ${scheduleInfo.activeCount} cuota(s) · Sin programar: ${formatClp(scheduleInfo.availableToScheduleClp)}. Clic para editar o fraccionar.`}
                                >
                                  <Calendar className="h-3 w-3 shrink-0" />
                                  <span className="truncate">
                                    {formatCivilDate(activeScheduledDate)}
                                  </span>
                                  {scheduleInfo.activeCount > 1 && (
                                    <span className="shrink-0 rounded bg-sky-500/15 px-1 text-[9.5px] font-semibold text-sky-700 dark:text-sky-300">
                                      +{scheduleInfo.activeCount - 1}
                                    </span>
                                  )}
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
                                  className="text-[10.5px] font-medium text-theme-text-muted hover:text-sky-700 dark:hover:text-sky-400"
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
                          )

                        case 'effectivePaymentDate':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'whitespace-nowrap tabular-nums text-theme-text',
                                dividerClass,
                              )}
                            >
                              {financialOverlay?.effectivePaymentDate ? (
                                formatCivilDate(financialOverlay.effectivePaymentDate)
                              ) : (
                                <span className="text-theme-text-muted">—</span>
                              )}
                            </td>
                          )

                        case 'financialStatus':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'truncate font-medium',
                                isHistoricalUnreconciledEntry(entry, financialOverlay)
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : semanticTextToneClass(compactFinancial.tone),
                                dividerClass,
                              )}
                              title={
                                isHistoricalUnreconciledEntry(entry, financialOverlay)
                                  ? 'Documento histórico sin conciliar en Excel ni incorporado en Cuentas por Pagar.'
                                  : compactFinancial.title
                              }
                            >
                              <div className="inline-flex max-w-full items-center gap-1">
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
                          )

                        case 'monetaryStatus':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'truncate font-medium',
                                semanticTextToneClass(monetaryBadge.tone),
                                dividerClass,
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
                          )

                        case 'receptionStatus':
                          return (
                            <td
                              key={col.id}
                              className={cn(
                                cellPad,
                                'truncate font-medium',
                                semanticTextToneClass(receptionBadge.tone),
                                dividerClass,
                              )}
                              title={
                                receptionBadge.detail
                                  ? `${receptionBadge.label} · ${receptionBadge.detail}`
                                  : receptionBadge.label
                              }
                            >
                              {resolveCompactReceptionLabel(entry)}
                            </td>
                          )
                      }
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
                          'h-[28px] cursor-pointer transition-colors hover:bg-theme-surface-hover/70',
                          entry.isHistoricalPreErpReceipts && 'opacity-85',
                          isActiveRow && 'bg-sky-500/[0.08]',
                        )}
                        title="Doble clic para abrir el panel lateral de conciliación y respaldos"
                      >
                        {visibleColumns.map(col => renderCell(col))}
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
        <footer className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-x-2 border-theme-border border-x-emerald-300! bg-slate-50/60 px-2.5 py-1 text-[11px] text-theme-text-muted dark:border-x-emerald-700/70! dark:bg-slate-900/30">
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
