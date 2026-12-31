'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { getStockoutPeriodDetail } from '@/app/actions/proveedores/stockout-period-detail'
import {
  buildProviderCacheKey,
  buildProviderPeriodRangeKey,
  type GrowthPrefetchController,
} from '@/modules/proveedores/lib/growth-prefetch'
import type { StockoutBand } from '@/modules/proveedores/lib/purchases-sales-series'
import type { StockoutPeriodDetail } from '@/modules/proveedores/lib/stockout-period-detail'

const date = (value: string | null) => value ? value.slice(0, 10).split('-').reverse().join('-') : 'Sin evidencia'

function breakTypeLabel(types?: string[]) {
  if (!types?.length) return null
  const hasPhysical = types.includes('PHYSICAL') || types.includes('BOTH')
  const hasCommercial = types.includes('COMMERCIAL') || types.includes('BOTH')
  if (hasPhysical && hasCommercial) return 'Físico y comercial'
  if (hasPhysical) return 'Físico'
  return 'Comercial'
}

export function StockoutPeriodTable({ bands, supplierId, dateFrom, dateTo, sku, cacheScope, prefetcher, refreshNonce = 0 }: {
  bands: StockoutBand[]; supplierId: string; dateFrom: string; dateTo: string; sku: string | null; cacheScope: string
  prefetcher: GrowthPrefetchController; refreshNonce?: number
}) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [generation, setGeneration] = useState(0)
  const [page, setPage] = useState(0)
  const [draftSearch, setDraftSearch] = useState('')
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<'sku' | 'description'>('sku')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  const [state, setState] = useState<{ key: string; data: { items: StockoutPeriodDetail[]; total: number } | null; error: string | null } | null>(null)
  const band = useMemo(
    () => bands.find(item => `${item.startDate}|${item.endDate}` === expanded),
    [bands, expanded],
  )
  const key = band
    ? buildProviderCacheKey({
        cacheScope,
        supplierId: supplierId || 'none',
        periodKey: buildProviderPeriodRangeKey(dateFrom, dateTo),
        view: 'compra-stock',
        subkey: `stockout-period:${generation}:${sku ?? 'ALL'}:${band.startDate}:${band.endDate}:${page}:${search}:${sort}:${direction}`,
      })
    : ''

  useEffect(() => {
    const timer = setTimeout(() => { setPage(0); setSearch(draftSearch.trim()) }, 300)
    return () => clearTimeout(timer)
  }, [draftSearch])

  useEffect(() => {
    const reset = () => { setExpanded(null); setState(null); setGeneration(value => value + 1) }
    window.addEventListener('proveedores:growth-invalidate', reset)
    window.addEventListener('bsale-sync-updated', reset)
    return () => {
      window.removeEventListener('proveedores:growth-invalidate', reset)
      window.removeEventListener('bsale-sync-updated', reset)
    }
  }, [])

  useEffect(() => {
    if (!band || !key) return
    let cancelled = false
    void prefetcher.fetchWithReuse(key, async () => {
      const response = await getStockoutPeriodDetail({ supplierId, from: band.startDate, to: band.endDate, sku: sku ?? undefined, page, search, sort, direction })
      if (!response.ok) throw new Error(response.error)
      return response.data
    }).then(({ value }) => {
      if (!cancelled) setState({ key, data: value, error: null })
    }).catch((error: unknown) => {
      if (!cancelled) setState({ key, data: null, error: error instanceof Error ? error.message : 'No se pudo cargar el detalle.' })
    })
    return () => { cancelled = true }
  }, [key, attempt, prefetcher, supplierId, dateFrom, dateTo, sku, band, page, search, sort, direction, refreshNonce])

  const detail = state?.key === key ? state : null
  return (
    <table className="w-full min-w-[540px] border-collapse text-left text-[11px]">
      <thead className="sticky top-0 z-10 bg-theme-surface text-theme-text-muted shadow-[0_1px_0_0_rgba(148,163,184,0.2)]"><tr>
        {['Inicio', 'Término', 'Días de quiebre', 'Tipo', 'SKU afectados*', 'Detalle'].map(label => <th key={label} scope="col" className="border-b border-r border-theme-border/60 px-2 py-1.5 font-semibold">{label}</th>)}
      </tr></thead>
        <tbody>{bands.map(item => {
          const id = `${item.startDate}|${item.endDate}`
          const open = expanded === id
          return <Fragment key={id}>
            <tr className="cursor-pointer text-theme-text hover:bg-theme-bg/60" onClick={() => { setState(null); setPage(0); setDraftSearch(''); setSearch(''); setExpanded(open ? null : id) }}>
              <td className="border-b border-r border-theme-border/60 px-2 py-1.5">{date(item.startDate)}</td>
              <td className="border-b border-r border-theme-border/60 px-2 py-1.5">{date(item.endDate)}</td>
              <td className="border-b border-r border-theme-border/60 px-2 py-1.5">{item.durationDays}</td>
              <td className="border-b border-r border-theme-border/60 px-2 py-1.5">{breakTypeLabel(item.breakTypes) ?? 'Observado'}</td>
              <td className="border-b border-r border-theme-border/60 px-2 py-1.5">{item.affectedSkusCount}</td>
              <td className="border-b border-theme-border/60 px-2 py-1.5"><button type="button" aria-expanded={open} onClick={event => { event.stopPropagation(); setState(null); setPage(0); setDraftSearch(''); setSearch(''); setExpanded(open ? null : id) }} className="font-semibold text-theme-accent">{open ? 'Cerrar' : 'Ver productos'}</button></td>
            </tr>
            {open && <tr><td colSpan={6} className="border-b border-theme-border bg-theme-bg/30 p-2">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <label>Buscar SKU o descripción <input type="search" maxLength={100} value={draftSearch} onChange={event => setDraftSearch(event.target.value)} className="rounded border border-theme-border bg-theme-surface px-2 py-1" /></label>
                <label>Orden <select value={sort} onChange={event => { setPage(0); setSort(event.target.value as 'sku' | 'description') }} className="rounded border border-theme-border bg-theme-surface px-2 py-1"><option value="sku">SKU</option><option value="description">Descripción</option></select></label>
                <button type="button" onClick={() => { setPage(0); setDirection(value => value === 'asc' ? 'desc' : 'asc') }} className="rounded border border-theme-border px-2 py-1">{direction === 'asc' ? 'Ascendente' : 'Descendente'}</button>
              </div>
              {!detail ? <p role="status">Cargando productos…</p> : detail.error ? <p role="alert">{detail.error} <button type="button" className="font-semibold text-theme-accent" onClick={() => { setState(null); setAttempt(v => v + 1) }}>Reintentar</button></p> : !detail.data?.items.length ? <p>Sin información de productos para esta búsqueda y página.</p> : <>
                <p className="mb-2 text-theme-text-muted">Fechas extremas acotadas al período; pueden existir interrupciones entre ellas. Última evidencia: término real del intervalo, incluso posterior al corte. Cobertura: resumen histórico, no necesariamente continuo ni limitado a este período. Stock actual de oficina 1.</p>
                <div className="overflow-x-auto"><table className="w-full min-w-[900px] border-collapse text-left">
                  <thead><tr>{['SKU', 'Descripción', 'Inicio', 'Término', 'Días observados', 'Stock actual', 'Última evidencia', 'Cobertura disponible'].map(label => <th key={label} scope="col" className="border border-theme-border px-2 py-1">{label}</th>)}</tr></thead>
                  <tbody>{detail.data.items.map(product => <tr key={product.sku}>
                    <td className="border border-theme-border/60 px-2 py-1 font-mono">{product.sku}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{product.description}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{date(product.start_date)}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{date(product.end_date)}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{product.observed_days}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{product.stock_available ?? 'Sin evidencia'}{product.stock_synced_at && <span className="block text-theme-text-muted">Actualizado: {date(product.stock_synced_at)}</span>}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{date(product.last_evidence_date)} · {product.evidence_levels.join(', ')}{product.break_types?.length ? ` · ${breakTypeLabel(product.break_types)}` : ''}</td>
                    <td className="border border-theme-border/60 px-2 py-1">{product.snapshots_from || product.coverage_to ? `Primera snapshot: ${date(product.snapshots_from)} · Último registro: ${date(product.coverage_to)}` : 'Sin evidencia'}{product.observed_days_count !== null && <span className="block text-theme-text-muted">Observados: {product.observed_days_count} · Desconocidos: {product.unknown_days_count ?? 'Sin dato'}</span>}</td>
                  </tr>)}</tbody>
                </table></div>
              </>}
              {detail?.data && <div className="mt-2 flex items-center gap-2"><button type="button" disabled={page === 0} onClick={() => setPage(p => p - 1)} className="rounded border border-theme-border px-2 py-1 disabled:opacity-40">Anterior</button><span>Página {page + 1} · {detail.data.total} resultados</span><button type="button" disabled={(page + 1) * 50 >= detail.data.total} onClick={() => setPage(p => p + 1)} className="rounded border border-theme-border px-2 py-1 disabled:opacity-40">Siguiente</button></div>}
            </td></tr>}
          </Fragment>
        })}</tbody>
    </table>
  )
}
