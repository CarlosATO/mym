'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowDownUp, ArrowUpDown, LoaderCircle, Lock, MapPin, Search, Users } from 'lucide-react'
import { getSupplierZonedSales } from '@/app/actions/proveedores/zoned-sales'
import { cn } from '@/lib/utils'
import {
  buildProviderCacheKey,
  buildProviderPeriodRangeKey,
  type GrowthPrefetchController,
} from '@/modules/proveedores/lib/growth-prefetch'
import {
  ZONE_ORDER,
  type CommercialZone,
  type ZonedSkuRow,
  type ZonedSupplierSalesResult,
} from '@/modules/proveedores/lib/territorial-sales'

interface ZonedSalesPanelProps {
  supplierId: string
  supplierName: string | null
  dateFrom: string
  dateTo: string
  canViewSales: boolean
  isVisible?: boolean
  cacheScope: string
  prefetcher: GrowthPrefetchController
  refreshNonce?: number
}

type MetricMode = 'amount' | 'units'
type SortKey = 'sku' | 'description' | CommercialZone | 'total'

const clpFormatter = new Intl.NumberFormat('es-CL', {
  style: 'currency',
  currency: 'CLP',
  maximumFractionDigits: 0,
})

const unitFormatter = new Intl.NumberFormat('es-CL', {
  maximumFractionDigits: 2,
})

function formatCurrency(value: number): string {
  return clpFormatter.format(Math.round(value))
}

function formatUnits(value: number): string {
  return unitFormatter.format(value)
}

function getSkuMetricValue(row: ZonedSkuRow, key: CommercialZone | 'total', mode: MetricMode): number {
  if (key === 'total') {
    return mode === 'amount' ? row.totalNetSales : row.totalUnits
  }
  return mode === 'amount' ? row.byZone[key].netSales : row.byZone[key].units
}

export function ZonedSalesPanel({
  supplierId,
  supplierName,
  dateFrom,
  dateTo,
  canViewSales,
  isVisible = true,
  cacheScope,
  prefetcher,
  refreshNonce = 0,
}: ZonedSalesPanelProps) {
  const [resultState, setResultState] = useState<{
    key: string
    supplierId: string
    data: ZonedSupplierSalesResult | null
    error: string | null
  } | null>(null)
  const [metricMode, setMetricMode] = useState<MetricMode>('amount')
  const [search, setSearch] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('total')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const requestSeq = useRef(0)

  const queryKey = canViewSales && supplierId && dateFrom && dateTo
    ? buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey: buildProviderPeriodRangeKey(dateFrom, dateTo),
        view: 'ventas-zonificadas',
        subkey: 'zoned-sales',
      })
    : null
  const cached = queryKey ? prefetcher.getCached<ZonedSupplierSalesResult>(queryKey) : undefined
  const currentData = queryKey
    ? (resultState?.key === queryKey ? resultState.data : null) ?? cached ?? null
    : null
  const previousData =
    resultState?.supplierId === supplierId ? resultState?.data ?? null : null
  const data = queryKey ? currentData ?? previousData : null
  const loading = Boolean(
    queryKey &&
      isVisible &&
      !data &&
      resultState?.key !== queryKey &&
      cached === undefined,
  )
  const error = queryKey && resultState?.key === queryKey ? resultState.error : null

  useEffect(() => {
    if (!queryKey || !isVisible) return
    let cancelled = false
    const seq = ++requestSeq.current

    void prefetcher
      .fetchWithReuse(
        queryKey,
        async () => {
          const res = await getSupplierZonedSales({ supplierId, dateFrom, dateTo })
          if (!res.ok) throw new Error(res.error)
          return res.data
        },
        'direct',
      )
      .then(({ value }) => {
        if (cancelled || seq !== requestSeq.current) return
        setResultState({ key: queryKey, supplierId, data: value, error: null })
      })
      .catch((err) => {
        if (cancelled || seq !== requestSeq.current) return
        setResultState({
          key: queryKey,
          supplierId,
          data: null,
          error: err instanceof Error ? err.message : 'No se pudieron cargar las ventas zonificadas.',
        })
      })
    return () => {
      cancelled = true
    }
  }, [queryKey, supplierId, dateFrom, dateTo, isVisible, prefetcher, refreshNonce])

  function handleSort(nextKey: SortKey) {
    if (sortKey === nextKey) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(nextKey)
      setSortDir(nextKey === 'sku' || nextKey === 'description' ? 'asc' : 'desc')
    }
  }

  const filteredAndSortedSkus = useMemo(() => {
    if (!data) return []
    const needle = search.trim().toLowerCase()
    const filtered = needle
      ? data.skus.filter(
          (row) =>
            row.sku.toLowerCase().includes(needle) ||
            row.description.toLowerCase().includes(needle)
        )
      : data.skus

    const sorted = [...filtered].sort((a, b) => {
      let cmp = 0
      if (sortKey === 'sku') {
        cmp = a.sku.localeCompare(b.sku, 'es')
      } else if (sortKey === 'description') {
        cmp = a.description.localeCompare(b.description, 'es')
      } else {
        cmp = getSkuMetricValue(a, sortKey, metricMode) - getSkuMetricValue(b, sortKey, metricMode)
      }
      return sortDir === 'asc' ? cmp : -cmp
    })

    return sorted
  }, [data, search, sortKey, sortDir, metricMode])

  if (!canViewSales) {
    return (
      <section className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-5 text-xs text-amber-800 dark:text-amber-200">
        <div className="flex items-start gap-2.5">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-semibold">Acceso restringido a información de ventas</p>
            <p className="opacity-85">
              Su rol actual permite consultar el maestro de proveedores, pero no cuenta con permisos comerciales vigentes para visualizar ventas zonificadas.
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
          <MapPin className="h-4 w-4 shrink-0" />
          <span>Seleccione un proveedor y período para consultar sus ventas zonificadas (Norte, Sur, Gerencia y Sin clasificar).</span>
        </div>
      </section>
    )
  }

  if (loading) {
    return (
      <section className="rounded-xl border border-theme-border bg-theme-surface/60 p-8">
        <div className="flex items-center justify-center gap-2 text-xs font-medium text-theme-text-muted">
          <LoaderCircle className="h-4 w-4 animate-spin" />
          <span>Calculando ventas zonificadas para {supplierName ?? 'el proveedor'}...</span>
        </div>
      </section>
    )
  }

  if (error) {
    return (
      <section className="rounded-xl border border-red-500/30 bg-red-500/10 p-5 text-xs text-red-700 dark:text-red-300">
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">No se pudo cargar Ventas zonificadas</p>
            <p className="mt-0.5 opacity-90">{error}</p>
          </div>
        </div>
      </section>
    )
  }

  if (!data) return null

  const zoneAccent: Record<CommercialZone, string> = {
    NORTE: 'border-sky-500/30 bg-sky-500/5',
    SUR: 'border-emerald-500/30 bg-emerald-500/5',
    GERENCIA: 'border-violet-500/30 bg-violet-500/5',
    SIN_CLASIFICAR: 'border-amber-500/30 bg-amber-500/5',
  }

  return (
    <div className="flex flex-1 flex-col gap-3 min-h-0">
      {/* Tarjetas por zona */}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {data.zones.map((z) => (
          <div
            key={z.zone}
            className={cn(
              'rounded-xl border p-3.5 transition-colors',
              zoneAccent[z.zone]
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-theme-text-muted">
                {z.label}
              </span>
              <span className="rounded-md bg-theme-surface/80 px-1.5 py-0.5 text-[10px] font-semibold text-theme-text">
                {z.sharePct.toFixed(1)}%
              </span>
            </div>
            <p className="mt-1.5 text-lg font-bold tracking-tight text-theme-text tabular-nums">
              {formatCurrency(z.netSales)}
            </p>
            <div className="mt-2 flex items-center justify-between text-[11px] text-theme-text-muted">
              <span className="tabular-nums">{formatUnits(z.units)} u.</span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <Users className="h-3 w-3" />
                {z.uniqueClients} {z.uniqueClients === 1 ? 'cliente' : 'clientes'}
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* Aviso explícito si hay ventas sin clasificar */}
      {data.unclassifiedCommunes.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-[11px] text-amber-800 dark:text-amber-200">
          <span>
            <strong className="font-semibold">Ventas sin clasificar incluidas en el total:</strong>{' '}
            {data.unclassifiedCommunes.join(', ')}.
          </span>
        </div>
      )}
      {data.uncertainCreditNoteLines > 0 && (
        <p className="text-[10px] text-theme-text-muted">
          Unidades comerciales pendientes de conciliación completa: {formatUnits(data.uncertainCreditNoteLines)} líneas NC sin referencia suficiente.
        </p>
      )}

      {/* Barra de controles de tabla */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-theme-border bg-theme-surface/75 px-3.5 py-2.5">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-theme-text-muted" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por SKU o descripción..."
            className="h-8 w-full rounded-lg border border-theme-border bg-theme-bg/70 pl-8 pr-3 text-xs text-theme-text placeholder:text-theme-text-muted/60 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="text-[11px] text-theme-text-muted tabular-nums">
            Total período:{' '}
            <strong className="text-theme-text">{formatCurrency(data.totalNetSales)}</strong>
            {' · '}
            <strong className="text-theme-text">{formatUnits(data.totalUnits)} u.</strong>
            {' · '}
            <span>{data.totalUniqueClients} clientes únicos</span>
          </div>

          <div
            className="inline-flex rounded-lg border border-theme-border bg-theme-bg/60 p-0.5"
            role="group"
            aria-label="Modo de visualización"
          >
            {(
              [
                ['amount', 'Pesos ($)'],
                ['units', 'Unidades'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                aria-pressed={metricMode === mode}
                onClick={() => setMetricMode(mode)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors',
                  metricMode === mode
                    ? 'bg-theme-accent text-white shadow-sm'
                    : 'text-theme-text-muted hover:text-theme-text'
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Tabla por SKU y zona */}
      <div className="flex-1 overflow-x-auto rounded-xl border border-theme-border bg-theme-surface/75">
        <table className="w-full min-w-[780px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-theme-border bg-theme-bg/50 text-[10.5px] font-bold uppercase tracking-wider text-theme-text-muted">
              {(
                [
                  ['sku', 'SKU', 'text-left'],
                  ['description', 'Descripción', 'text-left'],
                  ['NORTE', 'Norte', 'text-right'],
                  ['SUR', 'Sur', 'text-right'],
                  ['GERENCIA', 'Gerencia', 'text-right'],
                  ['SIN_CLASIFICAR', 'Sin clasificar', 'text-right'],
                  ['total', 'Total', 'text-right'],
                ] as const
              ).map(([key, label, align]) => {
                const active = sortKey === key
                return (
                  <th key={key} className={cn('px-3 py-2.5 whitespace-nowrap', align)}>
                    <button
                      type="button"
                      onClick={() => handleSort(key)}
                      className={cn(
                        'inline-flex items-center gap-1 hover:text-theme-text',
                        align === 'text-right' && 'flex-row-reverse'
                      )}
                    >
                      <span>{label}</span>
                      {active ? (
                        <ArrowDownUp className="h-3 w-3 text-sky-600 dark:text-sky-400" />
                      ) : (
                        <ArrowUpDown className="h-3 w-3 opacity-40" />
                      )}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-theme-border/60">
            {filteredAndSortedSkus.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-xs text-theme-text-muted">
                  {data.skus.length === 0
                    ? 'No se registran ventas formalizadas para este proveedor en el período seleccionado.'
                    : 'No hay productos que coincidan con la búsqueda.'}
                </td>
              </tr>
            ) : (
              filteredAndSortedSkus.map((row) => (
                <tr key={row.sku} className="hover:bg-theme-text/[0.03]">
                  <td className="px-3 py-2 font-mono text-[11px] font-semibold text-theme-text whitespace-nowrap">
                    {row.sku}
                  </td>
                  <td className="px-3 py-2 text-theme-text max-w-[320px] truncate" title={row.description}>
                    {row.description}
                  </td>
                  {ZONE_ORDER.map((zone) => {
                    const val = getSkuMetricValue(row, zone, metricMode)
                    return (
                      <td
                        key={zone}
                        className={cn(
                          'px-3 py-2 text-right tabular-nums whitespace-nowrap',
                          val === 0 ? 'text-theme-text-muted/45' : 'text-theme-text'
                        )}
                      >
                        {metricMode === 'amount' ? formatCurrency(val) : formatUnits(val)}
                      </td>
                    )
                  })}
                  <td className="px-3 py-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                    {metricMode === 'amount'
                      ? formatCurrency(row.totalNetSales)
                      : formatUnits(row.totalUnits)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
          {data.skus.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-theme-border bg-theme-bg/60 text-xs font-bold text-theme-text">
                <td className="px-3 py-2.5" colSpan={2}>
                  Total general ({data.skus.length} SKUs)
                </td>
                {data.zones.map((z) => (
                  <td key={z.zone} className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                    {metricMode === 'amount' ? formatCurrency(z.netSales) : formatUnits(z.units)}
                  </td>
                ))}
                <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                  {metricMode === 'amount'
                    ? formatCurrency(data.totalNetSales)
                    : formatUnits(data.totalUnits)}
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  )
}
