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

export interface StockoutBand {
  startDate: string
  endDate: string
  durationDays: number
  affectedSkusCount: number
  isOpen: boolean
}

export interface PurchasesSalesSeriesResult {
  supplierId: string
  cutoffDate: string
  from: string
  to: string
  purchasesSourceAvailable: boolean
  purchasesSourceNote: string | null
  salesSourceAvailable: boolean
  salesSourceNote: string | null
  stockoutSourceNote: string
  months: MonthlyPurchasesSalesPoint[]
  stockoutBands: StockoutBand[]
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
      }
    })
    .filter((item) => item.sku && validIsoDate(item.startDate) && validIsoDate(item.endDate) && item.startDate <= item.endDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate))

  if (clamped.length === 0) return []

  const groups: Array<{
    startDate: string
    endDate: string
    skus: Set<string>
    isOpen: boolean
  }> = []

  for (const item of clamped) {
    const last = groups[groups.length - 1]
    if (!last || item.startDate > addDaysIso(last.endDate, 1)) {
      groups.push({
        startDate: item.startDate,
        endDate: item.endDate,
        skus: new Set([item.sku]),
        isOpen: item.isOpen,
      })
    } else {
      if (item.endDate > last.endDate) last.endDate = item.endDate
      last.skus.add(item.sku)
      last.isOpen = last.isOpen || item.isOpen
    }
  }

  return groups.map((group) => ({
    startDate: group.startDate,
    endDate: group.endDate,
    durationDays: diffDaysInclusive(group.startDate, group.endDate),
    affectedSkusCount: group.skus.size,
    isOpen: group.isOpen,
  }))
}
