'use client'

import { ArrowDown, ArrowUp, Search, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  filterAndSortProductRanking,
  type ProductRankingItem,
  type ProductRankingSortKey,
  type SortDirection,
} from '@/modules/proveedores/lib/product-ranking'

interface ProductRankingCardProps {
  items: ProductRankingItem[]
  loading: boolean
  error: string | null
  selectedSku: string | null
  onSelectSku: (sku: string | null) => void
  onHoverSku?: (sku: string) => void
  onLeaveSku?: () => void
  rangeLabel?: string
}

const money = new Intl.NumberFormat('es-CL', {
  style: 'currency',
  currency: 'CLP',
  maximumFractionDigits: 0,
})

const num = new Intl.NumberFormat('es-CL', {
  maximumFractionDigits: 0,
})

const COLUMNS: ReadonlyArray<{
  key: ProductRankingSortKey
  label: string
  align: 'left' | 'right'
}> = [
  { key: 'sku', label: 'SKU', align: 'left' },
  { key: 'description', label: 'Descripción', align: 'left' },
  { key: 'unitsSold', label: 'Und.', align: 'right' },
  { key: 'salesNet', label: 'Ventas', align: 'right' },
  { key: 'profitNet', label: 'Utilidad', align: 'right' },
  { key: 'marginPct', label: 'Margen', align: 'right' },
  { key: 'stockAvailable', label: 'Stock', align: 'right' },
  { key: 'stockoutDays', label: 'Quiebre', align: 'right' },
]

export function ProductRankingCard({
  items,
  loading,
  error,
  selectedSku,
  onSelectSku,
  onHoverSku,
  onLeaveSku,
  rangeLabel,
}: ProductRankingCardProps) {
  const [search, setSearch] = useState('')
  const [sortKey, setSortKey] = useState<ProductRankingSortKey>('salesNet')
  const [direction, setDirection] = useState<SortDirection>('desc')

  const sortedItems = useMemo(
    () => filterAndSortProductRanking(items, search, sortKey, direction),
    [items, search, sortKey, direction]
  )

  function handleSort(nextKey: ProductRankingSortKey) {
    if (sortKey === nextKey) {
      setDirection((prev) => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(nextKey)
      setDirection(nextKey === 'sku' || nextKey === 'description' ? 'asc' : 'desc')
    }
  }

  return (
    <section className="flex h-[380px] flex-col rounded-xl border border-theme-border bg-theme-surface/90 p-3 xl:h-[400px]">
      {/* Cabecera */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border/60 pb-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-bold tracking-tight text-theme-text">
            Desempeño por producto
          </h2>
          <span className="rounded bg-theme-bg/70 px-1.5 py-0.5 text-[10px] font-semibold text-theme-text-muted">
            {sortedItems.length}
          </span>
          {rangeLabel && (
            <span className="text-[10px] text-theme-text-muted">
              Ventana base {rangeLabel}
            </span>
          )}
        </div>

        {selectedSku && (
          <button
            type="button"
            onClick={() => onSelectSku(null)}
            className="inline-flex items-center gap-1 rounded-md border border-theme-border bg-theme-bg/70 px-2 py-0.5 text-[10.5px] font-semibold text-theme-text hover:border-theme-accent/60 hover:text-theme-accent"
          >
            <X className="h-3 w-3" />
            <span>Ver consolidado</span>
          </button>
        )}
      </div>

      {/* Buscador */}
      <div className="relative mt-2">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-theme-text-muted" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por SKU o descripción..."
          className="h-7 w-full rounded-md border border-theme-border bg-theme-bg/70 pl-8 pr-2.5 text-[11px] text-theme-text placeholder:text-theme-text-muted/70 focus:border-theme-accent focus:outline-none"
        />
      </div>

      {/* Tabla con encabezado fijo y scroll interno */}
      <div className="mt-2 min-h-0 flex-1 overflow-auto rounded-lg border border-theme-border/60">
        {loading ? (
          <div className="flex h-40 items-center justify-center text-xs text-theme-text-muted">
            Cargando ranking de productos…
          </div>
        ) : error ? (
          <div className="flex h-40 items-center justify-center px-3 text-center text-xs text-red-500">
            {error}
          </div>
        ) : sortedItems.length === 0 ? (
          <div className="flex h-40 items-center justify-center px-3 text-center text-xs text-theme-text-muted">
            {items.length === 0
              ? 'Sin productos activos para este proveedor.'
              : 'Sin coincidencias para la búsqueda.'}
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-[11px]">
            <thead className="sticky top-0 z-10 bg-theme-surface shadow-[0_1px_0_0_rgba(148,163,184,0.2)]">
              <tr>
                {COLUMNS.map((col) => {
                  const isActive = sortKey === col.key
                  return (
                    <th
                      key={col.key}
                      className={cn(
                        'whitespace-nowrap px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted select-none',
                        col.align === 'right' ? 'text-right' : 'text-left'
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort(col.key)}
                        className={cn(
                          'inline-flex items-center gap-0.5 hover:text-theme-text',
                          col.align === 'right' && 'flex-row-reverse'
                        )}
                      >
                        <span>{col.label}</span>
                        {isActive &&
                          (direction === 'desc' ? (
                            <ArrowDown className="h-2.5 w-2.5 text-theme-accent" />
                          ) : (
                            <ArrowUp className="h-2.5 w-2.5 text-theme-accent" />
                          ))}
                      </button>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-theme-border/40">
              {sortedItems.map((item) => {
                const isSelected = selectedSku === item.sku
                return (
                  <tr
                    key={item.sku}
                    onClick={() => onSelectSku(isSelected ? null : item.sku)}
                    onMouseEnter={() => onHoverSku?.(item.sku)}
                    onMouseLeave={() => onLeaveSku?.()}
                    className={cn(
                      'cursor-pointer transition-colors',
                      isSelected
                        ? 'bg-theme-accent/15 hover:bg-theme-accent/20'
                        : 'hover:bg-theme-bg/60'
                    )}
                  >
                    <td className="whitespace-nowrap px-2 py-1.5 font-mono text-[10.5px] font-semibold text-theme-text">
                      {item.sku}
                    </td>
                    <td
                      className="max-w-[130px] truncate px-2 py-1.5 text-theme-text-muted"
                      title={item.description}
                    >
                      {item.description}
                    </td>
                    <td
                      className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-theme-text"
                      title={
                        item.unitsUncertain
                          ? 'Incluye NC sin referencia suficiente'
                          : undefined
                      }
                    >
                      {item.unitsSold !== null
                        ? `${num.format(item.unitsSold)}${item.unitsUncertain ? '*' : ''}`
                        : 'S/I'}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-semibold tabular-nums text-theme-text">
                      {item.salesNet !== null ? money.format(item.salesNet) : 'S/I'}
                    </td>
                    <td
                      className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-theme-text"
                      title={
                        item.profitNet !== null && !item.cogsComplete
                          ? 'Utilidad parcial: cobertura incompleta de COGS en documentos o notas de crédito'
                          : undefined
                      }
                    >
                      {item.profitNet !== null
                        ? `${money.format(item.profitNet)}${!item.cogsComplete ? '*' : ''}`
                        : '—'}
                    </td>
                    <td
                      className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-theme-text-muted"
                      title={
                        item.marginPct !== null && !item.cogsComplete
                          ? 'Margen parcial: cobertura incompleta de COGS'
                          : undefined
                      }
                    >
                      {item.marginPct !== null
                        ? `${item.marginPct.toFixed(1)}%${!item.cogsComplete ? '*' : ''}`
                        : '—'}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-theme-text">
                      {item.stockAvailable !== null ? num.format(item.stockAvailable) : 'S/I'}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">
                      {item.stockoutDays === null ? (
                        <span className="text-theme-text-muted" title="Sin evidencia suficiente">
                          S/I
                        </span>
                      ) : item.stockoutDays > 0 ? (
                        <span
                          className="inline-flex items-center gap-1 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-bold text-red-600 dark:text-red-400"
                          title={
                            item.stockoutBreakTypes?.length
                              ? `Quiebres: ${item.stockoutBreakTypes.map((t) => (t === 'PHYSICAL' ? 'Físico' : t === 'COMMERCIAL' ? 'Comercial' : 'Físico y comercial')).join(', ')}`
                              : 'Días con quiebre observado'
                          }
                        >
                          {item.stockoutDays}d
                          {item.stockoutBreakTypes?.length ? (
                            <span className="text-[9px] font-semibold opacity-80">
                              {item.stockoutBreakTypes.includes('BOTH') || (item.stockoutBreakTypes.includes('PHYSICAL') && item.stockoutBreakTypes.includes('COMMERCIAL'))
                                ? 'F+C'
                                : item.stockoutBreakTypes.includes('PHYSICAL')
                                  ? 'F'
                                  : 'C'}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="text-theme-text-muted">0d</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  )
}
