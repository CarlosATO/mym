'use client'

import { useId, useMemo, useRef, useState } from 'react'
import { Calendar, Plus, Trash2, X } from 'lucide-react'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import {
  bulkCxpPaymentSchedules,
  saveCxpObligationPaymentSchedules,
} from '@/app/actions/cuentas-por-pagar'
import {
  resolvePaymentScheduleInfo,
  type PaymentScheduleInput,
  type PaymentScheduleTimingStatus,
  type ResolvedPaymentScheduleInfo,
} from './bsale-financial-balance-resolver'

function formatClp(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '—'
  }
  return `$${Math.round(amount).toLocaleString('es-CL')}`
}

export function toCivilDateInputValue(
  dateStr: string | null | undefined,
): string {
  if (!dateStr) return ''
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(dateStr.trim())
  return match ? match[1] : ''
}

export function parseClpDigitsInput(raw: string): number | null {
  const digits = raw.replace(/\D/g, '')
  if (!digits) return null
  const parsed = Number.parseInt(digits, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

export function formatClpInputDisplay(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount < 0) {
    return ''
  }
  return `$${Math.round(amount).toLocaleString('es-CL')}`
}

export function ClpAmountInput({
  value,
  onChangeValue,
  ariaLabel,
  id,
  placeholder = '$0',
  disabled = false,
  className,
  formatValue = formatClpInputDisplay,
}: {
  value: number | null
  onChangeValue: (next: number | null) => void
  ariaLabel?: string
  id?: string
  placeholder?: string
  disabled?: boolean
  className?: string
  formatValue?: (amount: number | null | undefined) => string
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const displayValue = formatValue(value)

  return (
    <input
      ref={inputRef}
      id={id}
      type="text"
      inputMode="numeric"
      aria-label={ariaLabel}
      disabled={disabled}
      value={displayValue}
      placeholder={placeholder}
      onChange={e => {
        const el = e.currentTarget
        const raw = el.value
        const caret = el.selectionStart ?? raw.length
        const digitsBeforeCaret = raw.slice(0, caret).replace(/\D/g, '').length
        const nextNum = parseClpDigitsInput(raw)
        const nextFormatted = formatValue(nextNum)

        onChangeValue(nextNum)

        requestAnimationFrame(() => {
          const target = inputRef.current
          if (!target || document.activeElement !== target) return
          if (digitsBeforeCaret === 0) {
            const firstDigitIdx = nextFormatted.search(/\d/)
            const pos = firstDigitIdx >= 0 ? firstDigitIdx : nextFormatted.length
            target.setSelectionRange(pos, pos)
            return
          }
          let seen = 0
          let nextCaret = nextFormatted.length
          for (let i = 0; i < nextFormatted.length; i++) {
            if (/\d/.test(nextFormatted[i])) {
              seen++
              if (seen === digitsBeforeCaret) {
                nextCaret = i + 1
                break
              }
            }
          }
          target.setSelectionRange(nextCaret, nextCaret)
        })
      }}
      className={className}
    />
  )
}

function formatCivilDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—'
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim())
  if (!match) return dateStr
  return `${match[3]}-${match[2]}-${match[1]}`
}

function createAttemptUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export function ScheduleTimingBadge({
  status,
  compact = false,
}: {
  status: PaymentScheduleTimingStatus | null
  compact?: boolean
}) {
  if (!status) return null
  const config: Record<
    PaymentScheduleTimingStatus,
    { label: string; className: string }
  > = {
    OVERDUE: {
      label: 'Atrasada',
      className:
        'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
    },
    TODAY: {
      label: 'Hoy',
      className:
        'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
    },
    UPCOMING: {
      label: 'Próxima',
      className:
        'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
    },
    FULFILLED: {
      label: 'Cumplida',
      className:
        'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
    },
    CANCELLED: {
      label: 'Cancelada',
      className:
        'bg-zinc-500/15 text-zinc-600 dark:text-zinc-400 border-zinc-500/30',
    },
  }
  const item = config[status]
  return (
    <span
      className={cn(
        'inline-flex items-center rounded border font-semibold whitespace-nowrap',
        compact ? 'px-1 py-0 text-[9.5px] leading-tight' : 'px-1.5 py-0.5 text-[10px]',
        item.className,
      )}
    >
      {item.label}
    </span>
  )
}

export interface ObligationScheduleTarget {
  reconciliationKey: string
  invoiceId: string | null
  bsaleDocumentId: number | null
  folioLabel: string
  supplierName: string
  dueDate: string | null
  pendingBalanceClp: number
  isFullyPaid: boolean
  scheduleInfo: ResolvedPaymentScheduleInfo
}

interface DraftScheduleRow {
  localKey: string
  id: string | null
  scheduledPaymentDate: string
  amountClp: number | null
}

export function ObligationScheduleModal({
  target,
  onClose,
  onSaved,
}: {
  target: ObligationScheduleTarget
  onClose: () => void
  onSaved: (
    reconciliationKey: string,
    resolved: ResolvedPaymentScheduleInfo,
    rawSchedules: PaymentScheduleInput[],
  ) => void
}) {
  const initialActive = target.scheduleInfo.items.filter(
    i => i.status === 'ACTIVE',
  )
  const historyItems = target.scheduleInfo.items.filter(
    i => i.status === 'FULFILLED' || i.status === 'CANCELLED',
  )

  const [rows, setRows] = useState<DraftScheduleRow[]>(() => {
    if (initialActive.length > 0) {
      return initialActive.map(item => ({
        localKey: item.id,
        id: item.id,
        scheduledPaymentDate: toCivilDateInputValue(item.scheduledPaymentDate),
        amountClp:
          item.scheduledAmountClp > 0
            ? Math.round(item.scheduledAmountClp)
            : null,
      }))
    }
    return [
      {
        localKey: createAttemptUuid(),
        id: null,
        scheduledPaymentDate: '',
        amountClp:
          target.pendingBalanceClp > 0
            ? Math.round(target.pendingBalanceClp)
            : null,
      },
    ]
  })
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const totalScheduledDraft = useMemo(
    () =>
      rows.reduce((sum, row) => {
        const n = row.amountClp ?? 0
        return sum + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0)
      }, 0),
    [rows],
  )

  const availableClp = Math.max(
    Math.round(target.pendingBalanceClp) - totalScheduledDraft,
    0,
  )
  const overScheduledClp = Math.max(
    totalScheduledDraft - Math.round(target.pendingBalanceClp),
    0,
  )

  const handleAddRow = () => {
    setError(null)
    setRows(prev => [
      ...prev,
      {
        localKey: createAttemptUuid(),
        id: null,
        scheduledPaymentDate: '',
        amountClp: availableClp > 0 ? availableClp : null,
      },
    ])
  }

  const handleSave = async () => {
    setError(null)
    for (const row of rows) {
      if (!row.scheduledPaymentDate) {
        setError('Todas las filas deben tener una fecha programada.')
        return
      }
      const amt = row.amountClp ?? 0
      if (!Number.isFinite(amt) || amt <= 0) {
        setError('Todos los montos programados deben ser mayores a 0.')
        return
      }
    }
    if (overScheduledClp > 0) {
      setError(
        `La suma programada (${formatClp(totalScheduledDraft)}) excede el saldo pendiente (${formatClp(target.pendingBalanceClp)}).`,
      )
      return
    }

    setIsSaving(true)
    try {
      const res = await saveCxpObligationPaymentSchedules({
        invoiceId: target.invoiceId,
        bsaleDocumentId: target.bsaleDocumentId,
        items: rows.map(r => ({
          id: r.id,
          scheduledPaymentDate: r.scheduledPaymentDate,
          scheduledAmount: Math.round(r.amountClp ?? 0),
        })),
        operationId: createAttemptUuid(),
      })

      if (!res.ok) {
        setError(res.error)
        return
      }

      const resolved = resolvePaymentScheduleInfo({
        schedules: res.schedules,
        pendingBalanceClp: target.pendingBalanceClp,
        isFullyPaid: target.isFullyPaid,
      })
      onSaved(target.reconciliationKey, resolved, res.schedules)
      onClose()
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
      <div className="w-full max-w-lg rounded-lg border border-theme-border bg-theme-surface p-4 shadow-xl">
        <div className="flex items-center justify-between gap-2 border-b border-theme-border pb-2">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-theme-text">
              Programar pagos · {target.folioLabel}
            </h3>
            <p className="truncate text-[11px] text-theme-text-muted">
              {target.supplierName}
              {target.dueDate
                ? ` · Vencimiento tributario: ${formatCivilDate(target.dueDate)}`
                : ''}
            </p>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="rounded p-1 text-theme-text-muted hover:bg-theme-surface-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2 rounded-md border border-theme-border bg-theme-bg/60 p-2 text-xs">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Saldo pendiente
            </p>
            <p className="font-semibold tabular-nums text-theme-text">
              {formatClp(target.pendingBalanceClp)}
            </p>
          </div>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Total programado
            </p>
            <p
              className={cn(
                'font-semibold tabular-nums',
                overScheduledClp > 0
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-sky-700 dark:text-sky-400',
              )}
            >
              {formatClp(totalScheduledDraft)}
            </p>
          </div>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Disponible
            </p>
            <p
              className={cn(
                'font-semibold tabular-nums',
                overScheduledClp > 0
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-emerald-700 dark:text-emerald-400',
              )}
            >
              {overScheduledClp > 0
                ? `-${formatClp(overScheduledClp)}`
                : formatClp(availableClp)}
            </p>
          </div>
        </div>

        <div className="mt-3 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium text-theme-text">
              Fechas y montos programados
            </span>
            <button
              type="button"
              disabled={isSaving}
              onClick={handleAddRow}
              className="inline-flex items-center gap-1 rounded border border-theme-border px-2 py-1 text-[11px] font-medium text-sky-700 hover:bg-theme-surface-hover dark:text-sky-400"
            >
              <Plus className="h-3 w-3" />
              <span>Agregar otra programación</span>
            </button>
          </div>

          {rows.length === 0 ? (
            <p className="rounded border border-dashed border-theme-border px-3 py-2 text-[11px] text-theme-text-muted">
              Sin programaciones activas. Al guardar se cancelarán las programaciones activas previas.
            </p>
          ) : (
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
              {rows.map((row, idx) => (
                <div
                  key={row.localKey}
                  className="grid grid-cols-[1.5rem_minmax(0,1fr)_9.5rem_1.75rem] items-center gap-2 rounded border border-theme-border bg-theme-bg/40 p-1.5"
                >
                  <span className="text-center text-[10px] font-semibold tabular-nums text-theme-text-muted">
                    #{idx + 1}
                  </span>
                  <input
                    type="date"
                    aria-label={`Fecha programación ${idx + 1}`}
                    value={row.scheduledPaymentDate}
                    onChange={e => {
                      const val = e.target.value
                      setError(null)
                      setRows(prev =>
                        prev.map(r =>
                          r.localKey === row.localKey
                            ? { ...r, scheduledPaymentDate: val }
                            : r,
                        ),
                      )
                    }}
                    className={cn(
                      erpInputClass,
                      'h-7 w-full min-w-0 px-2 text-xs tabular-nums',
                    )}
                  />
                  <ClpAmountInput
                    ariaLabel={`Monto programación ${idx + 1}`}
                    value={row.amountClp}
                    disabled={isSaving}
                    onChangeValue={nextNum => {
                      setError(null)
                      setRows(prev =>
                        prev.map(r =>
                          r.localKey === row.localKey
                            ? { ...r, amountClp: nextNum }
                            : r,
                        ),
                      )
                    }}
                    placeholder="$0"
                    className={cn(
                      erpInputClass,
                      'h-7 w-full px-2 text-right text-xs font-medium tabular-nums',
                    )}
                  />
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => {
                      setError(null)
                      setRows(prev =>
                        prev.filter(r => r.localKey !== row.localKey),
                      )
                    }}
                    title="Quitar esta programación"
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-theme-text-muted hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {historyItems.length > 0 && (
            <div className="border-t border-theme-border pt-2">
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                Historial ({historyItems.length})
              </p>
              <div className="max-h-24 space-y-1 overflow-y-auto text-[11px]">
                {historyItems.map(item => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded bg-theme-bg/40 px-2 py-1 text-theme-text-muted"
                  >
                    <span className="tabular-nums">
                      {formatCivilDate(item.scheduledPaymentDate)}
                    </span>
                    <span className="tabular-nums font-medium">
                      {formatClp(item.scheduledAmountClp)}
                    </span>
                    <ScheduleTimingBadge status={item.timingStatus} compact />
                  </div>
                ))}
              </div>
            </div>
          )}

          {error && (
            <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-theme-border pt-2">
            <p className="text-[10px] text-theme-text-muted">
              Programar no registra pago ni reduce el saldo.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={isSaving}
                onClick={onClose}
                className="rounded border border-theme-border px-3 py-1.5 font-medium text-theme-text hover:bg-theme-surface-hover"
              >
                Cerrar
              </button>
              <button
                type="button"
                disabled={isSaving || overScheduledClp > 0}
                onClick={handleSave}
                className="rounded bg-sky-600 px-3 py-1.5 font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {isSaving ? 'Guardando…' : 'Guardar programación'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface BulkScheduleCandidate {
  reconciliationKey: string
  invoiceId: string | null
  bsaleDocumentId: number | null
  folioLabel: string
  supplierName: string
  pendingBalanceClp: number
  alreadyScheduledClp: number
  availableToScheduleClp: number
}

export function BulkScheduleModal({
  candidates,
  onClose,
  onSaved,
}: {
  candidates: BulkScheduleCandidate[]
  onClose: () => void
  onSaved: () => void
}) {
  const commonDateId = useId()
  const [scheduledDate, setScheduledDate] = useState('')
  const [amountsByKey, setAmountsByKey] = useState<Record<string, number | null>>(() => {
    const initial: Record<string, number | null> = {}
    for (const c of candidates) {
      initial[c.reconciliationKey] =
        c.availableToScheduleClp > 0
          ? Math.round(c.availableToScheduleClp)
          : null
    }
    return initial
  })
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const totalToSchedule = useMemo(
    () =>
      candidates.reduce((sum, c) => {
        const n = amountsByKey[c.reconciliationKey] ?? 0
        return sum + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0)
      }, 0),
    [candidates, amountsByKey],
  )

  const handleSave = async () => {
    setError(null)
    if (!scheduledDate) {
      setError('Debe indicar la fecha programada común.')
      return
    }

    const items: Array<{
      invoiceId?: string | null
      bsaleDocumentId?: number | null
      scheduledAmount: number
    }> = []

    for (const c of candidates) {
      const amt = Math.round(amountsByKey[c.reconciliationKey] ?? 0)
      if (!Number.isFinite(amt) || amt <= 0) {
        setError(`Ingrese un monto válido mayor a 0 para ${c.folioLabel}.`)
        return
      }
      if (amt > c.availableToScheduleClp) {
        setError(
          `El monto para ${c.folioLabel} (${formatClp(amt)}) excede su disponible por programar (${formatClp(c.availableToScheduleClp)}).`,
        )
        return
      }
      items.push({
        invoiceId: c.invoiceId,
        bsaleDocumentId: c.bsaleDocumentId,
        scheduledAmount: amt,
      })
    }

    setIsSaving(true)
    try {
      const res = await bulkCxpPaymentSchedules({
        scheduledPaymentDate: scheduledDate,
        items,
        operationId: createAttemptUuid(),
      })
      if (!res.ok) {
        setError(res.error)
        return
      }
      onSaved()
      onClose()
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
      <div className="w-full max-w-2xl rounded-lg border border-theme-border bg-theme-surface p-4 shadow-xl">
        <div className="flex items-center justify-between gap-2 border-b border-theme-border pb-2">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            <h3 className="text-sm font-semibold text-theme-text">
              Programación múltiple ({candidates.length} obligación(es))
            </h3>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="rounded p-1 text-theme-text-muted hover:bg-theme-surface-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-bg/50 px-3 py-2">
            <div className="flex flex-col gap-1">
              <label
                htmlFor={commonDateId}
                className="block text-[11px] font-medium text-theme-text"
              >
                Fecha programada común
              </label>
              <input
                id={commonDateId}
                type="date"
                value={scheduledDate}
                onChange={e => {
                  setScheduledDate(e.target.value)
                  setError(null)
                }}
                className={cn(erpInputClass, 'h-7 w-44 px-2 text-xs tabular-nums')}
              />
            </div>
            <div className="text-right">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
                Total a programar
              </p>
              <p className="text-sm font-bold tabular-nums text-sky-700 dark:text-sky-400">
                {formatClp(totalToSchedule)}
              </p>
            </div>
          </div>

          <div className="max-h-64 overflow-y-auto rounded border border-theme-border">
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 bg-theme-bg text-[10px] uppercase text-theme-text-muted">
                <tr>
                  <th className="px-2.5 py-1.5">Obligación / Proveedor</th>
                  <th className="px-2.5 py-1.5 text-right">Saldo</th>
                  <th className="px-2.5 py-1.5 text-right">Disponible</th>
                  <th className="px-2.5 py-1.5 text-right">Monto a programar</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-theme-border">
                {candidates.map(c => {
                  const val = amountsByKey[c.reconciliationKey] ?? null
                  const exceeds =
                    val !== null && val > c.availableToScheduleClp
                  return (
                    <tr key={c.reconciliationKey}>
                      <td className="px-2.5 py-1.5">
                        <div className="font-medium text-theme-text">
                          {c.folioLabel}
                        </div>
                        <div className="max-w-[220px] truncate text-[10px] text-theme-text-muted">
                          {c.supplierName}
                        </div>
                      </td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-theme-text">
                        {formatClp(c.pendingBalanceClp)}
                      </td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                        {formatClp(c.availableToScheduleClp)}
                      </td>
                      <td className="px-2.5 py-1.5 text-right">
                        <ClpAmountInput
                          ariaLabel={`Monto a programar ${c.folioLabel}`}
                          value={val}
                          disabled={isSaving}
                          onChangeValue={nextVal => {
                            setError(null)
                            setAmountsByKey(prev => ({
                              ...prev,
                              [c.reconciliationKey]: nextVal,
                            }))
                          }}
                          placeholder="$0"
                          className={cn(
                            erpInputClass,
                            'h-7 w-36 px-2 text-right text-xs font-medium tabular-nums',
                            exceeds &&
                              'border-red-500 text-red-600 dark:text-red-400',
                          )}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {error && (
            <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-theme-border pt-2">
            <p className="text-[10px] text-theme-text-muted">
              Programar no equivale a pagar ni reduce el saldo financiero.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={isSaving}
                onClick={onClose}
                className="rounded border border-theme-border px-3 py-1.5 font-medium text-theme-text hover:bg-theme-surface-hover"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isSaving || !scheduledDate}
                onClick={handleSave}
                className="rounded bg-sky-600 px-3 py-1.5 font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {isSaving ? 'Guardando…' : 'Guardar programación'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
