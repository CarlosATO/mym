'use client'

import { useEffect, useState } from 'react'
import { getGrowthTerritory } from '@/app/actions/proveedores/growth-territory'
import type { GrowthComparisonPeriod, GrowthTotalPage } from '@/modules/proveedores/lib/growth-territory'
import { buildProviderCacheKey, type GrowthPrefetchController } from '@/modules/proveedores/lib/growth-prefetch'

type Sort = 'net_desc' | 'net_asc' | 'name_asc' | 'name_desc' | 'units_desc' | 'units_asc'
const money = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 })
const number = new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 })

export function GrowthTotalClientList({ period, supplierId, from, to, search, cacheScope, prefetcher, refreshNonce = 0, onCustomer }: {
  period: GrowthComparisonPeriod; supplierId: string; from: string; to: string; search: string; cacheScope: string
  prefetcher: GrowthPrefetchController; refreshNonce?: number; onCustomer: (key: string) => void
}) {
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<Sort>('net_desc')
  const [query, setQuery] = useState('')
  const [state, setState] = useState<{ key: string; data: GrowthTotalPage | null; error: string | null } | null>(null)
  const key = buildProviderCacheKey({
    cacheScope,
    supplierId: supplierId || 'none',
    periodKey: `${from}~${to}`,
    view: 'distribucion',
    subkey: `total-comparison-page:${period.key}:${page}:${query}:${sort}`,
  })
  const initial = page === 0 && !query && sort === 'net_desc'
  useEffect(() => {
    const timer = setTimeout(() => { setPage(0); setQuery(search.trim()) }, 300)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    if (initial) return
    let cancelled = false
    void prefetcher.fetchWithReuse(key, async () => {
      const response = await getGrowthTerritory({ supplierId, dateFrom: from, dateTo: to, totalComparison: true, totalPage: { period: period.key, page, search: query, sort } })
      if (!response.ok) throw new Error(response.error)
      if (!response.totalPage) throw new Error('Respuesta de página incompleta.')
      return response.totalPage
    }, 'direct').then(({ value }) => { if (!cancelled) setState({ key, data: value, error: null }) })
      .catch((error: unknown) => { if (!cancelled) setState({ key, data: null, error: error instanceof Error ? error.message : 'No se pudo cargar la página.' }) })
    return () => { cancelled = true }
  }, [initial, key, prefetcher, supplierId, from, to, period.key, page, query, sort, refreshNonce])
  const result = initial ? { period: period.key, clients: period.clients, matched: period.matched ?? period.buyers } : state?.key === key ? state.data : null
  const error = !initial && state?.key === key ? state.error : null
  return <div className="mt-2 flex min-h-0 flex-1 flex-col">
    <label className="text-[10px] text-theme-text-muted">Ordenar <select value={sort} onChange={event => { setPage(0); setSort(event.target.value as Sort) }} className="rounded border border-theme-border bg-theme-bg px-1 py-1">
      <option value="net_desc">Venta mayor</option><option value="net_asc">Venta menor</option><option value="name_asc">Nombre A–Z</option><option value="name_desc">Nombre Z–A</option><option value="units_desc">Unidades mayor</option><option value="units_asc">Unidades menor</option>
    </select></label>
    <div className="min-h-0 flex-1 overflow-auto">
      {error ? <p role="alert">{error}</p> : !result ? <p role="status">Cargando compradores…</p> : <table className="w-full text-left text-[10px]">
        <thead className="sticky top-0 bg-theme-surface text-[9px] uppercase text-theme-text-muted"><tr><th className="px-1.5 py-1.5">Cliente</th><th className="px-1.5 py-1.5 text-right">Neto</th><th className="px-1.5 py-1.5 text-right">Unid.</th><th className="px-1.5 py-1.5">Acción</th></tr></thead>
        <tbody className="divide-y divide-theme-border/60">{result.clients.map(client => <tr key={client.buyerKey} className={period.key !== 'firstSemester' && client.isRecent ? 'bg-emerald-500/10' : undefined}>
          <td className="max-w-[150px] truncate px-1.5 py-1.5 font-medium text-theme-text" title={client.name}>{client.name}</td><td className="px-1.5 py-1.5 text-right">{money.format(client.net)}</td><td className="px-1.5 py-1.5 text-right">{number.format(client.units)}</td><td className="px-1.5 py-1.5"><button type="button" onClick={() => onCustomer(client.buyerKey)} className="rounded border border-theme-border px-1.5 py-1">Ver detalle</button></td>
        </tr>)}</tbody>
      </table>}
      {result && !result.clients.length && <p className="p-3 text-center text-theme-text-muted">Sin compradores para esta búsqueda.</p>}
    </div>
    <div className="mt-1 flex items-center gap-2 text-[10px] text-theme-text-muted"><button type="button" disabled={page === 0} onClick={() => setPage(p => p - 1)} className="rounded border border-theme-border px-2 py-1 disabled:opacity-40">Anterior</button><span>Página {page + 1} · {result ? result.matched : '…'} resultados</span><button type="button" disabled={!result || (page + 1) * 50 >= result.matched} onClick={() => setPage(p => p + 1)} className="rounded border border-theme-border px-2 py-1 disabled:opacity-40">Siguiente</button></div>
  </div>
}
