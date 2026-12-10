'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CreditCard, Loader2, Paperclip, X } from 'lucide-react'
import {
  getCxpPaymentOriginAccounts,
  registerGroupedCxpPayment,
} from '@/app/actions/cuentas-por-pagar'
import { formatCivilDate } from '@/lib/datetime'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import {
  suggestScheduleAllocations,
  type ResolvedPaymentScheduleItem,
} from './bsale-financial-balance-resolver'
import {
  resolveOperationIdForAttempt,
  type OperationAttemptTracker,
} from './financial-detail-model'
import {
  CXP_PAYMENT_METHOD_OPTIONS,
  type CxpPaymentMethod,
  type PaymentOriginAccount,
} from './types'
import { ClpAmountInput, parseClpDigitsInput } from './payment-schedule-modals'

function todaySantiagoCivilDate(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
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

function formatClp(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '—'
  }
  return `$${Math.round(amount).toLocaleString('es-CL')}`
}

export interface GroupedPaymentCandidate {
  reconciliationKey: string
  invoiceId: string | null
  bsaleDocumentId: number | null
  supplierId: string
  supplierName: string
  folioLabel: string
  pendingBalanceClp: number
  scheduleItems: ResolvedPaymentScheduleItem[]
}

export function GroupedPaymentModal({
  candidates,
  onClose,
  onRegistered,
}: {
  candidates: GroupedPaymentCandidate[]
  onClose: () => void
  onRegistered: () => void
}) {
  const todaySantiago = todaySantiagoCivilDate()
  const supplierName = candidates[0]?.supplierName ?? 'Beneficiario'
  const supplierId = candidates[0]?.supplierId ?? ''

  const [accounts, setAccounts] = useState<PaymentOriginAccount[]>([])
  const [loadingAccounts, setLoadingAccounts] = useState(true)
  const [originAccountId, setOriginAccountId] = useState('')
  const [paymentMethod, setPaymentMethod] =
    useState<CxpPaymentMethod>('TRANSFER')
  const [paymentDate, setPaymentDate] = useState(todaySantiago)
  const [bankReference, setBankReference] = useState('')
  const [notes, setNotes] = useState('')
  const [voucherFile, setVoucherFile] = useState<File | null>(null)

  const [amountsByKey, setAmountsByKey] = useState<Record<string, string>>(
    () => {
      const init: Record<string, string> = {}
      for (const c of candidates) {
        init[c.reconciliationKey] =
          c.pendingBalanceClp > 0 ? String(Math.round(c.pendingBalanceClp)) : ''
      }
      return init
    },
  )

  // Asignaciones por obligación -> scheduleId -> monto editable
  const [allocationsByKey, setAllocationsByKey] = useState<
    Record<string, Record<string, string>>
  >(() => {
    const init: Record<string, Record<string, string>> = {}
    for (const c of candidates) {
      const suggested = suggestScheduleAllocations(
        c.scheduleItems,
        c.pendingBalanceClp,
      )
      const map: Record<string, string> = {}
      for (const s of suggested) {
        if (s.suggestedAmountClp > 0) {
          map[s.scheduleId] = String(s.suggestedAmountClp)
        }
      }
      init[c.reconciliationKey] = map
    }
    return init
  })

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const attemptRef = useRef<OperationAttemptTracker | null>(null)

  useEffect(() => {
    let active = true
    getCxpPaymentOriginAccounts()
      .then(res => {
        if (!active) return
        if (res.ok) {
          setAccounts(res.accounts)
          if (res.accounts.length > 0) {
            setOriginAccountId(prev => prev || res.accounts[0].id)
          }
        } else {
          setError(res.error)
        }
      })
      .finally(() => {
        if (active) setLoadingAccounts(false)
      })
    return () => {
      active = false
    }
  }, [])

  const totalPendingClp = useMemo(
    () =>
      candidates.reduce((sum, c) => sum + Math.round(c.pendingBalanceClp), 0),
    [candidates],
  )

  const totalPaymentClp = useMemo(
    () =>
      candidates.reduce((sum, c) => {
        const n = Number(amountsByKey[c.reconciliationKey] ?? 0)
        return sum + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0)
      }, 0),
    [candidates, amountsByKey],
  )

  const remainingBalanceAfterClp = Math.max(
    totalPendingClp - totalPaymentClp,
    0,
  )

  const handleAmountChange = (candidate: GroupedPaymentCandidate, val: string) => {
    setError(null)
    setAmountsByKey(prev => ({ ...prev, [candidate.reconciliationKey]: val }))
    const num = Math.round(Number(val))
    if (Number.isFinite(num) && num > 0) {
      const suggested = suggestScheduleAllocations(candidate.scheduleItems, num)
      const nextMap: Record<string, string> = {}
      for (const s of suggested) {
        if (s.suggestedAmountClp > 0) {
          nextMap[s.scheduleId] = String(s.suggestedAmountClp)
        }
      }
      setAllocationsByKey(prev => ({
        ...prev,
        [candidate.reconciliationKey]: nextMap,
      }))
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmitting) return
    setError(null)

    if (!supplierId) {
      setError('No se identificó el beneficiario de las obligaciones.')
      return
    }
    if (!originAccountId) {
      setError('Debe seleccionar una cuenta de origen.')
      return
    }
    if (!paymentDate || paymentDate > todaySantiago) {
      setError(
        'La fecha efectiva del pago es obligatoria y no puede ser futura.',
      )
      return
    }

    const distributions: Array<{
      invoice_id: string | null
      bsale_document_id: number | null
      amount: number
      schedule_allocations?: Array<{ schedule_id: string; amount: number }>
    }> = []

    for (const c of candidates) {
      const amt = Math.round(Number(amountsByKey[c.reconciliationKey] ?? 0))
      if (!Number.isFinite(amt) || amt <= 0) {
        setError(`Ingrese un monto válido mayor a 0 para ${c.folioLabel}.`)
        return
      }
      if (amt > c.pendingBalanceClp) {
        setError(
          `El monto para ${c.folioLabel} (${formatClp(amt)}) excede su saldo pendiente (${formatClp(c.pendingBalanceClp)}).`,
        )
        return
      }

      const activeSchedules = c.scheduleItems.filter(
        s => s.status === 'ACTIVE' && s.remainingAmountClp > 0,
      )
      const allocMap = allocationsByKey[c.reconciliationKey] ?? {}
      const scheduleAllocations: Array<{
        schedule_id: string
        amount: number
      }> = []
      let allocSum = 0

      for (const s of activeSchedules) {
        const raw = Number(allocMap[s.id] ?? 0)
        if (Number.isFinite(raw) && raw > 0) {
          const rounded = Math.round(raw)
          if (rounded > s.remainingAmountClp) {
            setError(
              `La asignación a la cuota del ${formatCivilDate(s.scheduledPaymentDate)} (${formatClp(rounded)}) excede su pendiente (${formatClp(s.remainingAmountClp)}).`,
            )
            return
          }
          allocSum += rounded
          scheduleAllocations.push({ schedule_id: s.id, amount: rounded })
        }
      }

      if (allocSum > amt) {
        setError(
          `La suma asignada a programaciones en ${c.folioLabel} (${formatClp(allocSum)}) excede el monto a pagar (${formatClp(amt)}).`,
        )
        return
      }

      distributions.push({
        invoice_id: c.invoiceId,
        bsale_document_id: c.bsaleDocumentId,
        amount: amt,
        ...(scheduleAllocations.length > 0
          ? { schedule_allocations: scheduleAllocations }
          : {}),
      })
    }

    const signature = [
      supplierId,
      paymentDate,
      originAccountId,
      paymentMethod,
      bankReference.trim(),
      notes.trim(),
      JSON.stringify(distributions),
    ].join('|')
    const tracker = resolveOperationIdForAttempt(
      attemptRef.current,
      signature,
      createAttemptUuid,
    )
    attemptRef.current = tracker

    const formData = new FormData()
    formData.set('operationId', tracker.operationId)
    formData.set('supplierId', supplierId)
    formData.set('paymentDate', paymentDate)
    formData.set('originAccountId', originAccountId)
    formData.set('paymentMethod', paymentMethod)
    if (bankReference.trim()) formData.set('bankReference', bankReference.trim())
    if (notes.trim()) formData.set('notes', notes.trim())
    formData.set('distributions', JSON.stringify(distributions))
    if (voucherFile) formData.set('voucherFile', voucherFile)

    setIsSubmitting(true)
    try {
      const res = await registerGroupedCxpPayment(formData)
      if (!res.ok) {
        setError(res.error)
        if (!res.uncertainOutcome) {
          attemptRef.current = null
        }
        return
      }
      attemptRef.current = null
      onRegistered()
      onClose()
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-3xl rounded-lg border border-theme-border bg-theme-surface p-4 shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-theme-border pb-2">
          <div className="flex items-center gap-2 min-w-0">
            <CreditCard className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-theme-text">
                Registrar pago{' '}
                {candidates.length > 1
                  ? `agrupado (${candidates.length} obligaciones)`
                  : `· ${candidates[0]?.folioLabel}`}
              </h3>
              <p className="truncate text-[11px] text-theme-text-muted">
                Beneficiario: <span className="font-medium text-theme-text">{supplierName}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded p-1 text-theme-text-muted hover:bg-theme-surface-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <label className="block space-y-1">
            <span className="font-medium text-theme-text">
              Fecha efectiva <span className="text-red-500">*</span>
            </span>
            <input
              type="date"
              required
              max={todaySantiago}
              value={paymentDate}
              onChange={e => {
                setPaymentDate(e.target.value)
                setError(null)
              }}
              className={cn(erpInputClass, 'h-8 w-full')}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-theme-text">
              Cuenta de origen <span className="text-red-500">*</span>
            </span>
            <select
              required
              disabled={loadingAccounts}
              value={originAccountId}
              onChange={e => {
                setOriginAccountId(e.target.value)
                setError(null)
              }}
              className={cn(erpSelectClass, 'h-8 w-full')}
            >
              {accounts.length === 0 && (
                <option value="">
                  {loadingAccounts ? 'Cargando cuentas…' : 'Sin cuentas activas'}
                </option>
              )}
              {accounts.map(acc => (
                <option key={acc.id} value={acc.id}>
                  {acc.name}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-theme-text">
              Medio de pago <span className="text-red-500">*</span>
            </span>
            <select
              required
              value={paymentMethod}
              onChange={e => {
                setPaymentMethod(e.target.value as CxpPaymentMethod)
                setError(null)
              }}
              className={cn(erpSelectClass, 'h-8 w-full')}
            >
              {CXP_PAYMENT_METHOD_OPTIONS.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-theme-text">
              Referencia bancaria
            </span>
            <input
              type="text"
              maxLength={200}
              value={bankReference}
              onChange={e => setBankReference(e.target.value)}
              placeholder="Ej: TEF-88412"
              className={cn(erpInputClass, 'h-8 w-full')}
            />
          </label>
        </div>

        <div className="mt-3 max-h-64 overflow-y-auto rounded border border-theme-border">
          <table className="w-full border-collapse text-left text-[11px]">
            <thead className="sticky top-0 bg-theme-bg text-[10px] uppercase text-theme-text-muted">
              <tr>
                <th className="px-2 py-1.5">Obligación</th>
                <th className="px-2 py-1.5 text-right">Saldo pendiente</th>
                <th className="px-2 py-1.5 text-right">Monto a pagar</th>
                <th className="px-2 py-1.5">Asignación a programaciones CxP-08</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-theme-border">
              {candidates.map(c => {
                const amtVal = amountsByKey[c.reconciliationKey] ?? ''
                const activeSchedules = c.scheduleItems.filter(
                  s => s.status === 'ACTIVE' && s.remainingAmountClp > 0,
                )
                const allocMap = allocationsByKey[c.reconciliationKey] ?? {}
                return (
                  <tr key={c.reconciliationKey} className="align-top">
                    <td className="px-2 py-1.5 font-medium text-theme-text">
                      {c.folioLabel}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-theme-text">
                      {formatClp(c.pendingBalanceClp)}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <ClpAmountInput
                        value={parseClpDigitsInput(amtVal)}
                        disabled={isSubmitting}
                        onChangeValue={next =>
                          handleAmountChange(c, next === null ? '' : String(next))
                        }
                        className={cn(
                          erpInputClass,
                          'h-7 w-28 text-right text-xs tabular-nums',
                        )}
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      {activeSchedules.length === 0 ? (
                        <span className="text-[10.5px] text-theme-text-muted">
                          Pago no programado
                        </span>
                      ) : (
                        <div className="space-y-1">
                          {activeSchedules.map(s => (
                            <div
                              key={s.id}
                              className="flex items-center justify-between gap-2 text-[10.5px]"
                            >
                              <span className="tabular-nums text-theme-text-muted">
                                {formatCivilDate(s.scheduledPaymentDate)} (pend.{' '}
                                {formatClp(s.remainingAmountClp)})
                              </span>
                              <ClpAmountInput
                                value={parseClpDigitsInput(allocMap[s.id] ?? '')}
                                disabled={isSubmitting}
                                onChangeValue={nextValue => {
                                  const next = nextValue === null ? '' : String(nextValue)
                                  setError(null)
                                  setAllocationsByKey(prev => ({
                                    ...prev,
                                    [c.reconciliationKey]: {
                                      ...(prev[c.reconciliationKey] ?? {}),
                                      [s.id]: next,
                                    },
                                  }))
                                }}
                                placeholder="0"
                                className={cn(
                                  erpInputClass,
                                  'h-6 w-24 text-right text-[11px] tabular-nums',
                                )}
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-theme-text">
              Comprobante único opcional (PDF o imagen)
            </span>
            <div className="flex items-center gap-2">
              <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded border border-theme-border bg-theme-bg px-2.5 text-[11px] font-medium text-theme-text hover:bg-theme-surface-hover">
                <Paperclip className="h-3.5 w-3.5" />
                <span>
                  {voucherFile ? voucherFile.name : 'Adjuntar comprobante'}
                </span>
                <input
                  type="file"
                  accept="application/pdf,image/jpeg,image/png,image/webp"
                  className="hidden"
                  onChange={e => {
                    const f = e.target.files?.[0] ?? null
                    setVoucherFile(f)
                    setError(null)
                  }}
                />
              </label>
              {voucherFile && (
                <button
                  type="button"
                  onClick={() => setVoucherFile(null)}
                  className="text-[11px] text-red-600 hover:underline dark:text-red-400"
                >
                  Quitar
                </button>
              )}
            </div>
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-theme-text">Observaciones</span>
            <input
              type="text"
              maxLength={500}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Ej: Nómina semanal proveedores"
              className={cn(erpInputClass, 'h-8 w-full')}
            />
          </label>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-bg/60 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <span className="block text-[10px] uppercase text-theme-text-muted">
                Total operación
              </span>
              <span className="text-sm font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                {formatClp(totalPaymentClp)}
              </span>
            </div>
            <div>
              <span className="block text-[10px] uppercase text-theme-text-muted">
                Saldo restante
              </span>
              <span className="font-semibold tabular-nums text-theme-text">
                {formatClp(remainingBalanceAfterClp)}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              className="rounded border border-theme-border px-3 py-1.5 font-medium text-theme-text hover:bg-theme-surface-hover"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting || loadingAccounts || totalPaymentClp <= 0}
              className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {isSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {isSubmitting ? 'Registrando…' : 'Confirmar pago'}
              </span>
            </button>
          </div>
        </div>

        {error && (
          <p className="mt-2 text-[11px] font-medium text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
      </form>
    </div>
  )
}
