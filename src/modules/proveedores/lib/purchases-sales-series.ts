export interface MonthWindow {
  monthKey: string
  label: string
  fullLabel: string
  from: string
  to: string
  isPartial: boolean
}

export interface MonthlyPurchasesSalesPoint extends MonthWindow {
  purchasesNet: number | null
  purchasesDocCount: number
  purchasesNote: string | null
  salesNet: number | null
  salesMovementCount: number
  salesNote: string | null
  profitNet: number | null
  profitNote: string | null
}

export type StockBreakType = 'PHYSICAL' | 'COMMERCIAL' | 'BOTH'

export interface StockoutBand {
  startDate: string
  endDate: string
  durationDays: number
  affectedSkusCount: number
  isOpen: boolean
  affectedSkusByQuarter?: number[]
  breakTypes?: StockBreakType[]
}

export interface PurchasesSalesSeriesResult {
  supplierId: string
  cutoffDate: string
  from: string
  to: string
  requestedFrom?: string
  requestedTo?: string
  purchasesSourceAvailable: boolean
  purchasesSourceNote: string | null
  salesSourceAvailable: boolean
  salesSourceNote: string | null
  stockoutSourceNote: string
  months: MonthlyPurchasesSalesPoint[]
  stockoutBands: StockoutBand[]
  stockoutIntervals?: RawStockoutIntervalInput[]
  totals: {
    purchasesNet: number | null
    purchasesObservedMonths: number
    salesNet: number | null
    salesObservedMonths: number
    profitNet: number | null
    profitObservedMonths: number
    stockoutEventsCount: number
    stockoutTotalDays: number
  }
}

export interface ProviderDateRange {
  from: string
  to: string
}

export type RangePresetId = '12M' | '6M' | '3M'

export type QuarterWindowId = 'T1' | 'T2' | 'T3' | 'T4'

export interface ProviderQuarterWindow {
  id: QuarterWindowId
  from: string
  to: string
  monthFrom: string
  monthTo: string
  months: MonthWindow[]
}

export const MAX_PROVIDER_RANGE_DIFF_DAYS = 731
export const INVENTORY_DAILY_MAX_DIFF_DAYS = 364

const SHORT_MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'] as const
const FULL_MONTHS = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
] as const

export function validIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/**
 * Construye los últimos 12 meses calendario cerrando en `cutoffDate`.
 * Identifica si el último mes es parcial (cutoffDate < último día calendario del mes).
 */
export function buildLast12MonthWindows(cutoffDate: string): {
  from: string
  to: string
  months: MonthWindow[]
} {
  if (!validIsoDate(cutoffDate)) {
    throw new Error('Fecha de corte inválida.')
  }
  const [endYear, endMonth, endDay] = cutoffDate.split('-').map(Number)
  const endMonthIndex = endYear * 12 + (endMonth - 1)
  const startMonthIndex = endMonthIndex - 11

  const months: MonthWindow[] = []
  for (let i = 0; i < 12; i += 1) {
    const idx = startMonthIndex + i
    const year = Math.floor(idx / 12)
    const month = (idx % 12) + 1
    const monthKey = `${year}-${String(month).padStart(2, '0')}`
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const isLast = i === 11
    const isPartial = isLast && endDay < lastDay
    const from = `${monthKey}-01`
    const to = isLast ? cutoffDate : `${monthKey}-${String(lastDay).padStart(2, '0')}`

    months.push({
      monthKey,
      label: SHORT_MONTHS[month - 1],
      fullLabel: `${FULL_MONTHS[month - 1]} ${year}`,
      from,
      to,
      isPartial,
    })
  }

  return {
    from: months[0].from,
    to: cutoffDate,
    months,
  }
}

/**
 * Construye los meses calendario inclusivos entre `from` y `to`.
 * Marca como parciales el primer y último mes si el rango no cubre el mes completo.
 */
export function buildMonthWindows(from: string, to: string): {
  from: string
  to: string
  months: MonthWindow[]
} {
  if (!validIsoDate(from) || !validIsoDate(to)) {
    throw new Error('Rango de fechas inválido.')
  }
  if (from > to) {
    throw new Error('La fecha desde no puede ser posterior a la fecha hasta.')
  }
  const [startYear, startMonth] = from.split('-').map(Number)
  const [endYear, endMonth] = to.split('-').map(Number)
  const startIndex = startYear * 12 + (startMonth - 1)
  const endIndex = endYear * 12 + (endMonth - 1)
  const months: MonthWindow[] = []

  for (let idx = startIndex; idx <= endIndex; idx += 1) {
    const year = Math.floor(idx / 12)
    const month = (idx % 12) + 1
    const monthKey = `${year}-${String(month).padStart(2, '0')}`
    const firstDay = `${monthKey}-01`
    const lastDayNumber = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const lastDay = `${monthKey}-${String(lastDayNumber).padStart(2, '0')}`
    const isFirst = idx === startIndex
    const isLast = idx === endIndex
    const windowFrom = isFirst ? from : firstDay
    const windowTo = isLast ? to : lastDay
    months.push({
      monthKey,
      label: SHORT_MONTHS[month - 1],
      fullLabel: `${FULL_MONTHS[month - 1]} ${year}`,
      from: windowFrom,
      to: windowTo,
      isPartial: windowFrom > firstDay || windowTo < lastDay,
    })
  }

  return { from, to, months }
}

/**
 * Entrega hasta 4 bloques consecutivos de ~3 meses:
 * - rango <= 12 meses: bloques desde el inicio del rango, ocultando/deshabilitando vacíos;
 * - rango > 12 meses: últimos 4 trimestres de 3 meses terminando en `to`.
 */
export function buildQuarterWindows(from: string, to: string): ProviderQuarterWindow[] {
  const { months } = buildMonthWindows(from, to)
  const groups: MonthWindow[][] = []
  if (months.length <= 12) {
    for (let i = 0; i < months.length; i += 3) {
      groups.push(months.slice(i, i + 3))
    }
  } else {
    const start = months.length - 12
    for (let i = start; i < months.length; i += 3) {
      const slice = months.slice(i, i + 3)
      if (slice.length === 3) groups.push(slice)
    }
  }
  return groups.slice(0, 4).map((slice, index) => ({
    id: `T${index + 1}` as QuarterWindowId,
    from: slice[0].from,
    to: slice[slice.length - 1].to,
    monthFrom: slice[0].monthKey,
    monthTo: slice[slice.length - 1].monthKey,
    months: slice,
  }))
}

export function diffDaysBetween(from: string, to: string): number {
  if (!validIsoDate(from) || !validIsoDate(to)) return NaN
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  return Math.round(
    (Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000,
  )
}

export function validateProviderRange(
  from: string,
  to: string,
): { ok: true } | { ok: false; error: string } {
  if (!validIsoDate(from) || !validIsoDate(to)) {
    return { ok: false, error: 'Ingrese fechas Desde y Hasta válidas.' }
  }
  if (from > to) {
    return { ok: false, error: 'La fecha Desde no puede ser posterior a Hasta.' }
  }
  const diff = diffDaysBetween(from, to)
  if (!Number.isFinite(diff) || diff > MAX_PROVIDER_RANGE_DIFF_DAYS) {
    return {
      ok: false,
      error: 'El rango máximo permitido es de 24 meses (731 días).',
    }
  }
  return { ok: true }
}

export function unionProviderRanges(
  a: ProviderDateRange,
  b: ProviderDateRange,
): ProviderDateRange {
  return {
    from: a.from < b.from ? a.from : b.from,
    to: a.to > b.to ? a.to : b.to,
  }
}

/**
 * Ventana base que combina el default 12M con el rango pedido.
 * Si la unión supera el máximo permitido, usa el rango pedido como ventana.
 */
export function resolveProviderBaseWindow(
  requested: ProviderDateRange,
  defaultRange: ProviderDateRange,
): ProviderDateRange {
  const merged = unionProviderRanges(defaultRange, requested)
  const diff = diffDaysBetween(merged.from, merged.to)
  if (Number.isFinite(diff) && diff <= MAX_PROVIDER_RANGE_DIFF_DAYS) {
    return merged
  }
  return requested
}

export function getDefaultProviderRange(today: string): ProviderDateRange {
  const [year, month] = today.split('-').map(Number)
  const endIndex = year * 12 + (month - 1)
  const startIndex = endIndex - 11
  const startYear = Math.floor(startIndex / 12)
  const startMonth = (startIndex % 12) + 1
  return {
    from: `${startYear}-${String(startMonth).padStart(2, '0')}-01`,
    to: today,
  }
}

export function getRangePreset(preset: RangePresetId, today: string): ProviderDateRange {
  const monthsBack = preset === '12M' ? 11 : preset === '6M' ? 5 : 2
  const [year, month] = today.split('-').map(Number)
  const startIndex = year * 12 + (month - 1) - monthsBack
  const startYear = Math.floor(startIndex / 12)
  const startMonth = (startIndex % 12) + 1
  return {
    from: `${startYear}-${String(startMonth).padStart(2, '0')}-01`,
    to: today,
  }
}

export function getInventoryDailyRange(
  from: string,
  to: string,
): { from: string; to: string; truncated: boolean } {
  const diff = diffDaysBetween(from, to)
  if (!Number.isFinite(diff) || diff <= INVENTORY_DAILY_MAX_DIFF_DAYS) {
    return { from, to, truncated: false }
  }
  const [y, m, d] = to.split('-').map(Number)
  const clamped = new Date(Date.UTC(y, m - 1, d - INVENTORY_DAILY_MAX_DIFF_DAYS))
    .toISOString()
    .slice(0, 10)
  return {
    from: clamped < from ? from : clamped,
    to,
    truncated: true,
  }
}

/**
 * Devuelve la fecha de cierre del mes calendario inmediatamente anterior (útil para precarga selectiva).
 */
export function getPreviousMonthEndDate(cutoffDate: string): string | null {
  if (!validIsoDate(cutoffDate)) return null
  const [year, month] = cutoffDate.split('-').map(Number)
  const prevEnd = new Date(Date.UTC(year, month - 1, 0))
  const py = prevEnd.getUTCFullYear()
  const pm = String(prevEnd.getUTCMonth() + 1).padStart(2, '0')
  const pd = String(prevEnd.getUTCDate()).padStart(2, '0')
  return `${py}-${pm}-${pd}`
}

export interface RawStockoutIntervalInput {
  sku: string
  startDate: string
  endDate: string
  isOpen: boolean
  breakType?: StockBreakType
}

function parseUtcDayMs(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

function addDaysIso(isoDate: string, days: number): string {
  const dt = new Date(parseUtcDayMs(isoDate) + days * 86_400_000)
  return dt.toISOString().slice(0, 10)
}

export function diffDaysInclusive(startDate: string, endDate: string): number {
  return Math.max(1, Math.round((parseUtcDayMs(endDate) - parseUtcDayMs(startDate)) / 86_400_000) + 1)
}

/**
 * Fusiona intervalos de quiebre superpuestos o contiguos entre los SKU del proveedor,
 * acotados a la ventana [windowFrom, windowTo], calculando duración y SKU únicos afectados.
 */
export function mergeStockoutIntervals(
  intervals: RawStockoutIntervalInput[],
  windowFrom: string,
  windowTo: string,
  includeQuarterCounts = false,
  quarterWindows: Array<{ from: string; to: string }> = [],
): StockoutBand[] {
  const clamped = intervals
    .map((item) => {
      const startDate = item.startDate < windowFrom ? windowFrom : item.startDate
      const endDate = item.endDate > windowTo ? windowTo : item.endDate
      return {
        sku: item.sku.trim(),
        startDate,
        endDate,
        isOpen: item.isOpen,
        breakType: item.breakType,
      }
    })
    .filter((item) => item.sku && validIsoDate(item.startDate) && validIsoDate(item.endDate) && item.startDate <= item.endDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate))

  if (clamped.length === 0) return []

  const groups: Array<{
    startDate: string
    endDate: string
    skus: Set<string>
    quarters: Array<Set<string>>
    isOpen: boolean
    breakTypes: Set<StockBreakType>
  }> = []

  for (const item of clamped) {
    const last = groups[groups.length - 1]
    if (!last || item.startDate > addDaysIso(last.endDate, 1)) {
      groups.push({
        startDate: item.startDate,
        endDate: item.endDate,
        skus: new Set([item.sku]),
        quarters: Array.from({ length: quarterWindows.length }, () => new Set<string>()),
        isOpen: item.isOpen,
        breakTypes: new Set(item.breakType ? [item.breakType] : []),
      })
    } else {
      if (item.endDate > last.endDate) last.endDate = item.endDate
      last.skus.add(item.sku)
      last.isOpen = last.isOpen || item.isOpen
      if (item.breakType) last.breakTypes.add(item.breakType)
    }
    if (includeQuarterCounts && quarterWindows.length > 0) {
      const group = groups[groups.length - 1]
      quarterWindows.forEach((quarter, index) => {
        if (item.startDate <= quarter.to && item.endDate >= quarter.from) {
          group.quarters[index].add(item.sku)
        }
      })
    }
  }

  return groups.map((group) => ({
    startDate: group.startDate,
    endDate: group.endDate,
    durationDays: diffDaysInclusive(group.startDate, group.endDate),
    affectedSkusCount: group.skus.size,
    isOpen: group.isOpen,
    ...(group.breakTypes.size > 0 ? { breakTypes: [...group.breakTypes] } : {}),
    ...(includeQuarterCounts && quarterWindows.length > 0
      ? { affectedSkusByQuarter: group.quarters.map((quarter) => quarter.size) }
      : {}),
  }))
}

function sumNullableSeries(values: Array<number | null>): { total: number | null; count: number } {
  const valid = values.filter((value): value is number => value !== null)
  if (valid.length === 0) return { total: null, count: 0 }
  return {
    total: Math.round(valid.reduce((acc, value) => acc + value, 0) * 100) / 100,
    count: valid.length,
  }
}

/**
 * Deriva una serie mensual y sus bandas de quiebre para un subrango dentro de
 * una ventana base ya cargada, sin consultas adicionales a BD.
 */
export function slicePurchasesSalesSeries(
  base: PurchasesSalesSeriesResult,
  from: string,
  to: string,
): PurchasesSalesSeriesResult {
  if (from === base.from && to === base.to) return base
  const requestedMonths = buildMonthWindows(from, to).months
  const baseByMonth = new Map(base.months.map((month) => [month.monthKey, month]))
  const months: MonthlyPurchasesSalesPoint[] = requestedMonths.map((window) => {
    const month = baseByMonth.get(window.monthKey)
    if (!month) {
      return {
        ...window,
        purchasesNet: null,
        purchasesDocCount: 0,
        purchasesNote: 'Sin datos en la ventana base cargada',
        salesNet: null,
        salesMovementCount: 0,
        salesNote: 'Sin datos en la ventana base cargada',
        profitNet: null,
        profitNote: 'Sin datos en la ventana base cargada',
      }
    }
    return {
      ...month,
      label: window.label,
      fullLabel: window.fullLabel,
      from: window.from,
      to: window.to,
      isPartial: window.isPartial,
    }
  })
  const stockoutBands = base.stockoutIntervals
    ? mergeStockoutIntervals(
        base.stockoutIntervals,
        from,
        to,
        true,
        buildQuarterWindows(from, to),
      )
    : base.stockoutBands
        .filter((band) => band.endDate >= from && band.startDate <= to)
        .map((band) => {
          const startDate = band.startDate < from ? from : band.startDate
          const endDate = band.endDate > to ? to : band.endDate
          return {
            ...band,
            startDate,
            endDate,
            durationDays: diffDaysInclusive(startDate, endDate),
          }
        })
  const purchases = sumNullableSeries(months.map((m) => m.purchasesNet))
  const sales = sumNullableSeries(months.map((m) => m.salesNet))
  const profit = sumNullableSeries(months.map((m) => m.profitNet))
  const stockoutTotalDays = stockoutBands.reduce((acc, band) => acc + band.durationDays, 0)
  return {
    ...base,
    cutoffDate: to,
    from,
    to,
    months,
    stockoutBands,
    totals: {
      purchasesNet: purchases.total,
      purchasesObservedMonths: purchases.count,
      salesNet: sales.total,
      salesObservedMonths: sales.count,
      profitNet: profit.total,
      profitObservedMonths: profit.count,
      stockoutEventsCount: stockoutBands.length,
      stockoutTotalDays,
    },
  }
}
