'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, LoaderCircle, Lock, Search } from 'lucide-react'
import {
  applySupplierUtilityPricesToBsale,
  getSupplierUtilityCatalog,
} from '@/app/actions/proveedores/utility-catalog'
import { cn } from '@/lib/utils'
import type { GrowthPrefetchController } from '@/modules/proveedores/lib/growth-prefetch'
import {
  UTILITY_ROUNDING_OPTIONS,
  buildProviderUtilityCacheKey,
  calculateMarginOnSalePct,
  calculateUtilityAmount,
  calculateUtilityBulkPrice,
  getCurrentUtilityGrossPrice,
  parseUtilityPercentInput,
  resolveUtilityCostState,
  resolveUtilitySimulation,
  type ApplyUtilityPricesResponse,
  type SupplierUtilityCatalog,
  type UtilityCatalogItem,
  type UtilityCostBasis,
  type UtilityRowSimulation,
  type UtilitySimulationField,
  type UtilitySimulationResult,
} from '@/modules/proveedores/lib/utility-catalog'

interface UtilityPanelProps {
  supplierId: string
  supplierName: string | null
  canViewSales: boolean
  isVisible?: boolean
  cacheScope: string
  prefetcher: GrowthPrefetchController
  refreshNonce?: number
}

const DEFAULT_PRICE_LIST_ID = 4
const NO_VALID_COST_TOOLTIP = 'Sin costo base vigente; cambia a Última compra'
const FALLBACK_COST_TOOLTIP = 'Sin costo promedio vigente en bodega; calculado con última compra'

const clpFormatter = new Intl.NumberFormat('es-CL', {
  style: 'currency',
  currency: 'CLP',
  maximumFractionDigits: 0,
})

const decimalFormatter = new Intl.NumberFormat('es-CL', {
  maximumFractionDigits: 2,
})

const percentFormatter = new Intl.NumberFormat('es-CL', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

const dateFormatter = new Intl.DateTimeFormat('es-CL', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})

const dateTimeFormatter = new Intl.DateTimeFormat('es-CL', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

function formatCLP(value: number): string {
  return clpFormatter.format(Math.round(value))
}

function formatCost(value: number | null): string {
  if (value === null) return 'S/I'
  if (value === 0) return '$0'
  return formatCLP(value)
}

function formatSignedCLP(value: number): string {
  const rounded = Math.round(value)
  if (rounded === 0) return '$0'
  return `${rounded > 0 ? '+' : '-'}${clpFormatter.format(Math.abs(rounded))}`
}

function formatPercent(value: number | null): string {
  if (value === null) return '—'
  return `${percentFormatter.format(value)}%`
}

function formatDateValue(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value.length === 10 ? `${value}T12:00:00` : value)
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter.format(date)
}

function formatDateTimeValue(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : dateTimeFormatter.format(date)
}

function marginBadgeClass(marginPct: number | null): string {
  if (marginPct === null) return 'border-theme-border bg-theme-bg/60 text-theme-text-muted'
  if (marginPct >= 20) return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
  if (marginPct >= 10) return 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
  return 'border-red-500/25 bg-red-500/10 text-red-700 dark:text-red-300'
}

function deltaClass(delta: number | null): string {
  if (delta === null || Math.round(delta) === 0) return 'text-theme-text-muted'
  return delta > 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'
}

function formatVariationPct(value: number | null): string {
  if (value === null) return '—'
  const rounded = Math.round(value * 100) / 100
  const sign = rounded > 0 ? '+' : ''
  return `${sign}${rounded.toLocaleString('es-CL', { maximumFractionDigits: 2 })}%`
}

type UtilityResultState = {
  key: string
  supplierId: string
  data: SupplierUtilityCatalog | null
  error: string | null
}

type UtilityRowState = {
  item: UtilityCatalogItem
  activeCost: number | null
  usesLastPurchaseFallback: boolean
  simulation: UtilityRowSimulation | null
  sim: UtilitySimulationResult | null
  currentUtility: number | null
  currentMargin: number | null
}

type UtilityPublishCandidate = {
  sku: string
  variantId: number
  newNetPrice: number
  newGrossPrice: number
  currentNet: number | null
  currentGross: number | null
  variationPct: number | null
}

export function UtilityPanel({
  supplierId,
  supplierName,
  canViewSales,
  isVisible = true,
  cacheScope,
  prefetcher,
  refreshNonce = 0,
}: UtilityPanelProps) {
  const [priceListId, setPriceListId] = useState<number>(DEFAULT_PRICE_LIST_ID)
  const [costBasis, setCostBasis] = useState<UtilityCostBasis>('AVG_WAREHOUSE')
  const [search, setSearch] = useState('')
  const [simulations, setSimulations] = useState<Record<string, UtilityRowSimulation>>({})
  const [selectedSkus, setSelectedSkus] = useState<Set<string>>(() => new Set())
  const [bulkVariationRaw, setBulkVariationRaw] = useState('')
  const [roundingMultiple, setRoundingMultiple] = useState(0)
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0)
  const [publishModalOpen, setPublishModalOpen] = useState(false)
  const [isPublishing, setIsPublishing] = useState(false)
  const [publishModalError, setPublishModalError] = useState<string | null>(null)
  const [publishFeedback, setPublishFeedback] = useState<ApplyUtilityPricesResponse | null>(null)
  const [resultState, setResultState] = useState<UtilityResultState | null>(null)
  const [activeSupplierId, setActiveSupplierId] = useState(supplierId)
  const requestSeq = useRef(0)

  if (activeSupplierId !== supplierId) {
    setActiveSupplierId(supplierId)
    setPriceListId(DEFAULT_PRICE_LIST_ID)
    setSearch('')
    setSimulations({})
    setSelectedSkus(new Set())
    setBulkVariationRaw('')
    setRoundingMultiple(0)
    setLocalRefreshNonce(0)
    setPublishModalOpen(false)
    setIsPublishing(false)
    setPublishModalError(null)
    setPublishFeedback(null)
    setResultState(null)
  }

  const queryKey = canViewSales && supplierId
    ? buildProviderUtilityCacheKey({ cacheScope, supplierId, priceListId })
    : null
  const cached = queryKey ? prefetcher.getCached<SupplierUtilityCatalog>(queryKey) : undefined
  const matchingData = queryKey && resultState?.key === queryKey ? resultState.data : null
  const previousData = resultState?.supplierId === supplierId ? resultState.data ?? null : null
  const data = queryKey ? matchingData ?? cached ?? previousData : null
  const error = queryKey && resultState?.key === queryKey ? resultState.error : null
  const fetching = Boolean(
    queryKey &&
      isVisible &&
      cached === undefined &&
      resultState?.key !== queryKey,
  )
  const showFullLoading = fetching && !data
  const showRefreshingData = fetching && Boolean(data)

  useEffect(() => {
    if (!queryKey || !isVisible) return
    let cancelled = false
    const sequence = ++requestSeq.current

    void prefetcher
      .fetchWithReuse(
        queryKey,
        async () => {
          const response = await getSupplierUtilityCatalog({ supplierId, priceListId })
          if (!response.ok) throw new Error(response.error)
          return response.data
        },
        'direct',
      )
      .then(({ value }) => {
        if (cancelled || sequence !== requestSeq.current) return
        setResultState({ key: queryKey, supplierId, data: value, error: null })
      })
      .catch((err: unknown) => {
        if (cancelled || sequence !== requestSeq.current) return
        setResultState({
          key: queryKey,
          supplierId,
          data: null,
          error: err instanceof Error ? err.message : 'No se pudo cargar Utilidad.',
        })
      })

    return () => {
      cancelled = true
    }
  }, [queryKey, supplierId, priceListId, isVisible, prefetcher, refreshNonce, localRefreshNonce])

  const priceListOptions = useMemo(() => {
    const lists = data?.priceLists ?? []
    if (lists.some((list) => list.priceListId === priceListId)) return lists
    return [
      {
        priceListId,
        name: priceListId === DEFAULT_PRICE_LIST_ID ? 'LP COMERCIANTE' : `Lista ${priceListId}`,
        state: 0,
      },
      ...lists,
    ]
  }, [data?.priceLists, priceListId])

  const rowStates = useMemo<UtilityRowState[]>(() => {
    const items = data?.items ?? []
    return items.map((item) => {
      const costState = resolveUtilityCostState(item, costBasis)
      const activeCost = costState.cost
      const simulation = simulations[item.sku] ?? null
      const sim = resolveUtilitySimulation({
        simulation,
        cost: activeCost,
        salePriceNet: item.salePriceNet,
      })
      return {
        item,
        activeCost,
        usesLastPurchaseFallback: costState.isFallback,
        simulation,
        sim,
        currentUtility: calculateUtilityAmount(item.salePriceNet, activeCost),
        currentMargin: calculateMarginOnSalePct(item.salePriceNet, activeCost),
      }
    })
  }, [data?.items, simulations, costBasis])

  const filteredRows = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase('es')
    if (!needle) return rowStates
    return rowStates.filter(({ item }) =>
      item.sku.toLocaleLowerCase('es').includes(needle) ||
      item.description.toLocaleLowerCase('es').includes(needle),
    )
  }, [rowStates, search])

  const selectedItems = useMemo(
    () => rowStates.filter(({ item }) => selectedSkus.has(item.sku)),
    [rowStates, selectedSkus],
  )
  const selectedCount = selectedItems.length
  const visibleSelectedCount = filteredRows.filter(({ item }) => selectedSkus.has(item.sku)).length
  const allVisibleSelected = filteredRows.length > 0 && visibleSelectedCount === filteredRows.length
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected

  const publishCandidates = useMemo<UtilityPublishCandidate[]>(() => {
    return rowStates.flatMap(({ item, sim }) => {
      if (
        item.variantId === null ||
        !sim ||
        sim.costUnavailable ||
        sim.priceInvalid ||
        sim.marginInvalid ||
        sim.priceNet === null ||
        sim.grossPrice === null ||
        sim.priceNet <= 0
      ) {
        return []
      }
      const currentGross = getCurrentUtilityGrossPrice(item.salePriceNet, item.salePriceWithTaxes)
      const variationPct = item.salePriceNet !== null && item.salePriceNet > 0
        ? ((sim.priceNet - item.salePriceNet) / item.salePriceNet) * 100
        : currentGross !== null && currentGross > 0
          ? ((sim.grossPrice - currentGross) / currentGross) * 100
          : null
      return [{
        sku: item.sku,
        variantId: item.variantId,
        newNetPrice: sim.priceNet,
        newGrossPrice: sim.grossPrice,
        currentNet: item.salePriceNet,
        currentGross,
        variationPct,
      }]
    })
  }, [rowStates])

  const bulkVariationPct = bulkVariationRaw.trim() === '' ? 0 : parseUtilityPercentInput(bulkVariationRaw)
  const bulkVariationInvalid = bulkVariationRaw.trim() !== '' && bulkVariationPct === null
  const bulkTargetRows = selectedCount > 0 ? selectedItems : filteredRows
  const bulkTargetCount = bulkTargetRows.length
  const simulatedCount = Object.keys(simulations).length

  function updateSimulation(sku: string, field: UtilitySimulationField, value: string) {
    setSimulations((prev) => {
      const next = { ...prev }
      if (!value.trim()) {
        delete next[sku]
      } else {
        next[sku] = { field, raw: value }
      }
      return next
    })
  }

  function clearRowSimulation(sku: string) {
    setSimulations((prev) => {
      if (!(sku in prev)) return prev
      const next = { ...prev }
      delete next[sku]
      return next
    })
  }

  function clearAllSimulations() {
    setSimulations({})
  }

  function toggleSkuSelection(sku: string) {
    setSelectedSkus((prev) => {
      const next = new Set(prev)
      if (next.has(sku)) next.delete(sku)
      else next.add(sku)
      return next
    })
  }

  function toggleAllVisibleSelection() {
    setSelectedSkus((prev) => {
      const next = new Set(prev)
      const visibleSkus = filteredRows.map((row) => row.item.sku)
      if (visibleSkus.length > 0 && visibleSkus.every((sku) => next.has(sku))) {
        for (const sku of visibleSkus) next.delete(sku)
      } else {
        for (const sku of visibleSkus) next.add(sku)
      }
      return next
    })
  }

  function applyBulkAdjustment() {
    if (bulkVariationPct === null || bulkTargetRows.length === 0) return
    setSimulations((prev) => {
      const next = { ...prev }
      for (const { item } of bulkTargetRows) {
        const adjusted = calculateUtilityBulkPrice({
          salePriceNet: item.salePriceNet,
          salePriceWithTaxes: item.salePriceWithTaxes,
          variationPct: bulkVariationPct,
          roundingMultiple,
        })
        if (!adjusted) continue
        next[item.sku] = {
          field: 'price',
          raw: String(Math.round(adjusted.netPrice)),
          exactPrice: adjusted.netPrice,
          roundingGross: adjusted.grossPrice,
        }
      }
      return next
    })
  }

  function openPublishModal() {
    if (publishCandidates.length === 0) return
    setPublishModalError(null)
    setPublishModalOpen(true)
  }

  async function confirmPublishToBsale() {
    if (isPublishing || publishCandidates.length === 0) return
    setIsPublishing(true)
    setPublishModalError(null)
    try {
      const response = await applySupplierUtilityPricesToBsale({
        supplierId,
        priceListId,
        items: publishCandidates.map((candidate) => ({
          variantId: candidate.variantId,
          sku: candidate.sku,
          newNetPrice: candidate.newNetPrice,
          expectedGrossPrice: candidate.newGrossPrice,
        })),
      })
      if (!response.ok) {
        setPublishModalError(response.error)
        return
      }

      setPublishFeedback(response)
      setPublishModalOpen(false)
      const savedSkus = new Set(response.results.filter((result) => result.ok).map((result) => result.sku))
      if (savedSkus.size > 0) {
        setSimulations((prev) => {
          const next = { ...prev }
          for (const sku of savedSkus) delete next[sku]
          return next
        })
        setSelectedSkus((prev) => {
          const next = new Set(prev)
          for (const sku of savedSkus) next.delete(sku)
          return next
        })
      }
      if (response.updatedCount > 0) {
        if (queryKey) prefetcher.invalidatePrefix(queryKey)
        setLocalRefreshNonce((value) => value + 1)
      }
    } catch (error) {
      setPublishModalError(error instanceof Error ? error.message : 'No se pudieron actualizar los precios en Bsale.')
    } finally {
      setIsPublishing(false)
    }
  }

  if (!canViewSales) {
    return (
      <section className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-5 text-xs text-amber-800 dark:text-amber-200">
        <div className="flex items-start gap-2.5">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-semibold">Acceso restringido a información comercial</p>
            <p className="opacity-85">
              Su rol actual no cuenta con permisos comerciales vigentes para visualizar la utilidad del proveedor.
            </p>
          </div>
        </div>
      </section>
    )
  }

  if (!supplierId) {
    return (
      <section className="rounded-xl border border-dashed border-theme-border bg-theme-surface/50 p-6 text-xs text-theme-text-muted">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-theme-border bg-theme-bg/70 font-semibold">
            $
          </span>
          <span>Seleccione un proveedor en la barra superior para consultar y simular la utilidad de sus productos.</span>
        </div>
      </section>
    )
  }

  if (showFullLoading && !error) {
    return (
      <section className="rounded-xl border border-theme-border bg-theme-surface/60 p-8">
        <div className="flex items-center justify-center gap-2 text-xs font-medium text-theme-text-muted">
          <LoaderCircle className="h-4 w-4 animate-spin" />
          <span>Cargando utilidad de {supplierName ?? 'el proveedor'}...</span>
        </div>
      </section>
    )
  }

  if (error && !data) {
    return (
      <section className="rounded-xl border border-red-500/30 bg-red-500/10 p-5 text-xs text-red-700 dark:text-red-300">
        <div className="flex items-start gap-2.5">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">No se pudo cargar Utilidad</p>
            <p className="mt-1 opacity-90">{error}</p>
          </div>
        </div>
      </section>
    )
  }

  if (!data) return null

  const searchActive = search.trim().length > 0
  const productCountLabel = searchActive
    ? `${filteredRows.length} de ${data.items.length} productos`
    : `${data.items.length} productos`
  const selectedPriceListName = priceListOptions.find((list) => list.priceListId === priceListId)?.name ?? `Lista ${priceListId}`
  const bulkButtonLabel = selectedCount > 0
    ? `Aplicar a seleccionados (${selectedCount} prod.)`
    : 'Aplicar a todos'
  const publishFeedbackResults = publishFeedback?.ok
    ? publishFeedback.results.filter((result) => !result.ok)
    : []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>Se muestran los últimos datos disponibles. No se pudo refrescar: {error}</span>
        </div>
      )}

      {publishFeedback?.ok && (
        <div
          className={cn(
            'flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-[11px]',
            publishFeedback.failedCount > 0
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200',
          )}
        >
          <div className="min-w-0">
            <p className="font-semibold">
              Actualización en Bsale: {publishFeedback.updatedCount} actualizado{publishFeedback.updatedCount === 1 ? '' : 's'}
              {publishFeedback.failedCount > 0 ? `, ${publishFeedback.failedCount} fallido${publishFeedback.failedCount === 1 ? '' : 's'}` : ''}.
            </p>
            {publishFeedbackResults.length > 0 && (
              <ul className="mt-1 space-y-0.5 text-[10.5px] opacity-90">
                {publishFeedbackResults.map((result) => (
                  <li key={`${result.sku}-${result.variantId}`}>
                    <span className="font-mono font-semibold">{result.sku}</span>: {result.error}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            onClick={() => setPublishFeedback(null)}
            className="shrink-0 rounded border border-current/30 px-1.5 py-0.5 text-[10px] font-semibold"
          >
            Cerrar
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-theme-border bg-theme-surface/75 px-3 py-2.5">
        <div
          role="group"
          aria-label="Costo base"
          className="inline-flex h-8 items-center rounded-md border border-theme-border bg-theme-bg/60 p-0.5"
        >
          <button
            type="button"
            aria-pressed={costBasis === 'AVG_WAREHOUSE'}
            onClick={() => setCostBasis('AVG_WAREHOUSE')}
            className={cn(
              'h-7 rounded px-2.5 text-[11px] font-semibold transition-colors',
              costBasis === 'AVG_WAREHOUSE'
                ? 'bg-theme-accent text-white'
                : 'text-theme-text-muted hover:text-theme-text',
            )}
          >
            Costo promedio
          </button>
          <button
            type="button"
            aria-pressed={costBasis === 'LAST_PURCHASE'}
            onClick={() => setCostBasis('LAST_PURCHASE')}
            className={cn(
              'h-7 rounded px-2.5 text-[11px] font-semibold transition-colors',
              costBasis === 'LAST_PURCHASE'
                ? 'bg-theme-accent text-white'
                : 'text-theme-text-muted hover:text-theme-text',
            )}
          >
            Última compra
          </button>
        </div>

        <label className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
          Lista de precios
          <select
            aria-label="Lista de precios"
            value={priceListId}
            onChange={(event) => {
              const nextId = Number(event.target.value)
              if (Number.isInteger(nextId) && nextId > 0) {
                setPriceListId(nextId)
                setPublishModalOpen(false)
                setPublishModalError(null)
                setPublishFeedback(null)
              }
            }}
            className="h-8 min-w-[175px] rounded-md border border-theme-border bg-theme-bg px-2 text-[11px] font-semibold normal-case tracking-normal text-theme-text outline-none focus:border-theme-accent focus:ring-2 focus:ring-theme-accent/15"
          >
            {priceListOptions.map((list) => (
              <option key={list.priceListId} value={list.priceListId}>
                {list.name}
              </option>
            ))}
          </select>
        </label>

        <label className="relative min-w-[190px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-theme-text-muted" />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Buscar por código o descripción..."
            aria-label="Buscar producto por código o descripción"
            className="h-8 w-full rounded-md border border-theme-border bg-theme-bg pl-8 pr-2.5 text-xs text-theme-text outline-none placeholder:text-theme-text-muted/70 focus:border-theme-accent focus:ring-2 focus:ring-theme-accent/15"
          />
        </label>

        <div className="ml-auto flex flex-wrap items-center justify-end gap-2 text-[11px] text-theme-text-muted">
          {showRefreshingData && (
            <span className="inline-flex items-center gap-1 text-[10.5px] font-medium">
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              Actualizando...
            </span>
          )}
          <span className="font-medium tabular-nums text-theme-text-muted">{productCountLabel}</span>
          <span className="rounded-full border border-theme-border bg-theme-bg/60 px-2 py-0.5 text-[10.5px] font-semibold tabular-nums">
            {simulatedCount} {simulatedCount === 1 ? 'simulada' : 'simuladas'}
          </span>
          {simulatedCount > 0 && (
            <button
              type="button"
              onClick={clearAllSimulations}
              className="h-7 rounded-md border border-theme-border px-2 text-[10.5px] font-semibold text-theme-accent transition-colors hover:bg-theme-accent/10"
            >
              Limpiar simulaciones
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-theme-border bg-theme-surface/75 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
            Ajuste masivo
          </span>
          <label className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
            % Variación
            <span className="relative inline-flex items-center">
              <input
                type="text"
                inputMode="decimal"
                value={bulkVariationRaw}
                onChange={(event) => setBulkVariationRaw(event.target.value)}
                placeholder="0,00"
                autoComplete="off"
                aria-label="Variación porcentual para ajuste masivo"
                aria-invalid={bulkVariationInvalid || undefined}
                className={cn(
                  'h-8 w-24 rounded-md border bg-theme-bg pl-2 pr-6 text-right text-[11px] font-semibold tabular-nums normal-case tracking-normal text-theme-text outline-none focus:ring-2',
                  bulkVariationInvalid
                    ? 'border-red-500/70 focus:border-red-500 focus:ring-red-500/15'
                    : 'border-theme-border focus:border-theme-accent focus:ring-theme-accent/15',
                )}
              />
              <span className="pointer-events-none absolute right-2 text-[11px] font-semibold text-theme-text-muted" aria-hidden="true">
                %
              </span>
            </span>
          </label>
          <label className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
            Redondeo ↑ (c/IVA)
            <select
              aria-label="Redondeo hacia arriba sobre total con IVA"
              value={roundingMultiple}
              onChange={(event) => setRoundingMultiple(Number(event.target.value))}
              className="h-8 min-w-[135px] rounded-md border border-theme-border bg-theme-bg px-2 text-[11px] font-semibold normal-case tracking-normal text-theme-text outline-none focus:border-theme-accent focus:ring-2 focus:ring-theme-accent/15"
            >
              {UTILITY_ROUNDING_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={applyBulkAdjustment}
            disabled={bulkVariationPct === null || bulkTargetCount === 0}
            className="h-8 rounded-md border border-theme-accent/50 bg-theme-accent/10 px-2.5 text-[11px] font-semibold text-theme-accent transition-colors hover:bg-theme-accent/15 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {bulkButtonLabel}
          </button>
          <span className="text-[10.5px] text-theme-text-muted">
            {selectedCount > 0
              ? `${selectedCount} fila${selectedCount === 1 ? '' : 's'} seleccionada${selectedCount === 1 ? '' : 's'}`
              : 'Sin selección: aplica a los productos visibles'}
          </span>
          {data.canPublishPricesToBsale && publishCandidates.length > 0 && (
            <button
              type="button"
              onClick={openPublishModal}
              disabled={isPublishing}
              className="ml-auto h-8 rounded-md bg-theme-accent px-3 text-[11px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Aplicar en Bsale ({publishCandidates.length})
            </button>
          )}
        </div>
        <p className="text-[10.5px] leading-snug text-theme-text-muted">
          El redondeo hacia arriba se aplica sobre el Total con IVA (19 %); el precio neto se recalcula automáticamente.
        </p>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-theme-border bg-theme-surface/70">
        <table className="w-full min-w-[1440px] border-separate border-spacing-0 text-xs">
          <thead className="sticky top-0 z-10">
            <tr className="border-b border-theme-border bg-theme-surface text-left text-[10px] uppercase tracking-wider text-theme-text-muted">
              <th className="w-9 border-b border-theme-border bg-theme-surface px-2 py-2 text-center font-semibold">
                <input
                  type="checkbox"
                  aria-label="Seleccionar todos los productos visibles"
                  title="Seleccionar todos los productos visibles"
                  checked={allVisibleSelected}
                  ref={(element) => {
                    if (element) element.indeterminate = someVisibleSelected
                  }}
                  onChange={toggleAllVisibleSelection}
                  disabled={filteredRows.length === 0}
                  className="h-3.5 w-3.5 cursor-pointer rounded border-theme-border accent-theme-accent disabled:cursor-not-allowed"
                />
              </th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 font-semibold">Código</th>
              <th className="min-w-[210px] border-b border-theme-border bg-theme-surface px-3 py-2 font-semibold">Descripción</th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold">Comprometido</th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold">Stock total</th>
              <th
                className={cn(
                  'whitespace-nowrap border-b border-theme-border px-3 py-2 text-right font-semibold',
                  costBasis === 'LAST_PURCHASE' ? 'bg-theme-accent/[0.08] text-theme-text' : 'bg-theme-surface',
                )}
              >
                Últ. compra
              </th>
              <th
                className={cn(
                  'whitespace-nowrap border-b border-theme-border px-3 py-2 text-right font-semibold',
                  costBasis === 'AVG_WAREHOUSE' ? 'bg-theme-accent/[0.08] text-theme-text' : 'bg-theme-surface',
                )}
              >
                Costo prom.
              </th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold">Precio venta</th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold">Utilidad ($)</th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold">% Utilidad</th>
              <th className="whitespace-nowrap border-b border-l border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold text-sky-800 shadow-[inset_0_-2px_0_rgba(14,165,233,0.35)] dark:text-sky-300">
                Nuevo precio
              </th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold text-sky-800 shadow-[inset_0_-2px_0_rgba(14,165,233,0.35)] dark:text-sky-300">
                % Objetivo
              </th>
              <th className="whitespace-nowrap border-b border-theme-border bg-theme-surface px-3 py-2 text-right font-semibold text-sky-800 shadow-[inset_0_-2px_0_rgba(14,165,233,0.35)] dark:text-sky-300">
                Nueva util. ($)
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.length === 0 && (
              <tr>
                <td colSpan={13} className="px-4 py-10 text-center text-xs text-theme-text-muted">
                  {data.items.length === 0
                    ? 'El proveedor no tiene SKUs activos para mostrar.'
                    : 'No hay productos que coincidan con la búsqueda.'}
                </td>
              </tr>
            )}
            {filteredRows.map(({ item, activeCost, usesLastPurchaseFallback, simulation, sim, currentUtility, currentMargin }) => {
              const hasValidCost = activeCost !== null
              const isSimulated = simulation !== null
              const hasInvalidSimulation = Boolean(sim && (sim.priceInvalid || sim.marginInvalid || sim.costUnavailable))
              const pricePlaceholder = hasInvalidSimulation
                ? '—'
                : item.salePriceNet !== null
                  ? String(Math.round(item.salePriceNet))
                  : '—'
              const marginPlaceholder = hasInvalidSimulation
                ? '—'
                : currentMargin !== null
                  ? percentFormatter.format(currentMargin)
                  : '—'
              const activeCostCellClass = 'bg-theme-accent/[0.04]'
              const simulatorCellClass = 'bg-sky-500/[0.04] dark:bg-sky-400/[0.04]'
              const simulatorFirstCellClass = 'border-l border-theme-border/60 bg-sky-500/[0.04] dark:bg-sky-400/[0.04]'
              const invalidCostTitle = hasValidCost
                ? undefined
                : costBasis === 'AVG_WAREHOUSE'
                  ? 'Sin costo promedio ni última compra vigente'
                  : 'Sin costo de última compra vigente'
              const inputBaseClass = 'h-7 w-[5.9rem] rounded-md border bg-theme-bg px-1.5 text-right text-[11px] font-medium tabular-nums text-theme-text outline-none transition-colors focus:border-theme-accent focus:ring-2 focus:ring-theme-accent/15 disabled:cursor-not-allowed disabled:opacity-50'

              return (
                <tr key={item.productId ?? item.sku} className="border-b border-theme-border/40 align-middle last:border-b-0">
                  <td className="w-9 px-2 py-2 text-center align-middle">
                    <input
                      type="checkbox"
                      checked={selectedSkus.has(item.sku)}
                      onChange={() => toggleSkuSelection(item.sku)}
                      aria-label={`Seleccionar ${item.sku}`}
                      className="h-3.5 w-3.5 cursor-pointer rounded border-theme-border accent-theme-accent"
                    />
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] font-semibold text-theme-accent">
                    {item.sku}
                  </td>
                  <td className="max-w-[320px] px-3 py-2 text-[11.5px] font-medium leading-snug text-theme-text">
                    <span className="line-clamp-2" title={item.description}>{item.description}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-theme-text">
                    {item.stockReserved === null ? '—' : decimalFormatter.format(item.stockReserved)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-theme-text">
                    {item.stockTotal === null ? '—' : decimalFormatter.format(item.stockTotal)}
                  </td>
                  <td
                    className={cn(
                      'whitespace-nowrap px-3 py-2 text-right tabular-nums',
                      costBasis === 'LAST_PURCHASE' ? activeCostCellClass : undefined,
                    )}
                  >
                    <div className={cn('font-semibold', item.lastPurchaseCost !== null && item.lastPurchaseCost > 0 ? 'text-theme-text' : 'text-theme-text-muted')}>
                      {formatCost(item.lastPurchaseCost)}
                    </div>
                    <div className="text-[10px] text-theme-text-muted/80" title={item.lastPurchaseDate ? `Última compra: ${formatDateValue(item.lastPurchaseDate)}` : undefined}>
                      {formatDateValue(item.lastPurchaseDate)}
                    </div>
                  </td>
                  <td
                    className={cn(
                      'whitespace-nowrap px-3 py-2 text-right tabular-nums',
                      costBasis === 'AVG_WAREHOUSE' ? activeCostCellClass : undefined,
                    )}
                  >
                    <div
                      className={cn('font-semibold', item.avgWarehouseCost !== null && item.avgWarehouseCost > 0 ? 'text-theme-text' : 'text-theme-text-muted')}
                      title={invalidCostTitle}
                    >
                      {formatCost(item.avgWarehouseCost)}
                    </div>
                    {usesLastPurchaseFallback ? (
                      <div
                        className="mt-0.5 inline-flex items-center rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-px text-[9.5px] font-semibold text-amber-700 dark:text-amber-300"
                        title={FALLBACK_COST_TOOLTIP}
                      >
                        Usa últ. compra
                      </div>
                    ) : (
                      <div className="text-[10px] text-theme-text-muted/80" title={item.avgCostSyncedAt ? `Costo sincronizado: ${formatDateTimeValue(item.avgCostSyncedAt)}` : undefined}>
                        {item.avgCostSyncedAt ? `sync ${formatDateValue(item.avgCostSyncedAt)}` : 'sin sync'}
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-theme-text">
                    <span className="font-semibold">
                      {item.salePriceNet === null ? 'S/I' : formatCLP(item.salePriceNet)}
                    </span>
                    {item.salePriceSource === 'LAST_INVOICE' && (
                      <span
                        className="ml-1.5 inline-flex rounded border border-amber-500/30 bg-amber-500/10 px-1 py-px align-middle text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300"
                        title="Precio de respaldo: última factura electrónica neta"
                      >
                        Últ. fact.
                      </span>
                    )}
                  </td>
                  <td
                    className={cn(
                      'whitespace-nowrap px-3 py-2 text-right tabular-nums font-semibold',
                      currentUtility === null
                        ? 'text-theme-text-muted'
                        : currentUtility < 0
                          ? 'text-red-700 dark:text-red-300'
                          : 'text-theme-text',
                    )}
                    title={currentUtility === null ? (invalidCostTitle ?? 'Sin precio de venta vigente') : undefined}
                  >
                    {currentUtility === null ? '—' : formatCLP(currentUtility)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                    {currentMargin === null ? (
                      <span className="text-theme-text-muted" title={invalidCostTitle ?? 'Sin precio de venta vigente'}>—</span>
                    ) : (
                      <span
                        className={cn(
                          'inline-flex min-w-[58px] justify-center rounded-full border px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums',
                          marginBadgeClass(currentMargin),
                        )}
                        title={invalidCostTitle}
                      >
                        {formatPercent(currentMargin)}
                      </span>
                    )}
                  </td>
                  <td className={cn('whitespace-nowrap px-3 py-2 text-right align-middle', simulatorFirstCellClass)}>
                    <div className="flex flex-col items-end">
                      <input
                        type="text"
                        inputMode="decimal"
                        value={sim?.priceInput ?? ''}
                        onChange={(event) => updateSimulation(item.sku, 'price', event.target.value)}
                        placeholder={pricePlaceholder}
                        disabled={!hasValidCost}
                        title={invalidCostTitle ?? 'Precio neto simulado en CLP'}
                        aria-label={`Nuevo precio neto para ${item.sku}`}
                        aria-invalid={sim?.priceInvalid || undefined}
                        className={cn(
                          inputBaseClass,
                          sim?.priceInvalid
                            ? 'border-red-500/70 focus:border-red-500 focus:ring-red-500/15'
                            : 'border-theme-border',
                        )}
                      />
                      {isSimulated && sim && sim.grossPrice !== null && (
                        <span className="mt-0.5 text-[9.5px] font-medium tabular-nums text-sky-700 dark:text-sky-300">
                          c/IVA {formatCLP(sim.grossPrice)}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={cn('whitespace-nowrap px-3 py-2 text-right', simulatorCellClass)}>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={sim?.marginInput ?? ''}
                      onChange={(event) => updateSimulation(item.sku, 'margin', event.target.value)}
                      placeholder={marginPlaceholder}
                      disabled={!hasValidCost}
                      title={invalidCostTitle ?? 'Margen objetivo sobre precio de venta (%)'}
                      aria-label={`Margen objetivo sobre venta para ${item.sku}`}
                      aria-invalid={sim?.marginInvalid || undefined}
                      className={cn(
                        inputBaseClass,
                        sim?.marginInvalid
                          ? 'border-red-500/70 focus:border-red-500 focus:ring-red-500/15'
                          : 'border-theme-border',
                      )}
                    />
                    <span className="ml-1 text-[10px] text-theme-text-muted">%</span>
                  </td>
                  <td className={cn('whitespace-nowrap px-3 py-2 text-right tabular-nums', simulatorCellClass)}>
                    <div className="flex items-center justify-end gap-1.5">
                      <div className="min-w-[92px] text-right">
                        {sim && !sim.costUnavailable && sim.newUtility !== null ? (
                          <>
                            <div className={cn('font-semibold', sim.newUtility < 0 ? 'text-red-700 dark:text-red-300' : 'text-theme-text')}>
                              {formatCLP(sim.newUtility)}
                            </div>
                            {sim.deltaUtility !== null && (
                              <div className={cn('text-[10px] font-semibold', deltaClass(sim.deltaUtility))}>
                                {formatSignedCLP(sim.deltaUtility)}
                              </div>
                            )}
                          </>
                        ) : (
                          <span
                            className="text-theme-text-muted"
                            title={sim?.costUnavailable
                              ? (invalidCostTitle ?? NO_VALID_COST_TOOLTIP)
                              : sim
                                ? 'Ingresa un precio o margen válido'
                                : 'Sin simulación'}
                          >
                            —
                          </span>
                        )}
                      </div>
                      {isSimulated ? (
                        <button
                          type="button"
                          onClick={() => clearRowSimulation(item.sku)}
                          aria-label={`Limpiar simulación de ${item.sku}`}
                          title="Limpiar simulación"
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-theme-border bg-theme-surface/80 text-[12px] font-semibold text-theme-text-muted transition-colors hover:bg-theme-text/5 hover:text-theme-text"
                        >
                          ↺
                        </button>
                      ) : (
                        <span className="inline-flex h-6 w-6 shrink-0" aria-hidden="true" />
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {publishModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="utility-publish-title"
        >
          <div className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface shadow-xl">
            <div className="border-b border-theme-border px-4 py-3">
              <h2 id="utility-publish-title" className="text-sm font-bold text-theme-text">
                Confirmar actualización de precios en Bsale
              </h2>
              <p className="mt-1 text-[11px] text-theme-text-muted">
                Lista de precios destino: <span className="font-semibold text-theme-text">{selectedPriceListName}</span>
              </p>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-3">
              <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] font-medium text-amber-800 dark:text-amber-200">
                Esta acción actualizará los precios vigentes directamente en Bsale.
              </div>

              {publishModalError && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{publishModalError}</span>
                </div>
              )}

              <div className="overflow-auto rounded-lg border border-theme-border">
                <table className="w-full min-w-[680px] border-separate border-spacing-0 text-xs">
                  <thead>
                    <tr className="bg-theme-bg/70 text-left text-[10px] uppercase tracking-wider text-theme-text-muted">
                      <th className="border-b border-theme-border px-3 py-2 font-semibold">SKU</th>
                      <th className="border-b border-theme-border px-3 py-2 text-right font-semibold">Actual (Neto / c/IVA)</th>
                      <th className="border-b border-theme-border px-3 py-2 text-right font-semibold">Nuevo (Neto / c/IVA)</th>
                      <th className="border-b border-theme-border px-3 py-2 text-right font-semibold">Var. %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {publishCandidates.map((candidate) => (
                      <tr key={candidate.sku} className="border-b border-theme-border/40 last:border-b-0">
                        <td className="px-3 py-2 font-mono text-[11px] font-semibold text-theme-accent">
                          {candidate.sku}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-theme-text-muted">
                          {candidate.currentNet !== null ? formatCLP(candidate.currentNet) : 'S/I'}
                          {' / '}
                          {candidate.currentGross !== null ? formatCLP(candidate.currentGross) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums font-semibold text-theme-text">
                          {formatCLP(candidate.newNetPrice)}
                          {' / '}
                          {formatCLP(candidate.newGrossPrice)}
                        </td>
                        <td className={cn('whitespace-nowrap px-3 py-2 text-right tabular-nums font-semibold', deltaClass(candidate.variationPct))}>
                          {formatVariationPct(candidate.variationPct)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-theme-border px-4 py-3">
              <button
                type="button"
                onClick={() => {
                  if (!isPublishing) {
                    setPublishModalOpen(false)
                    setPublishModalError(null)
                  }
                }}
                disabled={isPublishing}
                className="h-8 rounded-md border border-theme-border bg-theme-surface px-3 text-xs font-semibold text-theme-text-muted transition-colors hover:bg-theme-text/5 hover:text-theme-text disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={confirmPublishToBsale}
                disabled={isPublishing || publishCandidates.length === 0}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-theme-accent px-3 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isPublishing && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                {isPublishing ? 'Actualizando en Bsale...' : 'Confirmar y actualizar en Bsale'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
