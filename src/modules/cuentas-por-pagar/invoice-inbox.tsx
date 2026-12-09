'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  CreditCard,
  FilterX,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from 'lucide-react'
import {
  getCxpBsaleSyncStatusAction,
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
import type {
  BsaleFinancialSummaryCounts,
  InvoiceFinancialStatusOverlay,
  ResolvedPaymentScheduleInfo,
} from './bsale-financial-balance-resolver'
import {
  BulkScheduleModal,
  ObligationScheduleModal,
  ScheduleTimingBadge,
  type BulkScheduleCandidate,
  type ObligationScheduleTarget,
} from './payment-schedule-modals'
import {
  GroupedPaymentModal,
  type GroupedPaymentCandidate,
} from './grouped-payment-modal'
import type { CxpBsaleSyncStatusSummary } from './cxp-bsale-sync-service'
import { BsaleReconciliationDetailPanel } from './bsale-reconciliation-detail-panel'
import { DirectExpenseModal } from './direct-expense-modal'
import {
  buildBsaleSupplierFilterOptions,
  extractBodegaIncidentsFromReport,
  extractSiiInvoicesFromReport,
  filterAndPaginateBsaleInvoices,
  filterBodegaIncidents,
  formatSignedClpDifference,
  getLatestReceiptReceivedDate,
  hasRegisteredReception,
  isHistoricalUnreconciledEntry,
  resolveFinancialInboxGroup,
  resolveMonetaryReconciliationBadge,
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
    defaultWidth: 96,
    minWidth: 80,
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
    defaultWidth: 98,
    minWidth: 82,
    maxWidth: 145,
    sortable: true,
    sortKey: 'dueDate',
    sortType: 'date',
  },
  {
    id: 'siiAmount',
    defaultWidth: 104,
    minWidth: 86,
    maxWidth: 160,
    sortable: true,
    sortKey: 'siiAmount',
    sortType: 'number',
  },
  {
    id: 'receivedAmount',
    defaultWidth: 108,
    minWidth: 88,
    maxWidth: 165,
    sortable: true,
    sortKey: 'receivedAmount',
    sortType: 'number',
  },
  {
    id: 'difference',
    defaultWidth: 96,
    minWidth: 80,
    maxWidth: 150,
    sortable: true,
    sortKey: 'difference',
    sortType: 'number',
  },
  {
    id: 'pendingBalance',
    defaultWidth: 112,
    minWidth: 92,
    maxWidth: 165,
    sortable: true,
    sortKey: 'pendingBalance',
    sortType: 'number',
  },
  {
    id: 'scheduledPaymentDate',
    defaultWidth: 132,
    minWidth: 108,
    maxWidth: 175,
    sortable: true,
    sortKey: 'scheduledPaymentDate',
    sortType: 'date',
  },
  {
    id: 'effectivePaymentDate',
    defaultWidth: 126,
    minWidth: 106,
    maxWidth: 170,
    sortable: true,
    sortKey: 'effectivePaymentDate',
    sortType: 'date',
  },
  {
    id: 'financialStatus',
    defaultWidth: 132,
    minWidth: 106,
    maxWidth: 210,
    sortable: true,
    sortKey: 'financialStatus',
    sortType: 'text',
  },
  {
    id: 'monetaryStatus',
    defaultWidth: 124,
    minWidth: 102,
    maxWidth: 200,
    sortable: true,
    sortKey: 'monetaryStatus',
    sortType: 'text',
  },
  {
    id: 'receptionStatus',
    defaultWidth: 132,
    minWidth: 106,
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
        label: 'Pagada (Excel)',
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
        label: 'Pendiente (Excel)',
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
  if (entry.receptionStatus === 'COMPLETE') return 'Completa'
  if (entry.receptionStatus === 'PARTIAL') return 'Parcial'
  if (entry.receptionStatus === 'PENDING_DOCUMENT_LINK') return 'Vínculo pend.'
  if (entry.isHistoricalPreErpReceipts) return 'Histórica'
  return 'Sin recepción'
}

export function InvoiceInbox({
  report,
  financialByKey,
  financialCounts,
  initialSyncStatus,
}: {
  report: BsaleBodegaReconciliationReport
  financialByKey?: Record<string, InvoiceFinancialStatusOverlay>
  financialCounts?: BsaleFinancialSummaryCounts
  initialSyncStatus?: CxpBsaleSyncStatusSummary
}) {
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

  const [activeTab, setActiveTab] = useState<InboxTabValue>('TO_PAY')
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [supplierRut, setSupplierRut] = useState('ALL')
  const [folioQuery, setFolioQuery] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [receiptDateFrom, setReceiptDateFrom] = useState('')
  const [receiptDateTo, setReceiptDateTo] = useState('')
  const [reconciliationFilter, setReconciliationFilter] =
    useState<BsaleReconciliationFilterValue>('ALL')
  const [sortColumn, setSortColumn] =
    useState<BsaleInvoiceSortColumn>('emissionDate')
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(null)
  const [rawSelectedKeys, setSelectedKeys] = useState<string[]>([])
  const [scheduleOverrides, setScheduleOverrides] = useState<
    Record<string, ResolvedPaymentScheduleInfo>
  >({})
  const [isBulkScheduleModalOpen, setIsBulkScheduleModalOpen] = useState(false)
  const [isGroupedPaymentModalOpen, setIsGroupedPaymentModalOpen] =
    useState(false)
  const [singleScheduleTarget, setSingleScheduleTarget] =
    useState<ObligationScheduleTarget | null>(null)

  const {
    widths,
    setColumnWidth,
    persist: persistWidths,
    reset: resetWidths,
  } = useOperationalTableWidths(TABLE_PREFS_KEY, CXP_BSALE_COLUMNS)

  const siiInvoices = useMemo(
    () => extractSiiInvoicesFromReport(report),
    [report],
  )

  const bodegaIncidents = useMemo(
    () => extractBodegaIncidentsFromReport(report),
    [report],
  )

  const supplierOptions = useMemo(
    () => buildBsaleSupplierFilterOptions(siiInvoices),
    [siiInvoices],
  )

  const effectiveFinancialByKey = useMemo(() => {
    if (!financialByKey) return undefined
    const overrideKeys = Object.keys(scheduleOverrides)
    if (overrideKeys.length === 0) return financialByKey
    const merged: Record<string, InvoiceFinancialStatusOverlay> = {}
    for (const [key, overlay] of Object.entries(financialByKey)) {
      const ov = scheduleOverrides[key]
      if (ov) {
        merged[key] = {
          ...overlay,
          paymentSchedule: ov,
        }
      } else {
        merged[key] = overlay
      }
    }
    return merged
  }, [financialByKey, scheduleOverrides])

  const financialSummary = useMemo(
    () => summarizeFinancialInboxGroups(siiInvoices, effectiveFinancialByKey),
    [siiInvoices, effectiveFinancialByKey],
  )

  const financialPrimaryFilter: FinancialPrimaryFilterValue = activeTab

  const paginated = useMemo(
    () =>
      filterAndPaginateBsaleInvoices(siiInvoices, {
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
      siiInvoices,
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

  const eligibleKeySet = useMemo(() => {
    const keys = new Set<string>()
    for (const entry of siiInvoices) {
      const overlay = effectiveFinancialByKey?.[entry.reconciliationKey]
      const group = resolveFinancialInboxGroup(overlay)
      const pendingClp =
        overlay?.financialBalance.currentBalanceClp ??
        overlay?.financialBalance.historicalPendingExcelEvidence
          ?.pendingBalanceClp ??
        0
      if (
        (group === 'TO_PAY_EXCEL' || group === 'CONFIRMED_DEBT') &&
        overlay?.paymentBlock.canRegisterPayment &&
        !overlay.financialBalance.isFullyPaid &&
        pendingClp > 0
      ) {
        keys.add(entry.reconciliationKey)
      }
    }
    return keys
  }, [siiInvoices, effectiveFinancialByKey])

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
      const pending = resolvePendingBalanceClp(effectiveFinancialByKey?.[key])
      if (pending != null && Number.isFinite(pending) && pending > 0) {
        total += Math.round(pending)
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
    const entryByKey = new Map(siiInvoices.map(e => [e.reconciliationKey, e]))
    const list: BulkScheduleCandidate[] = []
    for (const key of selectedKeys) {
      const entry = entryByKey.get(key)
      const overlay = effectiveFinancialByKey?.[key]
      if (!entry || !overlay) continue
      const pendingClp =
        overlay.financialBalance.currentBalanceClp ??
        overlay.financialBalance.historicalPendingExcelEvidence
          ?.pendingBalanceClp ??
        0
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
  }, [selectedKeys, siiInvoices, effectiveFinancialByKey])

  const groupedPaymentSelection = useMemo(() => {
    if (selectedKeys.length === 0) {
      return {
        candidates: [] as GroupedPaymentCandidate[],
        canRegister: false,
        reason: null as string | null,
      }
    }
    const entryByKey = new Map(siiInvoices.map(e => [e.reconciliationKey, e]))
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
      const pendingClp =
        overlay.financialBalance.currentBalanceClp ??
        overlay.financialBalance.historicalPendingExcelEvidence
          ?.pendingBalanceClp ??
        0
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
  }, [selectedKeys, siiInvoices, effectiveFinancialByKey])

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
      report.entries.find(e => e.reconciliationKey === activeDetailKey) ?? null
    )
  }, [activeDetailKey, report.entries])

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
    options?: { align?: 'left' | 'right' | 'center' },
  ) {
    const column = COLUMN_BY_ID[colId]
    const align = options?.align ?? 'left'
    const active = sortColumn === colId
    return (
      <th
        style={{ width: `${widths[colId] ?? column.defaultWidth}px` }}
        className={cn(
          'relative select-none border-r border-theme-border/50 px-2 py-1.5 whitespace-nowrap last:border-r-0',
          align === 'right' && 'text-right',
          align === 'center' && 'text-center',
        )}
      >
        <button
          type="button"
          onClick={() => handleSortColumn(colId)}
          className={cn(
            'group inline-flex max-w-full items-center gap-1 font-semibold uppercase tracking-wide transition-colors hover:text-theme-text',
            align === 'right' && 'ml-auto justify-end',
            active && 'text-theme-accent',
          )}
          title={`Ordenar por ${label}`}
        >
          <span className="truncate">{label}</span>
          <OperationalTableSortIndicator
            active={active}
            direction={active ? sortDirection : undefined}
          />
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
    <div className="flex w-full flex-col gap-2 md:h-[calc(100vh-5.75rem)]">
      {/* Encabezado compacto */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-theme-border pb-1.5">
        <div className="flex flex-wrap items-baseline gap-2 min-w-0">
          <h1 className="text-[15px] font-semibold tracking-tight text-theme-text">
            Cuentas por Pagar
          </h1>
          <span className="text-xs font-medium text-theme-text-muted">
            Caylo
          </span>
          <span className="hidden sm:inline text-[11px] text-theme-text-muted">
            · {financialSummary.totalInvoices} facturas SII 33/34 ·{' '}
            {counts.deferredBsaleNotesTotal} notas 61/56 fuera de deuda
          </span>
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
            title="Registrar una obligación de gasto directo (con o sin documento tributario)"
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

      {/* Franja horizontal plana de indicadores financieros con procedencia */}
      <div
        aria-label="Resumen financiero de cuentas por pagar"
        className="shrink-0 grid grid-cols-1 divide-y divide-theme-border border border-theme-border bg-theme-surface sm:grid-cols-2 sm:divide-y-0 sm:divide-x lg:grid-cols-4"
      >
        <button
          type="button"
          onClick={() => selectTab('TO_PAY')}
          title="Deuda total reconocida (incluye Por pagar, Programados y Reconocidas sin recepción)."
          className={cn(
            'flex flex-col justify-center px-3 py-1.5 text-left transition-colors hover:bg-theme-surface-hover/60',
            activeTab === 'TO_PAY' && 'bg-amber-500/[0.06]',
          )}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Deuda reconocida ({financialSummary.recognizedDebtCount})
            </span>
            <span className="text-[14px] font-semibold tabular-nums text-amber-700 dark:text-amber-400">
              {formatClp(financialSummary.recognizedDebtTotalClp)}
            </span>
          </div>
          <p className="truncate text-[11px] tabular-nums text-theme-text-muted">
            Por pagar: {formatClp(financialSummary.toPayTotalClp)} · Prog.:{' '}
            {formatClp(financialSummary.scheduledTotalClp)} · Sin rec.:{' '}
            {formatClp(financialSummary.siiNoReceiptRecognizedTotalClp)}
          </p>
        </button>

        <button
          type="button"
          onClick={() => selectTab('SCHEDULED')}
          title="Obligaciones con programación de pago total o parcial vigente."
          className={cn(
            'flex flex-col justify-center px-3 py-1.5 text-left transition-colors hover:bg-theme-surface-hover/60',
            activeTab === 'SCHEDULED' && 'bg-sky-500/[0.06]',
          )}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Programado ({financialSummary.scheduledCount})
            </span>
            <span className="text-[14px] font-semibold tabular-nums text-sky-700 dark:text-sky-400">
              {formatClp(financialSummary.scheduledAmountTotalClp)}
            </span>
          </div>
          <p className="truncate text-[11px] tabular-nums text-theme-text-muted">
            Saldo: {formatClp(financialSummary.scheduledTotalClp)} · Sin prog.:{' '}
            {formatClp(financialSummary.scheduledUnscheduledTotalClp)}
          </p>
        </button>

        <button
          type="button"
          onClick={() => selectTab('SII_NO_RECEIPT')}
          title="Facturas emitidas por SII sin recepción física o administrativa registrada (no pagadas ni programadas)."
          className={cn(
            'flex flex-col justify-center px-3 py-1.5 text-left transition-colors hover:bg-theme-surface-hover/60',
            activeTab === 'SII_NO_RECEIPT' && 'bg-slate-500/[0.07]',
          )}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Sin recepción ({financialSummary.siiNoReceiptCount})
            </span>
            <span className="text-[14px] font-semibold tabular-nums text-theme-text">
              {formatClp(financialSummary.siiNoReceiptTotalClp)}
            </span>
          </div>
          <p className="truncate text-[11px] tabular-nums text-theme-text-muted">
            Rec.: {formatClp(financialSummary.siiNoReceiptRecognizedTotalClp)} (
            {financialSummary.siiNoReceiptRecognizedCount}) · Sin clasif.:{' '}
            {formatClp(financialSummary.siiNoReceiptUnclassifiedTotalClp)} (
            {financialSummary.siiNoReceiptUnclassifiedCount})
          </p>
        </button>

        <button
          type="button"
          onClick={() => selectTab('PAID')}
          title="Pagadas según Excel (saldo $0 histórico) y pagadas acreditadas en el ERP."
          className={cn(
            'flex flex-col justify-center px-3 py-1.5 text-left transition-colors hover:bg-theme-surface-hover/60',
            activeTab === 'PAID' && 'bg-emerald-500/[0.06]',
          )}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Pagadas ({financialSummary.paidCount})
            </span>
            <span className="text-[14px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
              $0
            </span>
          </div>
          <p className="truncate text-[11px] tabular-nums text-theme-text-muted">
            Excel: {financialSummary.historicalExcelPaidCount} (
            {financialCounts?.historicalExcelInformedDateCount ?? 0} inf. /{' '}
            {financialCounts?.historicalExcelAssumedDateCount ?? 0} asum.) · ERP:{' '}
            {financialSummary.accreditedPaidCount}
          </p>
        </button>
      </div>

      {/* Contenedor principal de pestañas, filtros y grilla */}
      <section className="flex min-h-0 flex-1 flex-col overflow-hidden border border-theme-border bg-theme-surface">
        {/* Barra de pestañas horizontales y filtros principales */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-theme-border px-3">
          <nav
            aria-label="Vistas de bandeja de facturas"
            className="flex items-center gap-0.5 overflow-x-auto"
          >
            {(
              [
                {
                  id: 'TO_PAY',
                  label: 'Por pagar',
                  count: financialSummary.toPayCount,
                },
                {
                  id: 'SCHEDULED',
                  label: 'Programados',
                  count: financialSummary.scheduledCount,
                },
                {
                  id: 'PAID',
                  label: 'Pagadas',
                  count: financialSummary.paidCount,
                },
                {
                  id: 'SII_NO_RECEIPT',
                  label: 'Emitidas por SII (sin recepción)',
                  count: financialSummary.siiNoReceiptCount,
                },
                {
                  id: 'INCIDENTS',
                  label: 'Incidencias',
                  count: bodegaIncidents.length + financialSummary.incidentsSiiCount,
                },
                {
                  id: 'ALL',
                  label: 'Todas',
                  count: financialSummary.totalInvoices,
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
                    '-mb-px inline-flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-[12px] whitespace-nowrap transition-colors',
                    isActive
                      ? 'border-theme-accent font-semibold text-theme-text'
                      : 'border-transparent font-medium text-theme-text-muted hover:text-theme-text',
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="tabular-nums text-[11px] text-theme-text-muted">
                    ({tab.count})
                  </span>
                </button>
              )
            })}
          </nav>

          <div className="flex flex-wrap items-center gap-1.5 py-1.5 w-full xl:w-auto">
            <label className="relative flex-1 sm:flex-none sm:w-52">
              <span className="sr-only">
                Buscar proveedor, RUT, folio u OC
              </span>
              <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-theme-text-muted" />
              <input
                value={searchQuery}
                onChange={e => {
                  setSearchQuery(e.target.value)
                  setPage(1)
                }}
                placeholder="Buscar proveedor, RUT, folio u OC…"
                className={cn(erpInputClass, 'h-7 w-full rounded pl-7 pr-2 text-xs')}
              />
            </label>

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

        {/* Grilla de incidencias de Bodega (cuando aplica en pestaña Incidencias) */}
        {activeTab === 'INCIDENTS' &&
          (filteredIncidents.length > 0 || paginated.totalItems === 0) && (
            <div
              className={cn(
                'overflow-auto',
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
        {(activeTab !== 'INCIDENTS' || paginated.totalItems > 0) && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {selectedKeySet.size > 0 && (
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-sky-500/30 bg-sky-500/[0.06] px-3 py-1.5 text-[12px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-sky-800 dark:text-sky-300">
                    {selectedKeySet.size} obligación(es) elegible(s) seleccionada(s)
                  </span>
                  <span
                    className="text-sky-700/60 dark:text-sky-300/50"
                    aria-hidden="true"
                  >
                    |
                  </span>
                  <span className="text-sky-900 dark:text-sky-200">
                    Total seleccionado:{' '}
                    <strong className="font-bold tabular-nums">
                      {formatClp(selectedTotalPendingClp)}
                    </strong>
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!groupedPaymentSelection.canRegister}
                    onClick={() => setIsGroupedPaymentModalOpen(true)}
                    title={
                      groupedPaymentSelection.reason ??
                      'Registrar pago individual o agrupado del beneficiario'
                    }
                    className="inline-flex h-6 items-center gap-1 rounded bg-emerald-600 px-2.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <CreditCard className="h-3 w-3" />
                    <span>Registrar pago</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsBulkScheduleModalOpen(true)}
                    className="inline-flex h-6 items-center gap-1 rounded bg-sky-600 px-2.5 text-[11px] font-semibold text-white hover:bg-sky-700"
                  >
                    <Calendar className="h-3 w-3" />
                    <span>Programar pago</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedKeys([])}
                    className="inline-flex h-6 items-center rounded border border-theme-border bg-theme-surface px-2 text-[11px] font-medium text-theme-text hover:bg-theme-surface-hover"
                  >
                    Limpiar
                  </button>
                </div>
              </div>
            )}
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
              <thead className="text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-theme-text-muted [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:border-theme-border [&_th]:bg-slate-50 dark:[&_th]:bg-theme-surface">
                <tr>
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
                  {renderSortableHeader('siiAmount', 'Monto SII', {
                    align: 'right',
                  })}
                  {renderSortableHeader('receivedAmount', 'Monto recibido', {
                    align: 'right',
                  })}
                  {renderSortableHeader('difference', 'Diferencia', {
                    align: 'right',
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
                      No se encontraron facturas SII con los filtros seleccionados.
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
                    const compactFinancial =
                      resolveCompactFinancialState(financialOverlay)
                    const monetaryBadge = resolveMonetaryReconciliationBadge(entry)
                    const receptionBadge = resolvePhysicalReceptionBadge(entry)
                    const dueDateInfo = financialOverlay?.dueDateInfo
                    const latestReceivedDate =
                      getLatestReceiptReceivedDate(entry)
                    const supplierName =
                      entry.bodegaSupplierName ||
                      entry.bsaleSupplierName ||
                      'Proveedor sin nombre'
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
                        financialOverlay.financialBalance.currentBalanceClp ??
                        financialOverlay.financialBalance
                          .historicalPendingExcelEvidence?.pendingBalanceClp ??
                        0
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
                          className="truncate px-2 py-0.5 font-medium text-theme-text"
                          title={`${supplierName} · RUT ${formatRut(entry.issuerRutNormalized)}`}
                        >
                          {supplierName}
                        </td>

                        {/* 4. Folio */}
                        <td
                          className="truncate px-2 py-0.5 whitespace-nowrap font-mono tabular-nums text-theme-text"
                          title={
                            entry.codeSii === '34'
                              ? `Factura Exenta Electrónica (SII 34) · Folio ${entry.documentFolio}`
                              : `Factura Electrónica Afecta (SII 33) · Folio ${entry.documentFolio}`
                          }
                        >
                          {entry.codeSii === '34'
                            ? `FE ${entry.documentFolio}`
                            : `FA ${entry.documentFolio}`}
                        </td>

                        {/* 5. Vencimiento */}
                        <td className="truncate px-2 py-0.5 whitespace-nowrap tabular-nums">
                          {financialGroup === 'CONFIRMED_DEBT' &&
                          dueDateInfo?.dueDate ? (
                            <span className="font-medium text-sky-700 dark:text-sky-400">
                              {formatCivilDate(dueDateInfo.dueDate)}
                            </span>
                          ) : financialGroup === 'PAID' ? (
                            <span className="text-emerald-700 dark:text-emerald-400">
                              Sin obligación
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

                        {/* 7. Monto recibido */}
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

                        {/* 8. Diferencia */}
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
                          className="px-2 py-0.5 text-right whitespace-nowrap font-medium tabular-nums"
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
                          {isHistoricalUnreconciledEntry(entry, financialOverlay)
                            ? 'Histórico sin conciliar'
                            : compactFinancial.label}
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
        <footer className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-theme-border bg-slate-50/60 px-3 py-1.5 text-[11.5px] text-theme-text-muted dark:bg-slate-900/30">
          <div className="flex flex-wrap items-center gap-2">
            {activeTab === 'INCIDENTS' ? (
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
                    facturas SII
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
                facturas SII
              </span>
            )}
            <span className="hidden md:inline text-theme-border">|</span>
            <span className="hidden md:inline text-[11px]">
              Doble clic en cualquier fila para abrir el detalle.
            </span>
          </div>

          {(activeTab !== 'INCIDENTS' || paginated.totalItems > 0) && (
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
        financial={
          activeEntry
            ? (effectiveFinancialByKey?.[activeEntry.reconciliationKey] ?? null)
            : null
        }
        onClose={() => setActiveDetailKey(null)}
        onFinancialUpdated={() => router.refresh()}
        onScheduleUpdated={(reconciliationKey, next) => {
          setScheduleOverrides(prev => ({
            ...prev,
            [reconciliationKey]: next,
          }))
          router.refresh()
        }}
      />

      <DirectExpenseModal
        open={directExpenseOpen}
        onClose={() => setDirectExpenseOpen(false)}
        onCreated={() => router.refresh()}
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
    </div>
  )
}
