'use client'

import { useMemo, useState } from 'react'
import type { InventoryHistoryResult, InventoryHistoryRow } from '@/modules/proveedores/lib/inventory-history'

const WIDTH = 880
const HEIGHT = 192
const LEFT = 46
const RIGHT = 22
const TOP = 18
const BOTTOM = 24
const PLOT_WIDTH = WIDTH - LEFT - RIGHT
const PLOT_HEIGHT = HEIGHT - TOP - BOTTOM

const MONTH_SHORT = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']

function segments(rows: InventoryHistoryRow[], key: 'physical_quantity' | 'reserved_quantity') {
  const result: Array<Array<{ index: number; value: number }>> = []
  let current: Array<{ index: number; value: number }> = []
  rows.forEach((row, index) => {
    const value = row[key]
    if (value === null) {
      if (current.length) result.push(current)
      current = []
    } else current.push({ index, value: Number(value) })
  })
  if (current.length) result.push(current)
  return result
}

function unknownRanges(rows: InventoryHistoryRow[]) {
  const ranges: Array<{ start: number; end: number }> = []
  let start: number | null = null
  rows.forEach((row, index) => {
    if (!row.snapshot_present) {
      if (start === null) start = index
    } else if (start !== null) {
      ranges.push({ start, end: index - 1 })
      start = null
    }
  })
  if (start !== null) ranges.push({ start, end: rows.length - 1 })
  return ranges
}

function quantity(value: number | null) {
  return value === null ? 'Sin evidencia' : new Intl.NumberFormat('es-CL', { maximumFractionDigits: 3 }).format(value)
}

function monthTickLabel(isoDate: string) {
  const monthIdx = Number(isoDate.slice(5, 7)) - 1
  return MONTH_SHORT[monthIdx] ?? isoDate.slice(5, 7)
}

export function InventoryHistoryChart({ sku, data, rangeNote }: { sku: string; data: InventoryHistoryResult; rangeNote?: string }) {
  const [hovered, setHovered] = useState<number | null>(null)
  const rows = data.rows
  const max = useMemo(
    () => Math.max(1, ...rows.flatMap(row => [row.physical_quantity, row.reserved_quantity].filter((v): v is number => v !== null))),
    [rows],
  )
  const x = (index: number) => LEFT + (index / Math.max(1, rows.length - 1)) * PLOT_WIDTH
  const y = (value: number) => TOP + (1 - value / max) * PLOT_HEIGHT
  const hoveredRow = hovered === null ? null : rows[hovered] ?? null
  const physicalSegments = useMemo(() => segments(rows, 'physical_quantity'), [rows])
  const reservedSegments = useMemo(() => segments(rows, 'reserved_quantity'), [rows])
  const missingRanges = useMemo(() => unknownRanges(rows), [rows])
  const monthTicks = useMemo(() => {
    const seen = new Set<string>()
    const ticks: Array<{ index: number; label: string }> = []
    rows.forEach((row, index) => {
      const ym = row.series_date.slice(0, 7)
      if (!seen.has(ym)) {
        seen.add(ym)
        ticks.push({ index, label: monthTickLabel(row.series_date) })
      }
    })
    return ticks
  }, [rows])

  return (
    <section className="flex h-full flex-col rounded-xl border border-theme-border bg-theme-surface/90 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border/60 pb-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-bold tracking-tight text-theme-text">Stock histórico</h2>
            <span className="rounded bg-theme-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-theme-accent">
              SKU: {sku}
            </span>
          </div>
          <p className="truncate text-[10.5px] text-theme-text-muted">
            Casa Matriz · sin interpolaciones · trazo real de snapshots y eventos intradía
            {rangeNote ? ` · ${rangeNote}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] font-medium text-theme-text-muted">
          <span className="inline-flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[#2563eb]" aria-hidden="true" />
            <span>Físico</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[#a855f7]" aria-hidden="true" />
            <span>Comprometido</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-1.5 rounded-[2px] border border-red-500/70 bg-red-500/25" aria-hidden="true" />
            <span>Quiebre físico</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full border border-[#ef4444] bg-[#ef4444]/30" aria-hidden="true" />
            <span>Intradía sin snapshot</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[#f97316]" aria-hidden="true" />
            <span>Comercial</span>
          </span>
        </div>
      </div>

      <div className="relative mt-2 overflow-x-auto">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="h-auto w-full min-w-[620px]"
          role="img"
          aria-label={`Stock físico y comprometido del SKU ${sku}`}
          onMouseMove={event => {
            const rect = event.currentTarget.getBoundingClientRect()
            const ratio = Math.max(0, Math.min(1, ((event.clientX - rect.left) / rect.width * WIDTH - LEFT) / PLOT_WIDTH))
            setHovered(Math.round(ratio * Math.max(0, rows.length - 1)))
          }}
          onMouseLeave={() => setHovered(null)}
        >
          {missingRanges.map((range) => {
            const x1 = x(range.start)
            const x2 = x(range.end)
            return (
              <rect
                key={`unknown-${range.start}-${range.end}`}
                x={x1}
                y={TOP}
                width={Math.max(2, x2 - x1)}
                height={PLOT_HEIGHT}
                fill="currentColor"
                fillOpacity={0.045}
              />
            )
          })}
          {[0, max / 2, max].map(tick => (
            <g key={tick}>
              <line x1={LEFT} x2={WIDTH - RIGHT} y1={y(tick)} y2={y(tick)} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="3 4" />
              <text x={LEFT - 8} y={y(tick) + 3} textAnchor="end" className="fill-theme-text-muted text-[9.5px] tabular-nums">{Math.round(tick)}</text>
            </g>
          ))}
          {rows.map((row, index) => row.physical_break_confirmed === true ? (
            <line
              key={`physical-break-${row.series_date}`}
              x1={x(index)}
              x2={x(index)}
              y1={TOP}
              y2={HEIGHT - BOTTOM}
              stroke="#ef4444"
              strokeOpacity={row.physical_break_scope === 'INTRADAY' ? 0.55 : 0.7}
              strokeDasharray={row.physical_break_scope === 'INTRADAY' ? '2 2' : undefined}
            />
          ) : null)}
          {rows.map((row, index) => !row.snapshot_present && row.intraday_zero_observed ? (
            <circle key={`intraday-marker-${row.series_date}`} cx={x(index)} cy={y(0)} r="3" fill="#ef4444" stroke="#ffffff" strokeWidth="1" />
          ) : null)}
          {rows.map((row, index) => row.commercial_break_confirmed === true ? (
            <circle key={`commercial-break-${row.series_date}`} cx={x(index)} cy={HEIGHT - BOTTOM + 6} r="2.5" fill="#f97316" />
          ) : null)}
          {physicalSegments.map((segment, index) => segment.length === 1 ? (
            <circle key={`physical-dot-${index}`} cx={x(segment[0].index)} cy={y(segment[0].value)} r="2" fill="#2563eb" />
          ) : (
            <polyline
              key={`physical-${index}`}
              fill="none"
              stroke="#2563eb"
              strokeWidth="1.75"
              strokeOpacity={0.9}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={segment.map(point => `${x(point.index)},${y(point.value)}`).join(' ')}
            />
          ))}
          {reservedSegments.map((segment, index) => segment.length === 1 ? (
            <circle key={`reserved-dot-${index}`} cx={x(segment[0].index)} cy={y(segment[0].value)} r="1.75" fill="#a855f7" />
          ) : (
            <polyline
              key={`reserved-${index}`}
              fill="none"
              stroke="#a855f7"
              strokeWidth="1.5"
              strokeOpacity={0.85}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={segment.map(point => `${x(point.index)},${y(point.value)}`).join(' ')}
            />
          ))}
          {hovered !== null && (
            <line x1={x(hovered)} x2={x(hovered)} y1={TOP} y2={HEIGHT - BOTTOM} stroke="currentColor" strokeOpacity={0.3} strokeDasharray="3 3" />
          )}
          {monthTicks.map(tick => (
            <text key={`${tick.index}-${tick.label}`} x={x(tick.index)} y={HEIGHT - 6} textAnchor="middle" className="fill-theme-text-muted text-[9.5px]">
              {tick.label}
            </text>
          ))}
        </svg>
        {hoveredRow && (
          <div className="pointer-events-none absolute right-2 top-2 rounded-lg border border-theme-border bg-theme-surface/95 px-2.5 py-2 text-[10px] shadow-lg">
            <p className="font-semibold text-theme-text">{hoveredRow.series_date}</p>
            <p className="text-blue-600 dark:text-blue-400">Físico: {quantity(hoveredRow.physical_quantity)}</p>
            <p className="text-purple-600 dark:text-purple-400">Comprometido: {quantity(hoveredRow.reserved_quantity)}</p>
            <p className="text-theme-text-muted">Disponible: {quantity(hoveredRow.available_quantity)}</p>
            {hoveredRow.physical_break_confirmed === true && (
              <p className="text-red-500">
                {hoveredRow.physical_break_scope === 'INTRADAY'
                  ? 'Quiebre físico intradiario (momentáneo, no jornada completa)'
                  : `Quiebre físico: ${hoveredRow.physical_break_scope}`}
              </p>
            )}
            {hoveredRow.commercial_break_confirmed === true && <p className="text-orange-500">Quiebre comercial observado</p>}
            {hoveredRow.intraday_event_count > 0 && (
              <p className="text-theme-text-muted">
                Eventos intradía: {hoveredRow.intraday_event_count}
                {hoveredRow.intraday_min_stock_after !== null ? ` · Mín: ${quantity(hoveredRow.intraday_min_stock_after)}` : ''}
              </p>
            )}
            {hoveredRow.commercial_break_confirmed === false ? (
              <p className="text-emerald-600 dark:text-emerald-400">Disponibilidad comercial garantizada</p>
            ) : hoveredRow.physical_break_confirmed === false ? (
              <p className="text-amber-600 dark:text-amber-400">Sin quiebre físico (disponibilidad desconocida)</p>
            ) : hoveredRow.physical_break_confirmed === null ? (
              <p className="text-theme-text-muted">Sin evidencia suficiente (no garantiza disponibilidad)</p>
            ) : null}
          </div>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-theme-border/50 pt-2 text-[10px] text-theme-text-muted">
        <span>Físico: {data.coverage.physical.observed_days}/{data.coverage.total_days}d</span>
        <span>Comprometido: {data.coverage.reserved.observed_days}/{data.coverage.total_days}d</span>
        <span>Disponible: {data.coverage.available.observed_days}/{data.coverage.total_days}d (sin dato: {data.coverage.available.unknown_days}d)</span>
        <span>Eventos intradía: {data.coverage.intraday.days_with_events} (quiebre: {data.coverage.intraday.days_with_zero})</span>
      </div>
    </section>
  )
}
