'use client'

import { useMemo, useState } from 'react'
import { Flag, Loader2 } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import {
  acceptPreparationBsaleChangesV2,
  type AcceptPreparationBsaleChangesV2Result,
  type SalesOrderPreparationCardV2,
} from '@/app/actions/logistica/sales-order-preparation-v2'
import {
  planPreparationV2BsaleLineSync,
  type PreparationV2BsaleChangeDiff,
  type PreparationV2BsaleSnapshotLine,
} from '@/lib/logistica/preparation-v2-bsale-change'

function formatValue(value: unknown): string {
  if (value == null || value === '') return '—'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value.toLocaleString('es-CL') : value.toLocaleString('es-CL', { maximumFractionDigits: 3 })
  }
  return String(value)
}

function formatQuantity(value: number | null | undefined): string {
  const parsed = Number(value ?? 0)
  if (!Number.isFinite(parsed)) return '0'
  return parsed.toLocaleString('es-CL', { maximumFractionDigits: 3 })
}

function normalizeComparable(value: unknown): string {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es-CL')
}

function numericOrNull(value: unknown): number | null {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

type ReviewRowKind = 'ADDED' | 'REMOVED' | 'UPDATED' | 'UNCHANGED'
type ReviewRowTone = 'added' | 'removed' | 'modified' | 'unchanged'

type ReviewLineRow = {
  key: string
  kind: ReviewRowKind
  tone: ReviewRowTone
  sku: string | null
  variantId: number | null
  productName: string
  previous: PreparationV2BsaleSnapshotLine | null
  current: PreparationV2BsaleSnapshotLine | null
  changeDetails: string[]
}

const LINE_FIELD_META: Array<{
  field: keyof PreparationV2BsaleSnapshotLine
  label: string
  text?: boolean
}> = [
  { field: 'quantity', label: 'Cantidad' },
  { field: 'unitNetValue', label: 'Precio unit.' },
  { field: 'totalUnitValue', label: 'Total unit.' },
  { field: 'lineNetAmount', label: 'Neto' },
  { field: 'lineTaxAmount', label: 'IVA' },
  { field: 'lineGrossAmount', label: 'Total' },
  { field: 'netDiscount', label: 'Descuento' },
  { field: 'variantId', label: 'Variante' },
  { field: 'sku', label: 'SKU', text: true },
  { field: 'productName', label: 'Producto', text: true },
]

const KIND_PRIORITY: Record<ReviewRowKind, number> = {
  REMOVED: 0,
  ADDED: 1,
  UPDATED: 2,
  UNCHANGED: 3,
}

const ROW_TONE_CLASSES: Record<ReviewRowTone, string> = {
  added: 'border-emerald-200/80 bg-emerald-50/80',
  removed: 'border-red-200/80 bg-red-50/80',
  modified: 'border-amber-200/80 bg-amber-50/70',
  unchanged: 'border-[#E8DFD5] bg-white',
}

const CHANGE_TONE_CLASSES: Record<ReviewRowTone, string> = {
  added: 'text-emerald-800',
  removed: 'text-red-800',
  modified: 'text-amber-900',
  unchanged: 'text-theme-text-muted',
}

function buildLineChangeDetails(
  previous: PreparationV2BsaleSnapshotLine,
  current: PreparationV2BsaleSnapshotLine,
): string[] {
  const details: string[] = []
  for (const meta of LINE_FIELD_META) {
    const previousValue = previous[meta.field]
    const currentValue = current[meta.field]
    const equal = meta.text
      ? normalizeComparable(previousValue) === normalizeComparable(currentValue)
      : numericOrNull(previousValue) === numericOrNull(currentValue)
    if (equal) continue
    details.push(`${meta.label}: ${formatValue(previousValue)} → ${formatValue(currentValue)}`)
  }
  return details
}

function resolveTone(
  kind: ReviewRowKind,
  previous: PreparationV2BsaleSnapshotLine | null,
  current: PreparationV2BsaleSnapshotLine | null,
): ReviewRowTone {
  if (kind === 'ADDED') return 'added'
  if (kind === 'REMOVED') return 'removed'
  if (kind === 'UNCHANGED') return 'unchanged'
  const previousQuantity = Number(previous?.quantity ?? 0)
  const currentQuantity = Number(current?.quantity ?? 0)
  if (currentQuantity > previousQuantity) return 'added'
  if (currentQuantity < previousQuantity) return 'removed'
  return 'modified'
}

function makeReviewRow(
  key: string,
  kind: ReviewRowKind,
  previous: PreparationV2BsaleSnapshotLine | null,
  current: PreparationV2BsaleSnapshotLine | null,
  changeDetails: string[],
): ReviewLineRow {
  const line = current ?? previous
  return {
    key,
    kind,
    tone: resolveTone(kind, previous, current),
    sku: line?.sku ?? null,
    variantId: line?.variantId ?? null,
    productName: line?.productName || 'Producto sin descripción',
    previous,
    current,
    changeDetails: kind === 'UPDATED' ? changeDetails : [],
  }
}

function buildReviewRows(
  previousLines: PreparationV2BsaleSnapshotLine[] | null | undefined,
  currentLines: PreparationV2BsaleSnapshotLine[] | null | undefined,
  diff: PreparationV2BsaleChangeDiff | null,
): ReviewLineRow[] {
  const previous = Array.isArray(previousLines) ? previousLines : []
  const current = Array.isArray(currentLines) ? currentLines : []
  const rows: ReviewLineRow[] = []

  if (previous.length > 0 || current.length > 0) {
    const plan = planPreparationV2BsaleLineSync(previous, current)
    for (const match of plan.matched) {
      const changeDetails = match.changed
        ? buildLineChangeDetails(match.previous, match.current)
        : []
      rows.push(makeReviewRow(
        `matched-${match.currentIndex}-${match.previousIndex}`,
        match.changed ? 'UPDATED' : 'UNCHANGED',
        match.previous,
        match.current,
        changeDetails,
      ))
    }
    for (const removed of plan.removed) {
      rows.push(makeReviewRow(
        `removed-${removed.previousIndex}`,
        'REMOVED',
        removed.previous,
        null,
        [],
      ))
    }
    for (const added of plan.added) {
      rows.push(makeReviewRow(
        `added-${added.currentIndex}`,
        'ADDED',
        null,
        added.current,
        [],
      ))
    }
  } else {
    for (const [index, lineDiff] of (diff?.lines ?? []).entries()) {
      const changeDetails = lineDiff.previous && lineDiff.current
        ? buildLineChangeDetails(lineDiff.previous, lineDiff.current)
        : lineDiff.changes.map(change => change.summary)
      rows.push(makeReviewRow(
        `diff-${lineDiff.kind}-${lineDiff.variantId ?? lineDiff.sku ?? index}-${index}`,
        lineDiff.kind,
        lineDiff.previous,
        lineDiff.current,
        changeDetails,
      ))
    }
  }

  rows.sort((left, right) => {
    const priorityDiff = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind]
    if (priorityDiff !== 0) return priorityDiff
    return left.productName.localeCompare(right.productName, 'es-CL')
  })
  return rows
}

export function BsaleChangeReviewModalV2({
  card,
  diff,
  previousLines = null,
  currentLines = null,
  onClose,
  onAccepted,
}: {
  card: SalesOrderPreparationCardV2
  diff: PreparationV2BsaleChangeDiff | null
  previousLines?: PreparationV2BsaleSnapshotLine[] | null
  currentLines?: PreparationV2BsaleSnapshotLine[] | null
  onClose: () => void
  onAccepted: (result: AcceptPreparationBsaleChangesV2Result) => Promise<void> | void
}) {
  const [accepting, setAccepting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const headerChanges = useMemo(() => diff?.header ?? [], [diff])
  const reviewRows = useMemo(
    () => buildReviewRows(previousLines, currentLines, diff),
    [previousLines, currentLines, diff],
  )

  const handleAccept = async () => {
    if (accepting) return
    setAccepting(true)
    setError(null)
    let accepted = false
    try {
      const result = await acceptPreparationBsaleChangesV2(card.card_id)
      if (!result.ok) {
        setError(result.error || 'No se pudieron aceptar los cambios de Bsale.')
        return
      }
      accepted = true
      // Cerrar el modal antes de refrescar tablero/detalle evita que un
      // re-render sin diff deje el Dialog abierto con el backdrop colgado.
      onClose()
      await onAccepted(result)
    } catch (acceptError) {
      if (accepted) {
        console.error('[BsaleChangeReviewModalV2] post-accept refresh error:', acceptError)
      } else {
        setError(acceptError instanceof Error ? acceptError.message : 'No se pudieron aceptar los cambios de Bsale.')
      }
    } finally {
      if (!accepted) setAccepting(false)
    }
  }

  return (
    <Dialog open onOpenChange={next => { if (!accepting && !next) onClose() }}>
      <DialogContent
        className="flex max-h-[88vh] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden rounded-xl border border-[#DDD4CA] bg-[#FCFBF9] p-0 text-theme-text shadow-xl ring-0"
        style={{ maxWidth: '1040px' }}
      >
        <div className="border-b border-[#E8DFD5] px-5 pb-3 pt-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base font-semibold text-[#322D29]">
              <Flag className="h-4 w-4 fill-red-600 text-red-600" />
              Cambios detectados en Bsale · NV #{card.nv_folio}
            </DialogTitle>
            <DialogDescription className="text-xs text-theme-text/65">
              Comparación Antes vs. Bsale ahora. Al aceptar se actualizan la nota y las líneas en Petgroup; las líneas sin cambios conservan su cantidad preparada.
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <p role="alert" className="rounded-md border border-[#8A4B4B]/30 bg-[#8A4B4B]/10 px-3 py-2 text-xs font-medium text-[#8A4B4B]">
              {error}
            </p>
          )}

          {!diff ? (
            <div className="rounded-lg border border-dashed border-[#DDD4CA] bg-white px-4 py-8 text-center text-xs text-theme-text-muted">
              No hay un diff disponible para esta tarjeta.
            </div>
          ) : (
            <>
              <section>
                <h3 className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">Cambios de encabezado</h3>
                {headerChanges.length === 0 ? (
                  <p className="mt-2 rounded-lg border border-dashed border-[#DDD4CA] bg-white px-3 py-3 text-xs text-theme-text-muted">Sin cambios de encabezado.</p>
                ) : (
                  <div className="mt-2 overflow-x-auto rounded-lg border border-[#DDD4CA] bg-white">
                    <table className="w-full min-w-[620px] border-collapse text-left">
                      <thead>
                        <tr className="border-b border-[#E8DFD5] bg-[#F8F5F1]/70 text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">
                          <th className="w-[190px] px-3 py-2">Campo</th>
                          <th className="px-3 py-2">Antes</th>
                          <th className="px-3 py-2">Bsale ahora</th>
                        </tr>
                      </thead>
                      <tbody>
                        {headerChanges.map(change => (
                          <tr key={change.field} className="border-b border-[#E8DFD5] last:border-0">
                            <td className="px-3 py-2 text-xs font-semibold text-[#322D29]">{change.label}</td>
                            <td className="px-3 py-2 text-xs text-theme-text-muted">{formatValue(change.previous)}</td>
                            <td className="px-3 py-2 text-xs font-semibold text-[#72383D]">{formatValue(change.current)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section>
                <h3 className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]">Cambios por línea · Antes vs. Bsale ahora</h3>
                {reviewRows.length === 0 ? (
                  <p className="mt-2 rounded-lg border border-dashed border-[#DDD4CA] bg-white px-3 py-3 text-xs text-theme-text-muted">Sin líneas para comparar.</p>
                ) : (
                  <div className="mt-2 overflow-x-auto rounded-lg border border-[#DDD4CA] bg-white">
                    <table className="w-full min-w-[900px] border-collapse text-left">
                      <thead>
                        <tr className="border-b border-[#E8DFD5] bg-[#F8F5F1]/70 text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">
                          <th className="w-[130px] px-3 py-2">SKU / Variante</th>
                          <th className="w-[250px] px-3 py-2">Producto</th>
                          <th className="w-[90px] px-3 py-2 text-center">Antes</th>
                          <th className="w-[90px] px-3 py-2 text-center">Actual</th>
                          <th className="px-3 py-2">Cambio</th>
                        </tr>
                      </thead>
                      <tbody>
                        {reviewRows.map(row => {
                          const variantLabel = row.variantId != null ? `Variant ${row.variantId}` : 'Sin variant_id'
                          const changeText = row.kind === 'ADDED'
                            ? 'Línea nueva'
                            : row.kind === 'REMOVED'
                              ? 'Línea eliminada'
                              : row.kind === 'UNCHANGED'
                                ? 'Sin cambios'
                                : row.changeDetails.length > 0
                                  ? row.changeDetails.join(' · ')
                                  : 'Cambios detectados'
                          return (
                            <tr
                              key={row.key}
                              className={`border-b align-top last:border-0 ${ROW_TONE_CLASSES[row.tone]}`}
                            >
                              <td className="px-3 py-2">
                                <p className="font-mono text-[11px] font-semibold text-[#322D29]">{row.sku || '—'}</p>
                                <p className="text-[10px] text-theme-text-muted">{variantLabel}</p>
                              </td>
                              <td className="px-3 py-2 text-xs text-[#322D29]">
                                <span className="block max-w-[240px] truncate" title={row.productName}>{row.productName}</span>
                              </td>
                              <td className="px-3 py-2 text-center text-xs font-bold tabular-nums text-theme-text-muted">
                                {formatQuantity(row.previous?.quantity ?? 0)}
                              </td>
                              <td className={`px-3 py-2 text-center text-xs font-bold tabular-nums ${
                                row.tone === 'added'
                                  ? 'text-emerald-800'
                                  : row.tone === 'removed'
                                    ? 'text-red-800'
                                    : 'text-[#322D29]'
                              }`}>
                                {formatQuantity(row.current?.quantity ?? 0)}
                              </td>
                              <td className="px-3 py-2 text-[11px]">
                                <p className={`font-semibold ${CHANGE_TONE_CLASSES[row.tone]}`}>{changeText}</p>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[#E8DFD5] px-5 py-3">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={accepting}>
            Cancelar
          </Button>
          <Button onClick={() => void handleAccept()} disabled={accepting || !diff} className="gap-1.5">
            {accepting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {accepting ? 'Aceptando cambios…' : 'Aceptar cambios'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
