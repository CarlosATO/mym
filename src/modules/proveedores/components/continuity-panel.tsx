'use client'

import { useEffect, useRef, useState } from 'react'
import { AlertCircle, LoaderCircle, PackageCheck } from 'lucide-react'
import { getGrowthTerritory } from '@/app/actions/proveedores/growth-territory'
import { getSupplierContinuity } from '@/app/actions/proveedores/continuity'
import type { SupplierContinuityResult, SupplierContinuityStatus } from '@/modules/proveedores/lib/supplier-continuity'
import {
  buildProviderCacheKey,
  buildProviderPeriodRangeKey,
  type GrowthPrefetchController,
} from '@/modules/proveedores/lib/growth-prefetch'
import { cn } from '@/lib/utils'

const number = new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 })
const inventoryDate = new Intl.DateTimeFormat('es-CL', { dateStyle: 'short', timeStyle: 'short' })
const statusLabel: Record<SupplierContinuityStatus, string> = { AVAILABLE: 'Disponible', NO_STOCK: 'Sin stock', UNKNOWN: 'Sin información' }

type ContinuityPanelProps = {
  supplierId: string
  dateFrom: string
  dateTo: string
  canViewSales: boolean
  isVisible?: boolean
  cacheScope: string
  prefetcher: GrowthPrefetchController
  refreshNonce?: number
}

function percentage(value: number, total: number): number {
  return total ? (value / total) * 100 : 0
}

export function ContinuityPanel({
  supplierId,
  dateFrom,
  dateTo,
  canViewSales,
  isVisible = true,
  cacheScope,
  prefetcher,
  refreshNonce = 0,
}: ContinuityPanelProps) {
  const [state, setState] = useState<{ key: string; supplierId: string; data: SupplierContinuityResult | null; error: string | null } | null>(null)
  const [selectedStatus, setSelectedStatus] = useState<SupplierContinuityStatus | null>(null)
  const requestSeq = useRef(0)
  const key = canViewSales && supplierId ? `${supplierId}|${dateFrom}|${dateTo}` : ''
  const periodKey = buildProviderPeriodRangeKey(dateFrom, dateTo)
  const overviewCacheKey = key
    ? buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey,
        view: 'comercial',
        subkey: 'growth-overview',
      })
    : ''
  const continuityCacheKey = key
    ? buildProviderCacheKey({
        cacheScope,
        supplierId,
        periodKey,
        view: 'inventario-quiebres',
        subkey: 'supplier-continuity',
      })
    : ''
  const cachedContinuity = continuityCacheKey
    ? prefetcher.getCached<SupplierContinuityResult>(continuityCacheKey)
    : undefined
  const currentData = state?.key === key ? state.data : cachedContinuity ?? null
  const previousData =
    state?.supplierId === supplierId ? state.data : null
  const data = currentData ?? previousData
  const loading = Boolean(
    key &&
      isVisible &&
      !data &&
      state?.key !== key &&
      cachedContinuity === undefined,
  )
  const error = state?.key === key ? state.error : null

  useEffect(() => {
    if (!key || !overviewCacheKey || !continuityCacheKey || !isVisible) return
    const sequence = ++requestSeq.current
    let cancelled = false

    void prefetcher
      .fetchWithReuse(
        overviewCacheKey,
        async () => {
          const salesResponse = await getGrowthTerritory({ supplierId, dateFrom, dateTo })
          if (!salesResponse.ok) throw new Error(salesResponse.error)
          return salesResponse.data
        },
        'direct',
      )
      .then(({ value: salesData }) => {
        if (cancelled || sequence !== requestSeq.current) return
        return prefetcher
          .fetchWithReuse(
            continuityCacheKey,
            async () => {
              const continuityResponse = await getSupplierContinuity({
                supplierId,
                commercialSkus: salesData.AMBOS.skuCodes,
              })
              if (!continuityResponse.ok) throw new Error(continuityResponse.error)
              return continuityResponse.data
            },
            'direct',
          )
          .then(({ value: continuityData }) => {
            if (cancelled || sequence !== requestSeq.current) return
            setState({ key, supplierId, data: continuityData, error: null })
          })
      })
      .catch((error: unknown) => {
        if (!cancelled && sequence === requestSeq.current) {
          setState({
            key,
            supplierId,
            data: null,
            error: error instanceof Error ? error.message : 'No se pudo consultar la continuidad de abastecimiento.',
          })
        }
      })

    return () => { cancelled = true }
  }, [key, supplierId, dateFrom, dateTo, isVisible, overviewCacheKey, continuityCacheKey, cacheScope, prefetcher, refreshNonce])

  if (!canViewSales) {
    return (
      <section className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-5 text-xs text-amber-800 dark:text-amber-200">
        <div className="flex items-start gap-2.5">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">Acceso restringido a información comercial</p>
            <p className="mt-1 opacity-85">Se requiere permiso comercial para definir los SKU comercializados del período.</p>
          </div>
        </div>
      </section>
    )
  }

  if (!supplierId) {
    return (
      <section className="rounded-xl border border-dashed border-theme-border bg-theme-surface/50 p-6 text-xs text-theme-text-muted">
        <div className="flex items-center gap-2.5"><PackageCheck className="h-4 w-4" />Seleccione un proveedor y período para consultar su continuidad de abastecimiento.</div>
      </section>
    )
  }

  if (loading) {
    return (
      <section className="rounded-xl border border-theme-border bg-theme-surface/60 p-8">
        <div className="flex items-center justify-center gap-2 text-xs font-medium text-theme-text-muted"><LoaderCircle className="h-4 w-4 animate-spin" />Calculando disponibilidad de los SKU comercializados…</div>
      </section>
    )
  }

  if (error) {
    return (
      <section className="rounded-xl border border-red-500/30 bg-red-500/10 p-5 text-xs text-red-700 dark:text-red-300">
        <div className="flex items-start gap-2.5"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><div><p className="font-semibold">No se pudo cargar Inventario y quiebres</p><p className="mt-1 opacity-90">{error}</p></div></div>
      </section>
    )
  }

  if (!data) return null

  const total = data.commercializedSkus
  const availablePct = percentage(data.availableSkus, total)
  const noStockPct = percentage(data.noStockSkus, total)
  const unknownPct = percentage(data.unknownInventorySkus, total)
  const distribution = [
    { label: 'Disponible', status: 'AVAILABLE' as const, value: data.availableSkus, pct: availablePct, color: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-300' },
    { label: 'Sin stock', status: 'NO_STOCK' as const, value: data.noStockSkus, pct: noStockPct, color: 'bg-amber-400', text: 'text-amber-700 dark:text-amber-300' },
    { label: 'Sin información', status: 'UNKNOWN' as const, value: data.unknownInventorySkus, pct: unknownPct, color: 'bg-slate-400', text: 'text-slate-600 dark:text-slate-300' },
  ]
  const selectedProducts = selectedStatus ? data.products.filter((product) => product.status === selectedStatus) : []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="rounded-xl border border-theme-border bg-theme-surface/75 px-3.5 py-3">
        <div className="flex items-start justify-between gap-3">
          <div><h1 className="text-sm font-bold text-theme-text">Inventario y quiebres</h1><p className="mt-0.5 text-[11px] text-theme-text-muted">Disponibilidad actual de SKU comercializados en el período seleccionado</p></div>
          <PackageCheck className="h-4 w-4 shrink-0 text-theme-text-muted" />
        </div>
      </div>

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,43fr)_minmax(0,57fr)]">
        <section className="rounded-xl border border-theme-border bg-theme-surface/75 p-4">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">Disponibilidad</p>
          <p className="mt-2 text-5xl font-bold tracking-tight text-theme-text">{data.availabilityPct == null ? '—' : `${number.format(data.availabilityPct)}%`}</p>
          <p className="mt-1 text-xs text-theme-text-muted">{number.format(data.availableSkus)} de {number.format(total)} SKU disponibles</p>
          <div className="mt-5 grid grid-cols-2 gap-2">
            {distribution.map((item) => <button key={item.label} type="button" onClick={() => setSelectedStatus(selectedStatus === item.status ? null : item.status)} className={cn('rounded-lg border px-3 py-2 text-left transition-colors', selectedStatus === item.status ? 'border-theme-border-accent bg-theme-accent/10' : 'border-theme-border bg-theme-bg/45 hover:bg-theme-bg')}><p className={cn('text-lg font-bold tabular-nums', item.text)}>{number.format(item.value)}</p><p className="text-[10px] text-theme-text-muted">{item.label}</p></button>)}
          </div>
          <p className="mt-4 text-[10px] leading-relaxed text-theme-text-muted">Inventario centralizado e independiente de la zona comercial. La disponibilidad refleja el snapshot actual; no representa continuidad histórica ni días de cobertura.</p>
          <p className="mt-2 text-[10px] text-theme-text-muted">Actualización de inventario: <strong className="font-semibold text-theme-text">{data.inventoryUpdatedAt ? inventoryDate.format(new Date(data.inventoryUpdatedAt)) : 'Sin información'}</strong></p>
        </section>

        <section className="rounded-xl border border-theme-border bg-theme-surface/75 p-4">
          <div className="flex items-end justify-between gap-3"><div><h2 className="text-sm font-bold text-theme-text">Distribución de disponibilidad</h2><p className="mt-0.5 text-[11px] text-theme-text-muted">Clasificación del catálogo comercializado</p></div><span className="text-[11px] font-semibold tabular-nums text-theme-text-muted">{number.format(total)} SKU</span></div>
          <div className="mt-8 flex h-10 w-full overflow-hidden rounded-lg bg-theme-border/50" role="group" aria-label="Categorías de disponibilidad">
            {distribution.map((item) => <button key={item.label} type="button" title={`${item.label}: ${number.format(item.value)} · ${number.format(item.pct)}%`} onClick={() => setSelectedStatus(selectedStatus === item.status ? null : item.status)} className={cn(item.color, 'h-full min-w-0 transition-[width] hover:brightness-95 focus:outline-none focus:ring-2 focus:ring-theme-accent focus:ring-inset', selectedStatus && selectedStatus !== item.status && 'opacity-35')} style={{ width: `${item.pct}%` }} aria-label={`${item.label}: ${number.format(item.value)} SKU, ${number.format(item.pct)}%`} />)}
          </div>
          <div className="mt-6 space-y-3">
            {distribution.map((item) => <button key={item.label} type="button" onClick={() => setSelectedStatus(selectedStatus === item.status ? null : item.status)} className={cn('flex w-full items-center justify-between gap-3 rounded-md px-2 py-1 text-left text-sm transition-colors hover:bg-theme-bg', selectedStatus === item.status && 'bg-theme-bg')}><div className="flex min-w-0 items-center gap-2"><i className={cn('h-3 w-3 shrink-0 rounded-full', item.color)} /><span className="truncate text-theme-text-muted">{item.label}</span></div><span className="shrink-0 font-semibold tabular-nums text-theme-text">{number.format(item.value)} · {number.format(item.pct)}%</span></button>)}
          </div>
          {selectedStatus && <div className="mt-5 border-t border-theme-border pt-3"><div className="flex items-center justify-between gap-3"><h3 className="text-xs font-bold text-theme-text">{statusLabel[selectedStatus]} · {number.format(selectedProducts.length)} SKU</h3><button type="button" onClick={() => setSelectedStatus(null)} className="text-[10px] font-semibold text-theme-text-muted hover:text-theme-text">Limpiar</button></div><div className="mt-2 max-h-52 overflow-auto rounded-md border border-theme-border"><table className="w-full text-left text-[11px]"><thead className="sticky top-0 bg-theme-bg text-[10px] uppercase tracking-wide text-theme-text-muted"><tr><th className="px-2 py-1.5">SKU</th><th className="px-2 py-1.5">Producto</th><th className="px-2 py-1.5 text-right">Disponible</th></tr></thead><tbody className="divide-y divide-theme-border/60">{selectedProducts.map((product) => <tr key={product.sku}><td className="px-2 py-1.5 font-mono font-semibold text-theme-text">{product.sku}</td><td className="max-w-[220px] truncate px-2 py-1.5 text-theme-text-muted" title={product.description ?? undefined}>{product.description ?? 'Sin descripción'}</td><td className="px-2 py-1.5 text-right font-semibold tabular-nums text-theme-text">{product.quantityAvailable == null ? 'Sin dato' : number.format(product.quantityAvailable)}</td></tr>)}</tbody></table></div></div>}
        </section>
      </div>
    </div>
  )
}
