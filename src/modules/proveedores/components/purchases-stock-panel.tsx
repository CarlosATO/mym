'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getSupplierProductRanking } from '@/app/actions/proveedores/product-ranking'
import { getPurchasesSalesSeries } from '@/app/actions/proveedores/purchases-sales-series'
import { getInventoryHistory } from '@/app/actions/proveedores/inventory-history'
import { todayInSantiago } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import {
  buildProviderCacheKey,
  buildProviderPeriodRangeKey,
  selectAdaptiveTopProducts,
  type GrowthPrefetchController,
} from '@/modules/proveedores/lib/growth-prefetch'
import type { ProductRankingResult } from '@/modules/proveedores/lib/product-ranking'
import {
  sliceInventoryHistory,
  type InventoryHistoryResult,
} from '@/modules/proveedores/lib/inventory-history'
import {
  buildMonthWindows,
  buildQuarterWindows,
  diffDaysBetween,
  getDefaultProviderRange,
  getInventoryDailyRange,
  MAX_PROVIDER_RANGE_DIFF_DAYS,
  resolveProviderBaseWindow,
  slicePurchasesSalesSeries,
  type MonthWindow,
  type MonthlyPurchasesSalesPoint,
  type ProviderQuarterWindow,
  type PurchasesSalesSeriesResult,
  type QuarterWindowId,
  type StockoutBand,
} from '@/modules/proveedores/lib/purchases-sales-series'
import { ProductRankingCard } from './product-ranking-card'
import { StockoutPeriodTable } from './stockout-period-table'
import { InventoryHistoryChart } from './inventory-history-chart'

interface PurchasesStockPanelProps {
  supplierId: string
  supplierName: string | null
  supplierRut: string | null
  dateFrom: string
  dateTo: string
  canViewSales: boolean
  isVisible?: boolean
  cacheScope?: string
  prefetcher: GrowthPrefetchController
  refreshNonce?: number
}

interface LoadedSeriesBase {
  supplierId: string
  sku: string | null
  refreshNonce: number
  loadedFrom: string
  loadedTo: string
  data: PurchasesSalesSeriesResult | null
  error: string | null
}

interface LoadedInventoryBase {
  supplierId: string
  sku: string
  refreshNonce: number
  loadedFrom: string
  loadedTo: string
  data: InventoryHistoryResult | null
  error: string | null
}

function unionRange(
  a: { from: string; to: string },
  b: { from: string; to: string },
): { from: string; to: string } {
  return {
    from: a.from < b.from ? a.from : b.from,
    to: a.to > b.to ? a.to : b.to,
  }
}



const money = new Intl.NumberFormat('es-CL', {
  style: 'currency',
  currency: 'CLP',
  maximumFractionDigits: 0,
})

const CHART_WIDTH = 880
const CHART_HEIGHT = 192
const PAD_LEFT = 46
const PAD_RIGHT = 22
const PAD_TOP = 18
const PAD_BOTTOM = 24
const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM

function formatAxisCompact(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1_000_000) {
    const millions = value / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)} M`
  }
  if (abs >= 1_000) {
    return `${Math.round(value / 1_000)} K`
  }
  return `${Math.round(value)}`
}

function formatMillionsLabel(value: number): string {
  if (value === 0) return '0M'
  const millions = value / 1_000_000
  const rounded = Math.abs(millions) >= 10 ? Math.round(millions * 10) / 10 : Math.round(millions * 10) / 10
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}M`
}

function formatShortDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-')
  if (!y || !m || !d) return isoDate
  return `${d}-${m}-${y}`
}

function buildNiceScale(minVal: number, maxVal: number): {
  minY: number
  maxY: number
  ticks: number[]
} {
  const safeMin = Math.min(0, minVal)
  const safeMax = Math.max(0, maxVal)
  const span = safeMax - safeMin

  if (span <= 0) {
    return { minY: 0, maxY: 1_000_000, ticks: [0, 250_000, 500_000, 750_000, 1_000_000] }
  }

  const rawStep = span / 4
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const residual = rawStep / magnitude
  const niceFactor =
    residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10
  const step = niceFactor * magnitude

  const minY = Math.floor(safeMin / step) * step
  const maxY = Math.ceil(safeMax / step) * step
  const ticks: number[] = []
  for (let v = minY; v <= maxY + step * 0.001; v += step) {
    ticks.push(Math.round(v))
  }
  return { minY, maxY, ticks }
}

function buildSegments(
  months: MonthlyPurchasesSalesPoint[],
  accessor: (m: MonthlyPurchasesSalesPoint) => number | null
): Array<Array<{ index: number; value: number }>> {
  const segments: Array<Array<{ index: number; value: number }>> = []
  let current: Array<{ index: number; value: number }> = []

  months.forEach((m, index) => {
    const val = accessor(m)
    if (val === null) {
      if (current.length > 0) {
        segments.push(current)
        current = []
      }
    } else {
      current.push({ index, value: val })
    }
  })
  if (current.length > 0) {
    segments.push(current)
  }
  return segments
}

function dateToContinuousIndex(isoDate: string, months: MonthlyPurchasesSalesPoint[]): number {
  if (months.length === 0) return 0
  const monthKey = isoDate.slice(0, 7)
  const day = Number(isoDate.slice(8, 10)) || 1
  const idx = months.findIndex((m) => m.monthKey === monthKey)
  if (idx === -1) {
    return isoDate < months[0].from ? 0 : months.length - 1
  }
  const [y, m] = monthKey.split('-').map(Number)
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate() || 30
  const offset = ((day - 0.5) / daysInMonth - 0.5) * 0.85
  return Math.max(0, Math.min(months.length - 1, idx + offset))
}

type WindowSelection = 'RANGE' | QuarterWindowId

const QUARTER_IDS: QuarterWindowId[] = ['T1', 'T2', 'T3', 'T4']

function sumNullable(values: Array<number | null>): { total: number | null; count: number } {
  const valid = values.filter((v): v is number => v !== null)
  if (valid.length === 0) return { total: null, count: 0 }
  return {
    total: Math.round(valid.reduce((acc, v) => acc + v, 0) * 100) / 100,
    count: valid.length,
  }
}

function formatPctDelta(current: number | null, previous: number | null): string | null {
  if (current === null || previous === null || previous === 0) return null
  const pct = ((current - previous) / Math.abs(previous)) * 100
  const sign = pct > 0 ? '+' : ''
  return `${sign}${pct.toFixed(1)}%`
}

export function PurchasesStockPanel({
  supplierId,
  supplierName,
  supplierRut,
  dateFrom,
  dateTo,
  canViewSales,
  isVisible = true,
  cacheScope = 'default',
  prefetcher,
  refreshNonce = 0,
}: PurchasesStockPanelProps) {
  const today = useMemo(() => todayInSantiago(), [])
  const defaultRange = useMemo(() => getDefaultProviderRange(today), [today])
  const [seriesBase, setSeriesBase] = useState<LoadedSeriesBase | null>(null)
  const [inventoryBase, setInventoryBase] = useState<LoadedInventoryBase | null>(null)
  const seriesAttemptRef = useRef('')
  const inventoryAttemptRef = useRef('')
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [hoveredBandIndex, setHoveredBandIndex] = useState<number | null>(null)
  const [pinnedBandIndex, setPinnedBandIndex] = useState<number | null>(null)
  const [selectedWindow, setSelectedWindow] = useState<WindowSelection>('RANGE')
  const [showProfit, setShowProfit] = useState(false)
  const [selectedSku, setSelectedSku] = useState<string | null>(null)
  const [rankingState, setRankingState] = useState<{
    key: string
    data: ProductRankingResult | null
    error: string | null
  } | null>(null)
  const hoverSkuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const rangePeriodKey = buildProviderPeriodRangeKey(dateFrom, dateTo)
  const canBuildKeys = Boolean(canViewSales && supplierId && dateFrom && dateTo)
  const baseWindow = useMemo(
    () => canBuildKeys
      ? resolveProviderBaseWindow({ from: dateFrom, to: dateTo }, defaultRange)
      : { from: dateFrom, to: dateTo },
    [canBuildKeys, defaultRange, dateFrom, dateTo],
  )
  const baseWindowKey = buildProviderPeriodRangeKey(baseWindow.from, baseWindow.to)
  const quarterWindows = useMemo<ProviderQuarterWindow[]>(
    () => canBuildKeys ? buildQuarterWindows(dateFrom, dateTo) : [],
    [canBuildKeys, dateFrom, dateTo],
  )
  const allMonthWindows = useMemo<MonthWindow[]>(
    () => canBuildKeys ? buildMonthWindows(dateFrom, dateTo).months : [],
    [canBuildKeys, dateFrom, dateTo],
  )

  const seriesBaseMatchesContext = Boolean(
    seriesBase &&
      seriesBase.supplierId === supplierId &&
      seriesBase.sku === selectedSku &&
      seriesBase.refreshNonce === refreshNonce,
  )
  const seriesCovered = Boolean(
    seriesBaseMatchesContext &&
      seriesBase?.data &&
      dateFrom >= seriesBase.loadedFrom &&
      dateTo <= seriesBase.loadedTo,
  )
  const activeData = useMemo(() => {
    if (!seriesBaseMatchesContext || !seriesBase?.data) return null
    return seriesCovered
      ? slicePurchasesSalesSeries(seriesBase.data, dateFrom, dateTo)
      : seriesBase.data
  }, [seriesBaseMatchesContext, seriesBase, seriesCovered, dateFrom, dateTo])
  const activeError = seriesBaseMatchesContext ? seriesBase?.error ?? null : null
  const isLoading = Boolean(canBuildKeys) && !activeData && !activeError
  const isRefreshingSeries = Boolean(canBuildKeys) && Boolean(seriesBase?.data) && !seriesCovered

  const inventoryEffectiveRange = useMemo(
    () => getInventoryDailyRange(dateFrom, dateTo),
    [dateFrom, dateTo],
  )
  const inventoryBaseMatchesContext = Boolean(
    inventoryBase &&
      inventoryBase.supplierId === supplierId &&
      inventoryBase.sku === selectedSku &&
      inventoryBase.refreshNonce === refreshNonce,
  )
  const inventoryCovered = Boolean(
    inventoryBaseMatchesContext &&
      inventoryBase?.data &&
      inventoryEffectiveRange.from >= inventoryBase.loadedFrom &&
      inventoryEffectiveRange.to <= inventoryBase.loadedTo,
  )
  const activeInventoryData = useMemo(() => {
    if (!inventoryBaseMatchesContext || !inventoryBase?.data) return null
    return inventoryCovered
      ? sliceInventoryHistory(
          inventoryBase.data,
          inventoryEffectiveRange.from,
          inventoryEffectiveRange.to,
        )
      : inventoryBase.data
  }, [
    inventoryBaseMatchesContext,
    inventoryBase,
    inventoryCovered,
    inventoryEffectiveRange.from,
    inventoryEffectiveRange.to,
  ])
  const activeInventoryError = inventoryBaseMatchesContext ? inventoryBase?.error ?? null : null

  const requestKey = canBuildKeys
    ? buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey: rangePeriodKey,
        view: 'compra-stock',
        subkey: `series:${selectedSku || 'ALL'}`,
      })
    : ''
  const rankingKey = canBuildKeys
    ? buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey: baseWindowKey,
        view: 'compra-stock',
        subkey: 'product-ranking',
      })
    : ''
  const inventoryKey = canBuildKeys && selectedSku
    ? buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey: rangePeriodKey,
        view: 'compra-stock',
        subkey: `inventory-history:${selectedSku}`,
      })
    : ''

  function clearSkuHoverTimer() {
    if (hoverSkuTimerRef.current) {
      clearTimeout(hoverSkuTimerRef.current)
      hoverSkuTimerRef.current = null
    }
  }

  useEffect(() => {
    let active = true
    Promise.resolve().then(() => {
      if (!active) return
      setSelectedSku(null)
      setSelectedWindow('RANGE')
      setHoveredIndex(null)
      setHoveredBandIndex(null)
      setPinnedBandIndex(null)
      clearSkuHoverTimer()
    })
    return () => {
      active = false
    }
  }, [supplierId])

  useEffect(() => {
    let active = true
    Promise.resolve().then(() => {
      if (!active) return
      setSelectedWindow('RANGE')
      setHoveredIndex(null)
      setPinnedBandIndex(null)
      setHoveredBandIndex(null)
    })
    return () => {
      active = false
    }
  }, [dateFrom, dateTo, requestKey])

  // Ventana base por proveedor/SKU: carga 12M+ y luego los subrangos se derivan en memoria.
  useEffect(() => {
    if (!canBuildKeys || !isVisible) return
    if (seriesCovered) return
    const existingRange = seriesBaseMatchesContext && seriesBase?.loadedFrom && seriesBase?.loadedTo
      ? { from: seriesBase.loadedFrom, to: seriesBase.loadedTo }
      : null
    const mergedTarget = existingRange ? unionRange(existingRange, baseWindow) : baseWindow
    const mergedDiff = diffDaysBetween(mergedTarget.from, mergedTarget.to)
    const targetRange = Number.isFinite(mergedDiff) && mergedDiff <= MAX_PROVIDER_RANGE_DIFF_DAYS
      ? mergedTarget
      : baseWindow
    const { from: targetFrom, to: targetTo } = targetRange
    const attemptKey = `${supplierId}|${selectedSku || 'ALL'}|${refreshNonce}|${targetFrom}|${targetTo}`
    if (seriesAttemptRef.current === attemptKey) return
    seriesAttemptRef.current = attemptKey
    let cancelled = false
    const baseCacheKey = buildProviderCacheKey({
      cacheScope,
      supplierId,
      periodKey: buildProviderPeriodRangeKey(targetFrom, targetTo),
      view: 'compra-stock',
      subkey: `series-base:${selectedSku || 'ALL'}`,
    })

    void prefetcher
      .fetchWithReuse(
        baseCacheKey,
        async () => {
          const response = await getPurchasesSalesSeries({
            supplierId,
            from: targetFrom,
            to: targetTo,
            sku: selectedSku ?? undefined,
          })
          if (!response.ok) throw new Error(response.error)
          return response.data
        },
        'direct',
      )
      .then(({ value }) => {
        if (cancelled) return
        setSeriesBase({
          supplierId,
          sku: selectedSku,
          refreshNonce,
          loadedFrom: targetFrom,
          loadedTo: targetTo,
          data: value,
          error: null,
        })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setSeriesBase({
          supplierId,
          sku: selectedSku,
          refreshNonce,
          loadedFrom: targetFrom,
          loadedTo: targetTo,
          data: null,
          error:
            error instanceof Error
              ? error.message
              : 'No se pudo cargar la evolución de compras y ventas.',
        })
      })
    return () => {
      cancelled = true
    }
  }, [
    canBuildKeys,
    isVisible,
    seriesCovered,
    seriesBaseMatchesContext,
    seriesBase?.loadedFrom,
    seriesBase?.loadedTo,
    supplierId,
    selectedSku,
    refreshNonce,
    baseWindow,
    cacheScope,
    prefetcher,
  ])

  // Histórico diario por SKU: ventana base local y filtrado por fecha en memoria.
  useEffect(() => {
    if (!canBuildKeys || !isVisible || !selectedSku) return
    if (inventoryCovered) return
    const targetRange = inventoryBaseMatchesContext
      ? inventoryEffectiveRange
      : getInventoryDailyRange(baseWindow.from, baseWindow.to)
    const attemptKey = `${supplierId}|${selectedSku}|${refreshNonce}|${targetRange.from}|${targetRange.to}`
    if (inventoryAttemptRef.current === attemptKey) return
    inventoryAttemptRef.current = attemptKey
    let cancelled = false
    const baseKey = buildProviderCacheKey({
      cacheScope,
      supplierId,
      periodKey: buildProviderPeriodRangeKey(targetRange.from, targetRange.to),
      view: 'compra-stock',
      subkey: `inventory-base:${selectedSku}`,
    })

    void prefetcher
      .fetchWithReuse(
        baseKey,
        async () => {
          const response = await getInventoryHistory({
            supplierId,
            sku: selectedSku,
            from: targetRange.from,
            to: targetRange.to,
          })
          if (!response.ok) throw new Error(response.error)
          return response.data
        },
        'direct',
      )
      .then(({ value }) => {
        if (cancelled) return
        setInventoryBase({
          supplierId,
          sku: selectedSku,
          refreshNonce,
          loadedFrom: targetRange.from,
          loadedTo: targetRange.to,
          data: value,
          error: null,
        })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setInventoryBase({
          supplierId,
          sku: selectedSku,
          refreshNonce,
          loadedFrom: targetRange.from,
          loadedTo: targetRange.to,
          data: null,
          error:
            error instanceof Error
              ? error.message
              : 'No se pudo cargar el histórico de inventario.',
        })
      })
    return () => {
      cancelled = true
    }
  }, [
    canBuildKeys,
    isVisible,
    selectedSku,
    inventoryCovered,
    inventoryBaseMatchesContext,
    inventoryBase?.loadedFrom,
    inventoryBase?.loadedTo,
    supplierId,
    refreshNonce,
    inventoryEffectiveRange,
    baseWindow,
    cacheScope,
    prefetcher,
  ])

  // Carga consolidada única del ranking para la ventana base del proveedor.
  useEffect(() => {
    if (!rankingKey || !isVisible || !canBuildKeys) return
    let cancelled = false

    void prefetcher
      .fetchWithReuse(
        rankingKey,
        async () => {
          const res = await getSupplierProductRanking({
            supplierId,
            from: baseWindow.from,
            to: baseWindow.to,
          })
          if (!res.ok) throw new Error(res.error)
          return res.data
        },
        'direct'
      )
      .then(({ value }) => {
        if (cancelled) return
        setRankingState({ key: rankingKey, data: value, error: null })
        const topSkus = selectAdaptiveTopProducts(
          value.items,
          prefetcher.getDynamicCommuneLimit()
        )
        if (canBuildKeys) {
          const inventoryBaseWindow = getInventoryDailyRange(baseWindow.from, baseWindow.to)
          topSkus.forEach((item, index) => {
            const topSkuKey = buildProviderCacheKey({
              cacheScope,
              supplierId,
              periodKey: baseWindowKey,
              view: 'compra-stock',
              subkey: `series-base:${item.sku}`,
            })
            const topInvKey = buildProviderCacheKey({
              cacheScope,
              supplierId,
              periodKey: buildProviderPeriodRangeKey(
                inventoryBaseWindow.from,
                inventoryBaseWindow.to,
              ),
              view: 'compra-stock',
              subkey: `inventory-base:${item.sku}`,
            })
            prefetcher.enqueuePrefetch(topSkuKey, 3 + index * 2, async () => {
              const res = await getPurchasesSalesSeries({
                supplierId,
                from: baseWindow.from,
                to: baseWindow.to,
                sku: item.sku,
              })
              if (!res.ok) throw new Error(res.error)
              return res.data
            })
            prefetcher.enqueuePrefetch(topInvKey, 4 + index * 2, async () => {
              const res = await getInventoryHistory({
                supplierId,
                sku: item.sku,
                from: inventoryBaseWindow.from,
                to: inventoryBaseWindow.to,
              })
              if (!res.ok) throw new Error(res.error)
              return res.data
            })
          })
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setRankingState({
            key: rankingKey,
            data: null,
            error:
              error instanceof Error
                ? error.message
                : 'No se pudo cargar el ranking de productos.',
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [
    rankingKey,
    isVisible,
    canBuildKeys,
    supplierId,
    baseWindow.from,
    baseWindow.to,
    baseWindowKey,
    cacheScope,
    prefetcher,
    refreshNonce,
  ])

  function handleHoverSku(sku: string) {
    if (!canBuildKeys || sku === selectedSku) return
    clearSkuHoverTimer()
    hoverSkuTimerRef.current = setTimeout(() => {
      const inventoryBaseWindow = getInventoryDailyRange(baseWindow.from, baseWindow.to)
      const skuKey = buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey: baseWindowKey,
        view: 'compra-stock',
        subkey: `series-base:${sku}`,
      })
      const invKey = buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey: buildProviderPeriodRangeKey(
          inventoryBaseWindow.from,
          inventoryBaseWindow.to,
        ),
        view: 'compra-stock',
        subkey: `inventory-base:${sku}`,
      })
      prefetcher.enqueuePrefetch(skuKey, 2, async () => {
        const res = await getPurchasesSalesSeries({
          supplierId,
          from: baseWindow.from,
          to: baseWindow.to,
          sku,
        })
        if (!res.ok) throw new Error(res.error)
        return res.data
      })
      prefetcher.enqueuePrefetch(invKey, 2, async () => {
        const res = await getInventoryHistory({
          supplierId,
          sku,
          from: inventoryBaseWindow.from,
          to: inventoryBaseWindow.to,
        })
        if (!res.ok) throw new Error(res.error)
        return res.data
      })
    }, 120)
  }

  const statusText = !canViewSales
    ? 'Se requieren permisos comerciales para consultar compras y ventas.'
    : !supplierId
      ? null
      : isLoading
        ? 'Cargando evolución de compras, ventas y quiebres…'
        : activeError

  const allMonths = useMemo(() => activeData?.months ?? [], [activeData])
  const allStockoutBands = useMemo(
    () => activeData?.stockoutBands ?? [],
    [activeData],
  )

  const selectedQuarter = useMemo(
    () => selectedWindow === 'RANGE'
      ? null
      : quarterWindows.find((quarter) => quarter.id === selectedWindow) ?? null,
    [quarterWindows, selectedWindow],
  )
  const selectedQuarterIndex = useMemo(
    () => selectedWindow === 'RANGE'
      ? -1
      : quarterWindows.findIndex((quarter) => quarter.id === selectedWindow),
    [quarterWindows, selectedWindow],
  )

  const months = useMemo(() => {
    if (allMonths.length === 0 || !selectedQuarter) return allMonths
    return allMonths.filter(
      (month) =>
        month.monthKey >= selectedQuarter.monthFrom &&
        month.monthKey <= selectedQuarter.monthTo,
    )
  }, [allMonths, selectedQuarter])

  const visibleFrom =
    months[0]?.from ?? selectedQuarter?.from ?? activeData?.from ?? dateFrom
  const visibleTo =
    months[months.length - 1]?.to ?? selectedQuarter?.to ?? activeData?.to ?? dateTo

  const stockoutBands = useMemo(() => {
    if (!visibleFrom || !visibleTo || selectedWindow === 'RANGE') return allStockoutBands
    return allStockoutBands
      .filter((b) => b.endDate >= visibleFrom && b.startDate <= visibleTo)
      .map((b) => {
        const startDate = b.startDate < visibleFrom ? visibleFrom : b.startDate
        const endDate = b.endDate > visibleTo ? visibleTo : b.endDate
        const [sy, sm, sd] = startDate.split('-').map(Number)
        const [ey, em, ed] = endDate.split('-').map(Number)
        const durationDays = Math.max(
          1,
          Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000) + 1,
        )
        return {
          ...b,
          startDate,
          endDate,
          durationDays,
          affectedSkusCount:
            selectedQuarterIndex >= 0
              ? b.affectedSkusByQuarter?.[selectedQuarterIndex] ?? b.affectedSkusCount
              : b.affectedSkusCount,
        }
      })
  }, [allStockoutBands, visibleFrom, visibleTo, selectedWindow, selectedQuarterIndex])

  const stockoutSummary = useMemo(() => {
    let physical = 0
    let commercial = 0
    let both = 0
    for (const b of stockoutBands) {
      const types = b.breakTypes ?? []
      if (types.includes('BOTH') || (types.includes('PHYSICAL') && types.includes('COMMERCIAL'))) both += 1
      else if (types.includes('PHYSICAL')) physical += 1
      else if (types.includes('COMMERCIAL')) commercial += 1
    }
    return { physical, commercial, both, totalDays: stockoutBands.reduce((acc, b) => acc + b.durationDays, 0) }
  }, [stockoutBands])

  const visibleTotals = useMemo(() => {
    if (selectedWindow === 'RANGE' && activeData) return activeData.totals
    const p = sumNullable(months.map((m) => m.purchasesNet))
    const s = sumNullable(months.map((m) => m.salesNet))
    const u = sumNullable(months.map((m) => m.profitNet))
    return {
      purchasesNet: p.total,
      purchasesObservedMonths: p.count,
      salesNet: s.total,
      salesObservedMonths: s.count,
      profitNet: u.total,
      profitObservedMonths: u.count,
      stockoutEventsCount: stockoutBands.length,
      stockoutTotalDays: stockoutBands.reduce((acc, b) => acc + b.durationDays, 0),
    }
  }, [selectedWindow, activeData, months, stockoutBands])

  const quarterComparison = useMemo(() => {
    if (selectedWindow === 'RANGE') return null
    if (selectedQuarterIndex <= 0) return null
    const prevQuarter = quarterWindows[selectedQuarterIndex - 1]
    if (!prevQuarter) return null
    const prevMonths = allMonths.filter(
      (month) =>
        month.monthKey >= prevQuarter.monthFrom &&
        month.monthKey <= prevQuarter.monthTo,
    )
    const prevSales = sumNullable(prevMonths.map((m) => m.salesNet)).total
    const prevPurchases = sumNullable(prevMonths.map((m) => m.purchasesNet)).total
    const prevProfit = sumNullable(prevMonths.map((m) => m.profitNet)).total
    return {
      prevLabel: prevQuarter.id,
      salesDelta: formatPctDelta(visibleTotals.salesNet, prevSales),
      purchasesDelta: formatPctDelta(visibleTotals.purchasesNet, prevPurchases),
      profitDelta: formatPctDelta(visibleTotals.profitNet, prevProfit),
    }
  }, [selectedWindow, selectedQuarterIndex, quarterWindows, allMonths, visibleTotals])

  const partialMonths = months.filter((m) => m.isPartial)
  const partialMonth = partialMonths[partialMonths.length - 1] ?? null
  const windowSuffix = selectedWindow === 'RANGE' ? '' : ` ${selectedWindow}`
  const inventoryDailyRange = useMemo(
    () => getInventoryDailyRange(dateFrom, dateTo),
    [dateFrom, dateTo],
  )
  const inventoryRangeNote = inventoryDailyRange.truncated
    ? `Stock diario limitado a los últimos 365 días del rango (${inventoryDailyRange.from} — ${inventoryDailyRange.to}).`
    : undefined
  const windowButtons = [
    {
      id: 'RANGE' as WindowSelection,
      label: 'Rango',
      title: `Rango completo (${dateFrom} — ${dateTo})`,
      rangeText:
        allMonthWindows.length >= 2
          ? `${allMonthWindows[0].label}–${allMonthWindows[allMonthWindows.length - 1].label}`
          : null,
      disabled: allMonths.length === 0,
    },
    ...QUARTER_IDS.map((id) => {
      const quarter = quarterWindows.find((item) => item.id === id)
      return {
        id: id as WindowSelection,
        label: id,
        title: quarter
          ? `${id} (${quarter.from} — ${quarter.to})`
          : `${id} sin meses en el rango`,
        rangeText:
          quarter && quarter.months.length >= 2
            ? `${quarter.months[0].label}–${quarter.months[quarter.months.length - 1].label}`
            : null,
        disabled: allMonths.length === 0 || !quarter,
      }
    }),
  ]

  const { minY, maxY, ticks } = useMemo(() => {
    const values: number[] = []
    for (const m of months) {
      if (m.purchasesNet !== null) values.push(m.purchasesNet)
      if (m.salesNet !== null) values.push(m.salesNet)
      if (showProfit && m.profitNet !== null) values.push(m.profitNet)
    }
    if (values.length === 0) return buildNiceScale(0, 1_000_000)
    return buildNiceScale(Math.min(...values), Math.max(...values))
  }, [months, showProfit])

  const xInset = months.length <= 4 ? 32 : 0
  const usablePlotWidth = PLOT_WIDTH - xInset * 2
  const xAt = useCallback(
    (index: number) =>
      months.length <= 1
        ? PAD_LEFT + PLOT_WIDTH / 2
        : PAD_LEFT + xInset + (index / (months.length - 1)) * usablePlotWidth,
    [months.length, xInset, usablePlotWidth],
  )

  const yAt = (value: number) => {
    const span = maxY - minY || 1
    return PAD_TOP + ((maxY - value) / span) * PLOT_HEIGHT
  }

  const purchaseSegments = useMemo(
    () => buildSegments(months, (m) => m.purchasesNet),
    [months]
  )
  const salesSegments = useMemo(() => buildSegments(months, (m) => m.salesNet), [months])
  const profitSegments = useMemo(() => buildSegments(months, (m) => m.profitNet), [months])

  const plottedBands = useMemo(() => {
    return stockoutBands.map((band, index) => {
      const xStart = xAt(dateToContinuousIndex(band.startDate, months))
      const xEnd = xAt(dateToContinuousIndex(band.endDate, months))
      const rawWidth = xEnd - xStart
      const width = Math.max(10, rawWidth)
      const x = Math.min(PAD_LEFT + PLOT_WIDTH - width, rawWidth < 10 ? xStart - (10 - rawWidth) / 2 : xStart)
      return {
        ...band,
        index,
        x: Math.max(PAD_LEFT, x),
        width,
      }
    })
  }, [stockoutBands, months, xAt])

  const activeBandIndex = hoveredBandIndex ?? pinnedBandIndex
  const activeBand: (StockoutBand & { index: number; x: number; width: number }) | null =
    activeBandIndex !== null ? plottedBands[activeBandIndex] ?? null : null
  const hoveredMonth =
    activeBand === null && hoveredIndex !== null ? months[hoveredIndex] ?? null : null

  function handleChartMouseMove(event: React.MouseEvent<SVGSVGElement>) {
    if (months.length === 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    const svgX = ((event.clientX - rect.left) / rect.width) * CHART_WIDTH
    const clampedRatio = Math.max(0, Math.min(1, (svgX - (PAD_LEFT + xInset)) / (usablePlotWidth || 1)))
    const nearestIndex = Math.round(clampedRatio * (months.length - 1))
    setHoveredIndex(nearestIndex)
  }

  return (
    <div className="flex min-h-0 w-full flex-col gap-1.5">
      {statusText && (
        <p
          role="status"
          className="rounded-md border border-theme-border bg-theme-surface/50 px-2.5 py-1 text-[11px] text-theme-text-muted"
        >
          {statusText}
        </p>
      )}

      {/* Banda ejecutiva compacta (ancho completo sobre la cuadrícula 2×2) */}
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-5">
        <div className="rounded-lg border border-theme-border bg-theme-surface/75 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-[#1d8cf8]" aria-hidden="true" />
            <p className="text-[9.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Compras{windowSuffix}
            </p>
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-1.5">
            <p className="truncate text-xs font-bold text-theme-text sm:text-sm">
              {selectedSku
                ? 'No disp. por SKU'
                : visibleTotals.purchasesNet !== null
                  ? money.format(visibleTotals.purchasesNet)
                  : 'Sin datos'}
            </p>
            <span className="shrink-0 text-[9.5px] text-theme-text-muted">
              {selectedSku ? 'Solo proveedor' : activeData ? `${visibleTotals.purchasesObservedMonths}/${months.length}m` : '—'}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-theme-border bg-theme-surface/75 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-[#10b981]" aria-hidden="true" />
            <p className="text-[9.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Ventas{windowSuffix}
            </p>
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-1.5">
            <p className="truncate text-xs font-bold text-theme-text sm:text-sm">
              {visibleTotals.salesNet !== null
                ? money.format(visibleTotals.salesNet)
                : 'Sin datos'}
            </p>
            <span className="shrink-0 text-[9.5px] text-theme-text-muted">
              {activeData ? `${visibleTotals.salesObservedMonths}/${months.length}m` : '—'}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-theme-border bg-theme-surface/75 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-[#f59e0b]" aria-hidden="true" />
            <p className="text-[9.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Utilidad{windowSuffix}
            </p>
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-1.5">
            <p className="truncate text-xs font-bold text-theme-text sm:text-sm">
              {visibleTotals.profitNet !== null
                ? money.format(visibleTotals.profitNet)
                : 'Sin datos'}
            </p>
            <span className="shrink-0 text-[9.5px] text-theme-text-muted">
              {visibleTotals.profitNet !== null && visibleTotals.salesNet
                ? `${((visibleTotals.profitNet / visibleTotals.salesNet) * 100).toFixed(1)}%`
                : activeData
                  ? `${visibleTotals.profitObservedMonths}/${months.length}m`
                  : '—'}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-theme-border bg-theme-surface/75 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-[#ef4444]" aria-hidden="true" />
            <p className="text-[9.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Quiebres
            </p>
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-1.5">
            <p className="truncate text-xs font-bold text-theme-text sm:text-sm">
              {activeData
                ? visibleTotals.stockoutEventsCount > 0
                  ? `${visibleTotals.stockoutEventsCount} período${visibleTotals.stockoutEventsCount === 1 ? '' : 's'}`
                  : 'Sin quiebres'
                : '—'}
            </p>
            {activeData && visibleTotals.stockoutTotalDays > 0 && (
              <span className="shrink-0 text-[9.5px] font-medium text-red-500 dark:text-red-400">
                {visibleTotals.stockoutTotalDays}d
              </span>
            )}
          </div>
        </div>

        <div className="col-span-2 rounded-lg border border-theme-border bg-theme-surface/75 px-2.5 py-1.5 sm:col-span-1">
          <p className="text-[9.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
            Ventana{selectedWindow === 'RANGE' ? '' : ` (${selectedWindow})`}
          </p>
          <p className="mt-0.5 truncate text-[11px] font-semibold text-theme-text sm:text-xs">
            {activeData ? `${visibleFrom} — ${visibleTo}` : `${dateFrom} — ${dateTo}`}
          </p>
          <p className="text-[9.5px] text-theme-text-muted">
            {partialMonth ? `* ${partialMonth.label} parcial al ${partialMonth.to}` : 'Meses completos'}
          </p>
        </div>
      </div>

      {/* Cuadrícula 2×2 (60/40) con separación uniforme de 12px */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,60fr)_minmax(0,40fr)] xl:items-stretch">
        {/* Superior izquierda: Evolución de compras, ventas y quiebres */}
        <section className="relative flex min-w-0 flex-col rounded-xl border border-theme-border bg-theme-surface/90 p-3 xl:h-[400px]">
        {/* Cabecera fija: título a la izquierda, selector y leyenda anclados a la derecha */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border/60 pb-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold tracking-tight text-theme-text">
                Evolución de compras, ventas y quiebres
              </h2>
              {isRefreshingSeries && (
                <span className="rounded bg-theme-bg/80 px-1.5 py-0.5 text-[10px] font-medium text-theme-text-muted">
                  Actualizando…
                </span>
              )}
              {selectedSku && (
                <>
                  <span className="rounded bg-theme-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-theme-accent">
                    SKU: {selectedSku}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSelectedSku(null)}
                    className="rounded border border-theme-border bg-theme-bg/70 px-1.5 py-0.5 text-[10px] font-semibold text-theme-text-muted hover:border-theme-accent/60 hover:text-theme-text"
                  >
                    Ver consolidado
                  </button>
                </>
              )}
            </div>
            <p className="truncate text-[10.5px] text-theme-text-muted">
              {selectedSku
                ? `Detalle individual SKU ${selectedSku} · Ventas y quiebres reales (compras no disponibles por SKU)`
                : supplierName
                  ? `${supplierName}${supplierRut ? ` · RUT ${supplierRut}` : ''} · Consolidado empresa sin IVA · ${dateFrom} — ${dateTo}`
                  : `Consolidado empresa sin IVA · ${dateFrom} — ${dateTo}`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Selector delicado de trimestres (posición estable) */}
            <div
              role="group"
              aria-label="Seleccionar período trimestral"
              className="inline-flex items-center rounded-md border border-theme-border bg-theme-bg/60 p-0.5"
            >
              {windowButtons.map((option) => {
                const isActive = selectedWindow === option.id
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={isActive}
                    title={option.title}
                    disabled={option.disabled}
                    onClick={() => {
                      setSelectedWindow(option.id)
                      setHoveredIndex(null)
                      setHoveredBandIndex(null)
                      setPinnedBandIndex(null)
                    }}
                    className={cn(
                      'inline-flex items-baseline gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-semibold transition-colors disabled:opacity-40',
                      isActive
                        ? 'bg-theme-accent text-white'
                        : 'text-theme-text-muted hover:text-theme-text'
                    )}
                  >
                    <span>{option.label}</span>
                    {option.rangeText && (
                      <span
                        className={cn(
                          'hidden text-[9px] font-normal md:inline',
                          isActive ? 'text-white/80' : 'text-theme-text-muted/75'
                        )}
                      >
                        {option.rangeText}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] font-medium text-theme-text-muted">
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[#1d8cf8]" aria-hidden="true" />
                <span>Compras</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[#10b981]" aria-hidden="true" />
                <span>Ventas</span>
              </span>
              <button type="button" aria-pressed={showProfit} onClick={() => setShowProfit(value => !value)} className={cn('inline-flex items-center gap-1 rounded border px-1.5 py-0.5', showProfit ? 'border-amber-500/60 text-theme-text' : 'border-theme-border text-theme-text-muted')}>
                <span className="h-1.5 w-1.5 rounded-full bg-[#f59e0b]" aria-hidden="true" />
                <span>Mostrar utilidad</span>
              </button>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-1.5 rounded-[2px] border border-red-500/70 bg-red-500/25" aria-hidden="true" />
                <span>Quiebre</span>
              </span>
            </div>
          </div>
        </div>

        {/* Línea contextual fija (siempre ocupa 1 línea para evitar saltos verticales del gráfico) */}
        <div className="mt-1.5 flex min-h-[18px] flex-wrap items-center justify-between gap-2 text-[10px] text-theme-text-muted">
          {quarterComparison ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="font-semibold text-theme-text">
                Comparativa {selectedWindow} vs {quarterComparison.prevLabel}:
              </span>
              {quarterComparison.purchasesDelta && (
                <span>
                  Compras <strong className="text-theme-text">{quarterComparison.purchasesDelta}</strong>
                </span>
              )}
              {quarterComparison.salesDelta && (
                <span>
                  Ventas <strong className="text-theme-text">{quarterComparison.salesDelta}</strong>
                </span>
              )}
              {quarterComparison.profitDelta && (
                <span>
                  Utilidad <strong className="text-theme-text">{quarterComparison.profitDelta}</strong>
                </span>
              )}
            </div>
          ) : (
            <span>
              {selectedWindow === 'RANGE'
                ? `Vista general del rango ${dateFrom} — ${dateTo}`
                : `${selectedWindow} · ${visibleFrom} — ${visibleTo}`}
            </span>
          )}
          {partialMonth && (
            <span className="font-medium text-amber-600 dark:text-amber-300">
              * {partialMonth.fullLabel} parcial al {partialMonth.to}
            </span>
          )}
        </div>

        {/* Gráfico SVG compacto */}
        <div className="relative mt-1 w-full overflow-x-auto">
          {months.length > 0 ? (
            <svg
              viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
              preserveAspectRatio="xMinYMid meet"
              className="h-auto max-h-[205px] min-w-[520px] w-full select-none"
              role="img"
              aria-label="Gráfico mensual de compras netas, ventas netas sin IVA y períodos con quiebres de stock"
              onMouseMove={handleChartMouseMove}
              onMouseLeave={() => {
                setHoveredIndex(null)
                setHoveredBandIndex(null)
              }}
            >
              {/* Grilla horizontal y etiquetas Y */}
              {ticks.map((tick) => {
                const y = yAt(tick)
                return (
                  <g key={tick}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={CHART_WIDTH - PAD_RIGHT}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={tick === 0 ? 0.25 : 0.12}
                      strokeDasharray={tick === 0 ? undefined : '3 4'}
                      className="text-theme-text-muted"
                    />
                    <text
                      x={PAD_LEFT - 10}
                      y={y + 3.5}
                      textAnchor="end"
                      className="fill-theme-text-muted text-[10.5px] font-medium"
                    >
                      {formatAxisCompact(tick)}
                    </text>
                  </g>
                )
              })}

              {/* Franjas verticales rojas: períodos con quiebre de stock */}
              {plottedBands.map((band) => {
                const isActive = activeBandIndex === band.index
                return (
                  <g
                    key={`${band.startDate}-${band.endDate}`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredBandIndex(band.index)}
                    onMouseLeave={() => setHoveredBandIndex(null)}
                    onClick={() =>
                      setPinnedBandIndex((curr) => (curr === band.index ? null : band.index))
                    }
                  >
                    <rect
                      x={band.x}
                      y={PAD_TOP}
                      width={band.width}
                      height={PLOT_HEIGHT}
                      rx={2}
                      fill="#ef4444"
                      fillOpacity={isActive ? 0.28 : 0.14}
                    />
                    <line
                      x1={band.x}
                      y1={PAD_TOP}
                      x2={band.x}
                      y2={PAD_TOP + PLOT_HEIGHT}
                      stroke="#ef4444"
                      strokeOpacity={isActive ? 0.9 : 0.5}
                      strokeWidth={isActive ? 2 : 1.5}
                    />
                  </g>
                )
              })}

              {/* Guía vertical al posicionar el cursor sobre meses */}
              {activeBand === null && hoveredIndex !== null && (
                <line
                  x1={xAt(hoveredIndex)}
                  y1={PAD_TOP}
                  x2={xAt(hoveredIndex)}
                  y2={PAD_TOP + PLOT_HEIGHT}
                  stroke="currentColor"
                  strokeOpacity={0.25}
                  strokeDasharray="3 3"
                  className="text-theme-text"
                />
              )}

              {/* Línea verde: ventas netas mensuales sin IVA */}
              {salesSegments.map((seg, idx) =>
                seg.length >= 2 ? (
                  <polyline
                    key={`sales-${idx}`}
                    fill="none"
                    stroke="#10b981"
                    strokeWidth={2.25}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={seg
                      .map((p) => `${xAt(p.index).toFixed(1)},${yAt(p.value).toFixed(1)}`)
                      .join(' ')}
                  />
                ) : (
                  <line
                    key={`sales-single-${idx}`}
                    x1={xAt(seg[0].index) - 5}
                    y1={yAt(seg[0].value)}
                    x2={xAt(seg[0].index) + 5}
                    y2={yAt(seg[0].value)}
                    stroke="#10b981"
                    strokeWidth={2.75}
                    strokeLinecap="round"
                  />
                )
              )}

              {/* Línea azul: compras netas mensuales sin IVA */}
              {purchaseSegments.map((seg, idx) =>
                seg.length >= 2 ? (
                  <polyline
                    key={`purchases-${idx}`}
                    fill="none"
                    stroke="#1d8cf8"
                    strokeWidth={2.25}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={seg
                      .map((p) => `${xAt(p.index).toFixed(1)},${yAt(p.value).toFixed(1)}`)
                      .join(' ')}
                  />
                ) : (
                  <line
                    key={`purchases-single-${idx}`}
                    x1={xAt(seg[0].index) - 5}
                    y1={yAt(seg[0].value)}
                    x2={xAt(seg[0].index) + 5}
                    y2={yAt(seg[0].value)}
                    stroke="#1d8cf8"
                    strokeWidth={2.75}
                    strokeLinecap="round"
                  />
                )
              )}

              {/* Línea ámbar: utilidad mensual (ventas netas - COGS) */}
              {showProfit && profitSegments.map((seg, idx) =>
                seg.length >= 2 ? (
                  <polyline
                    key={`profit-${idx}`}
                    fill="none"
                    stroke="#f59e0b"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={seg
                      .map((p) => `${xAt(p.index).toFixed(1)},${yAt(p.value).toFixed(1)}`)
                      .join(' ')}
                  />
                ) : (
                  <line
                    key={`profit-single-${idx}`}
                    x1={xAt(seg[0].index) - 5}
                    y1={yAt(seg[0].value)}
                    x2={xAt(seg[0].index) + 5}
                    y2={yAt(seg[0].value)}
                    stroke="#f59e0b"
                    strokeWidth={2.5}
                    strokeLinecap="round"
                  />
                )
              )}

              {/* Montos mensuales en millones sobre las líneas (sin puntos visibles) */}
              {months.map((month, index) => {
                const x = xAt(index)
                const hasPurchases = month.purchasesNet !== null
                const hasSales = month.salesNet !== null
                const hasProfit = showProfit && month.profitNet !== null
                if (!hasPurchases && !hasSales && !hasProfit) return null

                const yP = hasPurchases ? yAt(month.purchasesNet!) : null
                const yS = hasSales ? yAt(month.salesNet!) : null
                const yU = hasProfit ? yAt(month.profitNet!) : null
                const closePS = yP !== null && yS !== null && Math.abs(yP - yS) < 16

                const purchaseDy =
                  yP === null
                    ? 0
                    : closePS && month.purchasesNet! < month.salesNet!
                      ? 12
                      : -6
                const salesDy =
                  yS === null
                    ? 0
                    : closePS && month.salesNet! <= month.purchasesNet!
                      ? 12
                      : -6
                const profitDy =
                  yU === null
                    ? 0
                    : (yS !== null && Math.abs(yU - yS) < 14) || (yP !== null && Math.abs(yU - yP) < 14)
                      ? 12
                      : -6

                return (
                  <g key={`labels-${month.monthKey}`} className="pointer-events-none">
                    {yS !== null && (
                      <text
                        x={x}
                        y={Math.min(PAD_TOP + PLOT_HEIGHT - 2, Math.max(10, yS + salesDy))}
                        textAnchor="middle"
                        paintOrder="stroke"
                        stroke="currentColor"
                        strokeOpacity={0.85}
                        strokeWidth={3}
                        className="fill-[#34d399] stroke-theme-surface text-[9.5px] font-semibold"
                      >
                        {formatMillionsLabel(month.salesNet!)}
                      </text>
                    )}
                    {yP !== null && (
                      <text
                        x={x}
                        y={Math.min(PAD_TOP + PLOT_HEIGHT - 2, Math.max(10, yP + purchaseDy))}
                        textAnchor="middle"
                        paintOrder="stroke"
                        stroke="currentColor"
                        strokeOpacity={0.85}
                        strokeWidth={3}
                        className="fill-[#60a5fa] stroke-theme-surface text-[9.5px] font-semibold"
                      >
                        {formatMillionsLabel(month.purchasesNet!)}
                      </text>
                    )}
                    {yU !== null && (
                      <text
                        x={x}
                        y={Math.min(PAD_TOP + PLOT_HEIGHT - 2, Math.max(10, yU + profitDy))}
                        textAnchor="middle"
                        paintOrder="stroke"
                        stroke="currentColor"
                        strokeOpacity={0.85}
                        strokeWidth={3}
                        className="fill-[#fbbf24] stroke-theme-surface text-[9.5px] font-semibold"
                      >
                        {formatMillionsLabel(month.profitNet!)}
                      </text>
                    )}
                  </g>
                )
              })}

              {/* Indicador temporal solo bajo cursor */}
              {hoveredMonth && hoveredIndex !== null && (
                <>
                  {hoveredMonth.salesNet !== null && (
                    <circle
                      cx={xAt(hoveredIndex)}
                      cy={yAt(hoveredMonth.salesNet)}
                      r={4}
                      fill="#10b981"
                      stroke="#ffffff"
                      strokeWidth={1.5}
                    />
                  )}
                  {hoveredMonth.purchasesNet !== null && (
                    <circle
                      cx={xAt(hoveredIndex)}
                      cy={yAt(hoveredMonth.purchasesNet)}
                      r={4}
                      fill="#1d8cf8"
                      stroke="#ffffff"
                      strokeWidth={1.5}
                    />
                  )}
                  {showProfit && hoveredMonth.profitNet !== null && (
                    <circle
                      cx={xAt(hoveredIndex)}
                      cy={yAt(hoveredMonth.profitNet)}
                      r={4}
                      fill="#f59e0b"
                      stroke="#ffffff"
                      strokeWidth={1.5}
                    />
                  )}
                </>
              )}

              {/* Eje horizontal mensual */}
              {months.map((month, index) => (
                <text
                  key={month.monthKey}
                  x={xAt(index)}
                  y={CHART_HEIGHT - 8}
                  textAnchor="middle"
                  className={
                    month.isPartial
                      ? 'fill-amber-500 text-[10.5px] font-bold'
                      : 'fill-theme-text-muted text-[10.5px] font-medium'
                  }
                >
                  {month.isPartial ? `${month.label}*` : month.label}
                </text>
              ))}
            </svg>
          ) : (
            <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-theme-border bg-theme-bg/30 text-xs text-theme-text-muted">
              {isLoading
                ? 'Cargando serie mensual real…'
                : 'Seleccione un proveedor para visualizar compras, ventas y quiebres de stock.'}
            </div>
          )}

          {/* Detalle contextual de quiebre al interactuar con período rojo */}
          {activeBand && (
            <div
              className="absolute top-2 z-20 w-64 rounded-lg border border-red-500/35 bg-theme-surface/95 p-3 shadow-lg backdrop-blur-sm"
              style={{
                left: activeBand.x > CHART_WIDTH * 0.55 ? '0.75rem' : undefined,
                right: activeBand.x <= CHART_WIDTH * 0.55 ? '0.75rem' : undefined,
              }}
            >
              <div className="flex items-center justify-between gap-2 border-b border-theme-border/70 pb-1.5">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-theme-text">
                  <span className="h-2 w-2 rounded-full bg-[#ef4444]" />
                  Quiebre observado
                </span>
                <div className="flex items-center gap-1">
                  {activeBand.isOpen && (
                    <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-red-600 dark:text-red-300">
                      Activo
                    </span>
                  )}
                  {pinnedBandIndex === activeBand.index && (
                    <button
                      type="button"
                      onClick={() => setPinnedBandIndex(null)}
                      className="rounded px-1 text-[10px] font-semibold text-theme-text-muted hover:text-theme-text"
                      aria-label="Cerrar detalle de quiebre"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
              <div className="mt-2 space-y-1 text-xs">
                <p className="font-semibold text-theme-text">
                  {activeBand.affectedSkusCount} SKU afectado{activeBand.affectedSkusCount === 1 ? '' : 's'} · Duración: {activeBand.durationDays} día{activeBand.durationDays === 1 ? '' : 's'}
                </p>
                <div className="grid grid-cols-2 gap-2 pt-0.5 text-[11px] text-theme-text-muted">
                  <div>
                    <span className="block text-[10px] uppercase tracking-wide">Inicio</span>
                    <strong className="font-medium text-theme-text">
                      {formatShortDate(activeBand.startDate)}
                    </strong>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase tracking-wide">Término</span>
                    <strong className="font-medium text-theme-text">
                      {formatShortDate(activeBand.endDate)}
                    </strong>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tooltip exacto de compras y ventas al posicionar el cursor */}
          {hoveredMonth && hoveredIndex !== null && (
            <div
              className="pointer-events-none absolute top-2 z-10 w-60 rounded-lg border border-theme-border bg-theme-surface/95 p-2.5 shadow-lg backdrop-blur-sm"
              style={{
                left: hoveredIndex >= 7 ? '0.75rem' : undefined,
                right: hoveredIndex < 7 ? '0.75rem' : undefined,
              }}
            >
              <div className="flex items-center justify-between gap-2 border-b border-theme-border/70 pb-1">
                <span className="text-xs font-bold text-theme-text">
                  {hoveredMonth.fullLabel}
                </span>
                {hoveredMonth.isPartial && (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-300">
                    Parcial
                  </span>
                )}
              </div>
              <div className="mt-1.5 space-y-1.5 text-[11px]">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-theme-text-muted">
                      <span className="h-2 w-2 rounded-full bg-[#1d8cf8]" />
                      Compras
                    </span>
                    <span className="font-semibold text-theme-text">
                      {hoveredMonth.purchasesNet !== null
                        ? money.format(hoveredMonth.purchasesNet)
                        : 'Sin información'}
                    </span>
                  </div>
                  {hoveredMonth.purchasesNote && (
                    <p className="text-[10px] text-theme-text-muted/85">{hoveredMonth.purchasesNote}</p>
                  )}
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-theme-text-muted">
                      <span className="h-2 w-2 rounded-full bg-[#10b981]" />
                      Ventas
                    </span>
                    <span className="font-semibold text-theme-text">
                      {hoveredMonth.salesNet !== null
                        ? money.format(hoveredMonth.salesNet)
                        : 'Sin información'}
                    </span>
                  </div>
                  {hoveredMonth.salesNote && (
                    <p className="text-[10px] text-theme-text-muted/85">{hoveredMonth.salesNote}</p>
                  )}
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-theme-text-muted">
                      <span className="h-2 w-2 rounded-full bg-[#f59e0b]" />
                      Utilidad
                    </span>
                    <span className="font-semibold text-theme-text">
                      {hoveredMonth.profitNet !== null
                        ? `${money.format(hoveredMonth.profitNet)}${
                            hoveredMonth.salesNet
                              ? ` (${((hoveredMonth.profitNet / hoveredMonth.salesNet) * 100).toFixed(1)}%)`
                              : ''
                          }`
                        : 'Sin información'}
                    </span>
                  </div>
                  {hoveredMonth.profitNote && (
                    <p className="text-[10px] text-theme-text-muted/85">{hoveredMonth.profitNote}</p>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Metodología discreta */}
        <p className="mt-auto border-t border-theme-border/50 pt-2 text-[10.5px] leading-relaxed text-theme-text-muted">
          <strong>Metodología:</strong> Compras netas sin IVA (espejo tributario SII 33, 34, -61 desde 2026) y ventas netas sin IVA consolidadas empresa (documentos 1 y 5, menos NC tipo 2; excluye NC sobre guías 7/23 y RUTs internos). Meses sin movimientos se muestran sin trazo.{' '}
          {activeData?.stockoutSourceNote ??
            'Quiebres confirmados desde intervalos consolidados de inventario (bsale_stock_break_intervals_12m).'}
        </p>
      </section>

        {/* Superior derecha: Desempeño por producto */}
        <div className="min-w-0">
          <ProductRankingCard
            items={rankingState?.key === rankingKey ? (rankingState.data?.items ?? []) : []}
            loading={Boolean(rankingKey) && rankingState?.key !== rankingKey}
            error={rankingState?.key === rankingKey ? rankingState.error : null}
            selectedSku={selectedSku}
            onSelectSku={(sku) => setSelectedSku(sku)}
            onHoverSku={handleHoverSku}
            onLeaveSku={clearSkuHoverTimer}
            rangeLabel={`${baseWindow.from} — ${baseWindow.to}`}
          />
        </div>

        {/* Inferior izquierda: Stock histórico */}
        <div className="min-w-0">
          {selectedSku && activeInventoryData ? (
            <InventoryHistoryChart sku={selectedSku} data={activeInventoryData} rangeNote={inventoryRangeNote} />
          ) : selectedSku && inventoryKey && !activeInventoryData && !activeInventoryError ? (
            <section className="flex h-full min-h-[160px] flex-col justify-center rounded-xl border border-theme-border bg-theme-surface/90 p-3 text-xs text-theme-text-muted">
              Cargando histórico de inventario para SKU {selectedSku}…
            </section>
          ) : selectedSku && activeInventoryError ? (
            <section role="status" className="flex h-full min-h-[160px] flex-col justify-center rounded-xl border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-600 dark:text-red-300">
              {activeInventoryError}
            </section>
          ) : (
            <section className="flex h-full min-h-[112px] flex-col justify-center rounded-xl border border-theme-border bg-theme-surface/90 p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold tracking-tight text-theme-text">Stock histórico</h2>
                  <p className="mt-0.5 text-[10.5px] text-theme-text-muted">
                    Selecciona un producto en Desempeño por producto para ver su serie diaria física, comprometida y quiebres intradía.
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Inferior derecha: Períodos de quiebre */}
        <section className="flex h-[300px] min-w-0 flex-col rounded-xl border border-theme-border bg-theme-surface/90 p-3 xl:h-[310px]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border/60 pb-2">
            <div className="min-w-0">
              <h2 className="text-sm font-bold tracking-tight text-theme-text">Períodos de quiebre</h2>
              <p className="truncate text-[10.5px] text-theme-text-muted">
                {selectedSku ? `SKU ${selectedSku}` : 'Consolidado'} · {selectedWindow === 'RANGE' ? 'Rango' : selectedWindow} · {visibleFrom} — {visibleTo}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
              {stockoutBands.length > 0 ? (
                <>
                  <span className="rounded-md border border-theme-border bg-theme-bg/70 px-1.5 py-0.5 font-semibold text-theme-text">
                    {stockoutBands.length} {stockoutBands.length === 1 ? 'período' : 'períodos'} · {stockoutSummary.totalDays}d
                  </span>
                  {stockoutSummary.physical > 0 && (
                    <span className="rounded-md bg-red-500/10 px-1.5 py-0.5 font-semibold text-red-600 dark:text-red-400">
                      Físico: {stockoutSummary.physical}
                    </span>
                  )}
                  {stockoutSummary.commercial > 0 && (
                    <span className="rounded-md bg-orange-500/10 px-1.5 py-0.5 font-semibold text-orange-600 dark:text-orange-400">
                      Comercial: {stockoutSummary.commercial}
                    </span>
                  )}
                  {stockoutSummary.both > 0 && (
                    <span className="rounded-md bg-rose-500/15 px-1.5 py-0.5 font-semibold text-rose-700 dark:text-rose-300">
                      Físico y comercial: {stockoutSummary.both}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-theme-text-muted">
                  {isLoading ? 'Cargando…' : 'Sin quiebres observados'}
                </span>
              )}
            </div>
          </div>
          <div className="mt-2 min-h-0 flex-1 overflow-auto rounded-lg border border-theme-border/60">
            {activeData && stockoutBands.length > 0 ? (
              <StockoutPeriodTable key={`${requestKey}|${selectedWindow}`} bands={stockoutBands} supplierId={supplierId} dateFrom={dateFrom} dateTo={dateTo} sku={selectedSku} cacheScope={cacheScope} prefetcher={prefetcher} refreshNonce={refreshNonce} />
            ) : (
              <div className="flex h-full items-center justify-center px-3 text-center text-xs text-theme-text-muted">
                {isLoading ? 'Cargando períodos…' : activeData ? 'No hay quiebres observados en la ventana seleccionada.' : 'Sin información disponible.'}
              </div>
            )}
          </div>
          {activeData && stockoutBands.length > 0 && (
            <p className="mt-1.5 text-[10px] text-theme-text-muted">
              * SKU afectados dentro de las fechas visibles del período.
            </p>
          )}
        </section>
      </div>
    </div>
  )
}
