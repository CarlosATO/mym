import type { OperationalTableColumn } from '@/components/ui/operational-table'
import type { InvoiceFinancialStatusOverlay } from './bsale-financial-balance-resolver'
import type {
  BsaleSupplierFilterOption,
  FinancialPrimaryFilterValue,
} from './bsale-reconciliation-view-model'

export type CxpInboxColumnGroup = 'select' | 'details' | 'amounts' | 'status'
export type CxpInboxColumnMode = 'auto' | 'all' | 'custom'

export type CxpInboxColumnId =
  | 'select'
  | 'emissionDate'
  | 'receiptDate'
  | 'supplier'
  | 'folio'
  | 'dueDate'
  | 'siiAmount'
  | 'creditNoteAmount'
  | 'receivedAmount'
  | 'paidAmount'
  | 'difference'
  | 'pendingBalance'
  | 'scheduledPaymentDate'
  | 'effectivePaymentDate'
  | 'financialStatus'
  | 'monetaryStatus'
  | 'receptionStatus'

export type CxpInboxColumnDef = OperationalTableColumn & {
  id: CxpInboxColumnId
  group: CxpInboxColumnGroup
  shortLabel: string
  fullLabel: string
  align?: 'left' | 'right' | 'center'
  title?: string
}

export const CXP_BSALE_COLUMNS: CxpInboxColumnDef[] = [
  {
    id: 'select',
    group: 'select',
    shortLabel: '',
    fullLabel: 'Selección',
    align: 'center',
    defaultWidth: 26,
    minWidth: 26,
    maxWidth: 26,
    sortable: false,
    resizable: false,
  },
  {
    id: 'emissionDate',
    group: 'details',
    shortLabel: 'Emisión',
    fullLabel: 'Fecha de emisión',
    defaultWidth: 74,
    minWidth: 62,
    maxWidth: 115,
    sortable: true,
    sortKey: 'emissionDate',
    sortType: 'date',
  },
  {
    id: 'receiptDate',
    group: 'details',
    shortLabel: 'Recep.',
    fullLabel: 'Fecha de recepción en Bodega',
    defaultWidth: 70,
    minWidth: 62,
    maxWidth: 115,
    sortable: true,
    sortKey: 'receiptDate',
    sortType: 'date',
  },
  {
    id: 'supplier',
    group: 'details',
    shortLabel: 'Proveedor',
    fullLabel: 'Proveedor / Gasto directo',
    defaultWidth: 164,
    minWidth: 120,
    maxWidth: 420,
    sortable: true,
    sortKey: 'supplier',
    sortType: 'text',
  },
  {
    id: 'folio',
    group: 'details',
    shortLabel: 'Folio',
    fullLabel: 'Folio y documentos asociados',
    defaultWidth: 88,
    minWidth: 74,
    maxWidth: 140,
    sortable: true,
    sortKey: 'folio',
    sortType: 'number',
  },
  {
    id: 'dueDate',
    group: 'details',
    shortLabel: 'Vence',
    fullLabel: 'Fecha de vencimiento',
    defaultWidth: 96,
    minWidth: 78,
    maxWidth: 135,
    sortable: true,
    sortKey: 'dueDate',
    sortType: 'date',
  },
  {
    id: 'siiAmount',
    group: 'amounts',
    shortLabel: 'Doc.',
    fullLabel: 'Monto documento',
    align: 'right',
    defaultWidth: 76,
    minWidth: 66,
    maxWidth: 150,
    sortable: true,
    sortKey: 'siiAmount',
    sortType: 'number',
  },
  {
    id: 'creditNoteAmount',
    group: 'amounts',
    shortLabel: 'NC',
    fullLabel: 'Nota de crédito',
    align: 'right',
    defaultWidth: 52,
    minWidth: 46,
    maxWidth: 130,
    sortable: true,
    sortKey: 'creditNoteAmount',
    sortType: 'number',
  },
  {
    id: 'receivedAmount',
    group: 'amounts',
    shortLabel: 'Recibido',
    fullLabel: 'Monto recepcionado en Bodega',
    align: 'right',
    defaultWidth: 82,
    minWidth: 66,
    maxWidth: 150,
    sortable: true,
    sortKey: 'receivedAmount',
    sortType: 'number',
  },
  {
    id: 'paidAmount',
    group: 'amounts',
    shortLabel: 'Pagado',
    fullLabel: 'Monto pagado acreditado',
    align: 'right',
    defaultWidth: 74,
    minWidth: 58,
    maxWidth: 145,
    sortable: true,
    sortKey: 'paidAmount',
    sortType: 'number',
  },
  {
    id: 'difference',
    group: 'amounts',
    shortLabel: 'Dif.',
    fullLabel: 'Dif. Doc. vs Recepción',
    align: 'right',
    title:
      'Diferencia = monto documento SII menos monto recepción. Positiva: documento superior a recepción. Negativa: recepción superior al documento. Cero: coincidencia de montos.',
    defaultWidth: 54,
    minWidth: 48,
    maxWidth: 140,
    sortable: true,
    sortKey: 'difference',
    sortType: 'number',
  },
  {
    id: 'pendingBalance',
    group: 'amounts',
    shortLabel: 'Saldo',
    fullLabel: 'Saldo pendiente',
    align: 'right',
    defaultWidth: 78,
    minWidth: 68,
    maxWidth: 150,
    sortable: true,
    sortKey: 'pendingBalance',
    sortType: 'number',
  },
  {
    id: 'scheduledPaymentDate',
    group: 'status',
    shortLabel: 'Próx. pago',
    fullLabel: 'Próximo pago programado',
    defaultWidth: 92,
    minWidth: 72,
    maxWidth: 175,
    sortable: true,
    sortKey: 'scheduledPaymentDate',
    sortType: 'date',
  },
  {
    id: 'effectivePaymentDate',
    group: 'status',
    shortLabel: 'Últ. pago',
    fullLabel: 'Último pago efectivo',
    defaultWidth: 74,
    minWidth: 64,
    maxWidth: 130,
    sortable: true,
    sortKey: 'effectivePaymentDate',
    sortType: 'date',
  },
  {
    id: 'financialStatus',
    group: 'status',
    shortLabel: 'Estado',
    fullLabel: 'Estado financiero',
    defaultWidth: 112,
    minWidth: 90,
    maxWidth: 190,
    sortable: true,
    sortKey: 'financialStatus',
    sortType: 'text',
  },
  {
    id: 'monetaryStatus',
    group: 'status',
    shortLabel: 'Concil.',
    fullLabel: 'Conciliación monetaria',
    defaultWidth: 78,
    minWidth: 64,
    maxWidth: 150,
    sortable: true,
    sortKey: 'monetaryStatus',
    sortType: 'text',
  },
  {
    id: 'receptionStatus',
    group: 'status',
    shortLabel: 'Est. rec.',
    fullLabel: 'Estado de recepción',
    defaultWidth: 84,
    minWidth: 70,
    maxWidth: 155,
    sortable: true,
    sortKey: 'receptionStatus',
    sortType: 'text',
  },
]

export const CXP_COLUMN_BY_ID: Record<CxpInboxColumnId, CxpInboxColumnDef> =
  Object.fromEntries(CXP_BSALE_COLUMNS.map(col => [col.id, col])) as Record<
    CxpInboxColumnId,
    CxpInboxColumnDef
  >

export const DEFAULT_TAB_COLUMNS: Record<
  FinancialPrimaryFilterValue,
  CxpInboxColumnId[]
> = {
  TO_PAY: [
    'select',
    'emissionDate',
    'receiptDate',
    'supplier',
    'folio',
    'dueDate',
    'siiAmount',
    'creditNoteAmount',
    'receivedAmount',
    'paidAmount',
    'difference',
    'pendingBalance',
    'scheduledPaymentDate',
  ],
  SII_NO_RECEIPT: [
    'select',
    'emissionDate',
    'supplier',
    'folio',
    'dueDate',
    'siiAmount',
    'creditNoteAmount',
    'pendingBalance',
    'financialStatus',
  ],
  SCHEDULED: [
    'select',
    'emissionDate',
    'supplier',
    'folio',
    'dueDate',
    'siiAmount',
    'creditNoteAmount',
    'paidAmount',
    'pendingBalance',
    'scheduledPaymentDate',
    'financialStatus',
  ],
  PAID: [
    'emissionDate',
    'receiptDate',
    'supplier',
    'folio',
    'siiAmount',
    'creditNoteAmount',
    'receivedAmount',
    'paidAmount',
    'difference',
    'effectivePaymentDate',
    'financialStatus',
  ],
  ALL: [
    'select',
    'emissionDate',
    'receiptDate',
    'supplier',
    'folio',
    'dueDate',
    'siiAmount',
    'creditNoteAmount',
    'paidAmount',
    'pendingBalance',
    'scheduledPaymentDate',
    'effectivePaymentDate',
    'financialStatus',
  ],
  INCIDENTS: [
    'select',
    'emissionDate',
    'receiptDate',
    'supplier',
    'folio',
    'dueDate',
    'siiAmount',
    'receivedAmount',
    'difference',
    'pendingBalance',
    'monetaryStatus',
    'receptionStatus',
  ],
  UNCLASSIFIED: [
    'select',
    'emissionDate',
    'supplier',
    'folio',
    'dueDate',
    'siiAmount',
    'creditNoteAmount',
    'pendingBalance',
    'financialStatus',
  ],
}

export const TOGGLEABLE_CXP_COLUMNS: CxpInboxColumnDef[] =
  CXP_BSALE_COLUMNS.filter(col => col.id !== 'select')

export function resolveVisibleCxpColumns({
  activeTab,
  isGlobalSearchActive,
  columnMode,
  customVisibleIds,
}: {
  activeTab: FinancialPrimaryFilterValue
  isGlobalSearchActive: boolean
  columnMode: CxpInboxColumnMode
  customVisibleIds: ReadonlyArray<CxpInboxColumnId>
}): CxpInboxColumnDef[] {
  if (columnMode === 'all') {
    return CXP_BSALE_COLUMNS
  }
  if (columnMode === 'custom') {
    const allowed = new Set<CxpInboxColumnId>(customVisibleIds)
    const filtered = CXP_BSALE_COLUMNS.filter(
      col => col.id === 'select' || allowed.has(col.id),
    )
    return filtered.length > 1
      ? filtered
      : DEFAULT_TAB_COLUMNS[isGlobalSearchActive ? 'ALL' : activeTab].map(
          id => CXP_COLUMN_BY_ID[id],
        )
  }
  const tabKey: FinancialPrimaryFilterValue = isGlobalSearchActive
    ? 'ALL'
    : activeTab
  return DEFAULT_TAB_COLUMNS[tabKey].map(id => CXP_COLUMN_BY_ID[id])
}

export function resolveSectionDividerColumnIds(
  visibleColumns: ReadonlyArray<CxpInboxColumnDef>,
): Set<CxpInboxColumnId> {
  const dividers = new Set<CxpInboxColumnId>()
  let lastDetailsIdx = -1
  let lastAmountsIdx = -1
  let hasAfterDetails = false
  let hasStatusAfterAmounts = false

  for (let i = 0; i < visibleColumns.length; i++) {
    const col = visibleColumns[i]
    if (col.group === 'details') {
      lastDetailsIdx = i
    } else if (col.group === 'amounts') {
      lastAmountsIdx = i
      if (lastDetailsIdx >= 0) hasAfterDetails = true
    } else if (col.group === 'status') {
      if (lastDetailsIdx >= 0) hasAfterDetails = true
      if (lastAmountsIdx >= 0) hasStatusAfterAmounts = true
    }
  }

  if (lastDetailsIdx >= 0 && hasAfterDetails) {
    dividers.add(visibleColumns[lastDetailsIdx].id)
  }
  if (lastAmountsIdx >= 0 && hasStatusAfterAmounts) {
    dividers.add(visibleColumns[lastAmountsIdx].id)
  }
  return dividers
}

export function computeFluidColumnPercentages(
  visibleColumns: ReadonlyArray<CxpInboxColumnDef>,
  widths: Record<string, number>,
  columnMode: CxpInboxColumnMode = 'auto',
): {
  percentages: Record<CxpInboxColumnId, number>
  totalWidthPx: number
  minTableWidthPx: number
} {
  let totalWidthPx = 0
  for (const col of visibleColumns) {
    totalWidthPx += widths[col.id] ?? col.defaultWidth
  }
  const safeTotal = totalWidthPx > 0 ? totalWidthPx : 1
  const percentages = {} as Record<CxpInboxColumnId, number>
  for (const col of visibleColumns) {
    const w = widths[col.id] ?? col.defaultWidth
    percentages[col.id] = (w / safeTotal) * 100
  }

  const isWideSet =
    columnMode === 'all' ||
    (columnMode === 'custom' && visibleColumns.length >= 14)

  const minTableWidthPx = isWideSet
    ? Math.max(1200, totalWidthPx)
    : Math.min(920, totalWidthPx)

  return { percentages, totalWidthPx, minTableWidthPx }
}

export function isOverdueRecognizedEntry(
  overlay: InvoiceFinancialStatusOverlay | undefined,
  todayChileDate: string,
): boolean {
  if (!overlay) return false
  const { financialBalance, dueDateInfo } = overlay
  const {
    accreditationStatus,
    isBalanceAccredited,
    isFullyPaid,
    currentBalanceClp,
    historicalPendingExcelEvidence,
  } = financialBalance

  if (
    accreditationStatus === 'HISTORICAL_EXCEL_PAID' ||
    accreditationStatus === 'ACCREDITED_PAID' ||
    (isBalanceAccredited && isFullyPaid)
  ) {
    return false
  }

  const isRecognizedDebt =
    (isBalanceAccredited && !isFullyPaid && (currentBalanceClp ?? 0) > 0) ||
    accreditationStatus === 'HISTORICAL_EXCEL_PENDING'
  if (!isRecognizedDebt) return false

  const pendingClp = Math.round(
    currentBalanceClp ?? historicalPendingExcelEvidence?.pendingBalanceClp ?? 0,
  )
  if (pendingClp <= 0 || isFullyPaid) return false

  const confirmedDueDate =
    dueDateInfo.source === 'SAVED' || dueDateInfo.source === 'MANUAL'
      ? dueDateInfo.dueDate
      : null
  if (!confirmedDueDate || !/^\d{4}-\d{2}-\d{2}$/.test(confirmedDueDate)) {
    return false
  }
  return confirmedDueDate < todayChileDate
}

function normalizeSupplierSearchText(value: string): string {
  return value
    .toLocaleLowerCase('es-CL')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanRutDigits(value: string): string {
  return value.toLocaleLowerCase('es-CL').replace(/[^0-9k]/g, '')
}

function compareSuppliersByFrequency(
  a: BsaleSupplierFilterOption,
  b: BsaleSupplierFilterOption,
): number {
  if (b.invoiceCount !== a.invoiceCount) return b.invoiceCount - a.invoiceCount
  return a.supplierName.localeCompare(b.supplierName, 'es-CL', {
    sensitivity: 'base',
  })
}

export function filterAndRankSupplierOptions(
  options: ReadonlyArray<BsaleSupplierFilterOption>,
  rawQuery: string,
): BsaleSupplierFilterOption[] {
  const normalizedQuery = normalizeSupplierSearchText(rawQuery)
  if (!normalizedQuery) {
    return [...options].sort(compareSuppliersByFrequency)
  }

  const tokens = normalizedQuery.split(' ').filter(Boolean)
  const ranked: Array<{ option: BsaleSupplierFilterOption; rank: number }> = []

  for (const option of options) {
    const normalizedName = normalizeSupplierSearchText(option.supplierName)
    const nameWords = normalizedName.split(/[\s\-.,/()]+/).filter(Boolean)
    const rutNorm = cleanRutDigits(option.rutNormalized)
    const rutFmt = cleanRutDigits(option.rutFormatted)

    let allMatched = true
    let allWordPrefix = true
    let anyRutPrefix = false

    for (const token of tokens) {
      const tokenRut = cleanRutDigits(token)
      const hasDigits = /\d/.test(token)
      const nameHit = normalizedName.includes(token)
      const wordPrefixHit = nameWords.some(word => word.startsWith(token))
      const rutHit =
        hasDigits &&
        tokenRut.length > 0 &&
        (rutNorm.includes(tokenRut) || rutFmt.includes(tokenRut))
      const rutPrefixHit =
        hasDigits &&
        tokenRut.length > 0 &&
        (rutNorm.startsWith(tokenRut) || rutFmt.startsWith(tokenRut))

      if (!nameHit && !rutHit) {
        allMatched = false
        break
      }
      if (!wordPrefixHit) allWordPrefix = false
      if (rutPrefixHit) anyRutPrefix = true
    }

    if (!allMatched) continue

    let rank = 3
    if (normalizedName.startsWith(normalizedQuery)) {
      rank = 0
    } else if (allWordPrefix) {
      rank = 1
    } else if (anyRutPrefix) {
      rank = 2
    }

    ranked.push({ option, rank })
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    return compareSuppliersByFrequency(a.option, b.option)
  })

  return ranked.map(item => item.option)
}

export function splitHighlightSegments(
  text: string,
  rawQuery: string,
): Array<{ text: string; match: boolean }> {
  const tokens = normalizeSupplierSearchText(rawQuery)
    .split(' ')
    .filter(Boolean)
  if (!text || tokens.length === 0) {
    return [{ text, match: false }]
  }

  // Build accent/case-folded string while tracking original character indices.
  let folded = ''
  const origIndices: number[] = []
  let i = 0
  for (const ch of text) {
    const chFolded = ch
      .toLocaleLowerCase('es-CL')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
    for (let j = 0; j < chFolded.length; j++) {
      folded += chFolded[j]
      origIndices.push(i)
    }
    i += ch.length
  }

  const ranges: Array<[number, number]> = []
  for (const token of tokens) {
    let from = 0
    while (from < folded.length) {
      const idx = folded.indexOf(token, from)
      if (idx === -1) break
      const start = origIndices[idx]
      const lastCharStart = origIndices[idx + token.length - 1]
      // Advance past any trailing combining mark on the last matched character.
      let end = lastCharStart + 1
      while (end < text.length) {
        const nextIsMark = /[\u0300-\u036f]/.test(text[end])
        const nextIsLowSurrogate =
          text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff
        if (nextIsMark || nextIsLowSurrogate) end++
        else break
      }
      ranges.push([start, end])
      from = idx + token.length
    }
  }

  if (ranges.length === 0) {
    return [{ text, match: false }]
  }

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: Array<[number, number]> = []
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1]
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end)
    } else {
      merged.push([start, end])
    }
  }

  const segments: Array<{ text: string; match: boolean }> = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), match: false })
    }
    segments.push({ text: text.slice(start, end), match: true })
    cursor = end
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false })
  }
  return segments
}
