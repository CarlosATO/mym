'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CreditCard, Loader2, Paperclip } from 'lucide-react'
import {
  getCxpPaymentOriginAccounts,
  registerGroupedCxpPayment,
  registerInvoicePayment,
} from '@/app/actions/cuentas-por-pagar'
import { formatCivilDate } from '@/lib/datetime'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import {
  suggestScheduleAllocations,
  type ResolvedPaymentScheduleItem,
} from './bsale-financial-balance-resolver'
import {
  amountToEditableString,
  formatFinancialClp,
  resolveDefaultPaymentAmountText,
  resolveOperationIdForAttempt,
  validatePaymentFormDraft,
  type OperationAttemptTracker,
  type PaymentMovementMode,
} from './financial-detail-model'
import {
  CXP_PAYMENT_METHOD_OPTIONS,
  type CxpPaymentMethod,
  type InvoicePaymentBalanceSummary,
  type InvoicePaymentRecord,
  type PaymentOriginAccount,
  type PriorPaymentStatus,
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

function createOperationUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

interface InvoicePaymentFormProps {
  invoiceId?: string | null
  bsaleDocumentId?: number | null
  supplierId?: string | null
  requireOriginAccount?: boolean
  scheduleItems?: ResolvedPaymentScheduleItem[]
  currentBalance: number
  priorPaymentStatus?: PriorPaymentStatus | null
  historicalBalanceCutoffDate?: string | null
  onPaymentRegistered: (result: {
    invoiceId: string
    payment: InvoicePaymentRecord
    balance: InvoicePaymentBalanceSummary
    idempotentReplay: boolean
    message: string
  }) => void
}

/**
 * Formulario reutilizable para registrar pago total o abono sobre una obligación,
 * con soporte para cuenta de origen, medio de pago, comprobante y asignación a programaciones CxP-08.
 */
export function InvoicePaymentForm({
  invoiceId,
  bsaleDocumentId,
  supplierId,
  requireOriginAccount = false,
  scheduleItems = [],
  currentBalance,
  priorPaymentStatus,
  historicalBalanceCutoffDate,
  onPaymentRegistered,
}: InvoicePaymentFormProps) {
  const todaySantiago = todaySantiagoCivilDate()
  const [movementMode, setMovementMode] = useState<PaymentMovementMode>('FULL')
  const [amountText, setAmountText] = useState(() =>
    resolveDefaultPaymentAmountText('FULL', currentBalance),
  )
  const [paymentDate, setPaymentDate] = useState(todaySantiago)
  const [referenceText, setReferenceText] = useState('')
  const [accounts, setAccounts] = useState<PaymentOriginAccount[]>([])
  const [originAccountId, setOriginAccountId] = useState('')
  const [paymentMethod, setPaymentMethod] =
    useState<CxpPaymentMethod>('TRANSFER')
  const [bankReference, setBankReference] = useState('')
  const [voucherFile, setVoucherFile] = useState<File | null>(null)
  const activeSchedules = useMemo(
    () =>
      scheduleItems.filter(
        s => s.status === 'ACTIVE' && s.remainingAmountClp > 0,
      ),
    [scheduleItems],
  )
  const [allocationsById, setAllocationsById] = useState<
    Record<string, string>
  >(() => {
    const suggested = suggestScheduleAllocations(scheduleItems, currentBalance)
    const map: Record<string, string> = {}
    for (const s of suggested) {
      if (s.suggestedAmountClp > 0) {
        map[s.scheduleId] = String(s.suggestedAmountClp)
      }
    }
    return map
  })
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [formNotice, setFormNotice] = useState<string | null>(null)
  const attemptRef = useRef<OperationAttemptTracker | null>(null)

  useEffect(() => {
    if (!supplierId && !requireOriginAccount) return
    let active = true
    getCxpPaymentOriginAccounts().then(res => {
      if (!active || !res.ok) return
      setAccounts(res.accounts)
      if (res.accounts.length > 0) {
        setOriginAccountId(prev => prev || res.accounts[0].id)
      }
    })
    return () => {
      active = false
    }
  }, [supplierId, requireOriginAccount])

  function syncSuggestedAllocations(nextAmount: number) {
    if (!Number.isFinite(nextAmount) || nextAmount <= 0) return
    const suggested = suggestScheduleAllocations(scheduleItems, nextAmount)
    const map: Record<string, string> = {}
    for (const s of suggested) {
      if (s.suggestedAmountClp > 0) {
        map[s.scheduleId] = String(s.suggestedAmountClp)
      }
    }
    setAllocationsById(map)
  }

  function handleSelectMode(nextMode: PaymentMovementMode) {
    setMovementMode(nextMode)
    setFormError(null)
    setFormNotice(null)
    if (nextMode === 'FULL') {
      setAmountText(amountToEditableString(currentBalance))
      syncSuggestedAllocations(currentBalance)
    } else if (amountText.trim() === amountToEditableString(currentBalance)) {
      setAmountText('')
      setAllocationsById({})
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if ((!invoiceId && !bsaleDocumentId) || isSubmitting) return

    setFormError(null)
    setFormNotice(null)

    const validation = validatePaymentFormDraft({
      mode: movementMode,
      amountText,
      paymentDate,
      referenceText,
      currentBalance,
      todaySantiago,
      priorPaymentStatus,
      historicalBalanceCutoffDate,
    })

    if (!validation.ok) {
      setFormError(validation.error)
      return
    }

    const signature = [
      invoiceId ?? `bsale:${bsaleDocumentId}`,
      movementMode,
      validation.amount,
      validation.paymentDate,
      validation.reference ?? '',
    ].join('|')
    const tracker = resolveOperationIdForAttempt(
      attemptRef.current,
      signature,
      createOperationUuid,
    )
    attemptRef.current = tracker

    if ((supplierId || requireOriginAccount) && !originAccountId) {
      setFormError('Seleccione una cuenta de origen.')
      return
    }
    if ((supplierId || requireOriginAccount) && !paymentMethod) {
      setFormError('Seleccione un medio de pago.')
      return
    }

    setIsSubmitting(true)
    try {
      if (supplierId && originAccountId) {
        const scheduleAllocations: Array<{
          schedule_id: string
          amount: number
        }> = []
        let allocSum = 0
        for (const s of activeSchedules) {
          const raw = Number(allocationsById[s.id] ?? 0)
          if (Number.isFinite(raw) && raw > 0) {
            const rounded = Math.round(raw)
            if (rounded > s.remainingAmountClp) {
              setFormError(
                `La asignación a la cuota del ${formatCivilDate(s.scheduledPaymentDate)} excede su pendiente.`,
              )
              return
            }
            allocSum += rounded
            scheduleAllocations.push({ schedule_id: s.id, amount: rounded })
          }
        }
        if (allocSum > validation.amount) {
          setFormError(
            'La suma asignada a programaciones no puede superar el monto del pago.',
          )
          return
        }

        const formData = new FormData()
        formData.set('operationId', tracker.operationId)
        formData.set('supplierId', supplierId)
        formData.set('paymentDate', validation.paymentDate)
        formData.set('originAccountId', originAccountId)
        formData.set('paymentMethod', paymentMethod)
        if (bankReference.trim()) {
          formData.set('bankReference', bankReference.trim())
        }
        if (validation.reference) {
          formData.set('notes', validation.reference)
        }
        formData.set(
          'distributions',
          JSON.stringify([
            {
              invoice_id: invoiceId ?? null,
              bsale_document_id: bsaleDocumentId ?? null,
              amount: validation.amount,
              ...(scheduleAllocations.length > 0
                ? { schedule_allocations: scheduleAllocations }
                : {}),
            },
          ]),
        )
        if (voucherFile) {
          formData.set('voucherFile', voucherFile)
        }

        const groupedRes = await registerGroupedCxpPayment(formData)
        if (!groupedRes.ok) {
          setFormError(groupedRes.error)
          if (!groupedRes.uncertainOutcome) {
            attemptRef.current = null
          }
          return
        }

        const firstPayment = groupedRes.payments[0] as unknown as
          | InvoicePaymentRecord
          | undefined
        const nextBalance = Math.max(currentBalance - validation.amount, 0)
        attemptRef.current = null
        setReferenceText('')
        setBankReference('')
        setVoucherFile(null)
        const nextMode: PaymentMovementMode = 'FULL'
        setMovementMode(nextMode)
        setAmountText(resolveDefaultPaymentAmountText(nextMode, nextBalance))

        const label = movementMode === 'FULL' ? 'Pago' : 'Abono'
        const msg = groupedRes.idempotentReplay
          ? `${label} ya estaba registrado (confirmación idempotente).`
          : `${label} de ${formatFinancialClp(validation.amount, { allowDecimals: true })} registrado correctamente.`

        setFormNotice(msg)
        if (firstPayment) {
          onPaymentRegistered({
            invoiceId: firstPayment.invoice_id,
            payment: firstPayment,
            balance: {
              invoice_id: firstPayment.invoice_id,
              company_id: firstPayment.company_id,
              validation_status: 'VALIDATED',
              total_amount: null,
              prior_payment_status: priorPaymentStatus ?? 'NO_PRIOR_PAYMENTS',
              historical_initial_balance: null,
              historical_balance_cutoff_date:
                historicalBalanceCutoffDate ?? null,
              initial_balance: null,
              prior_paid_amount: null,
              module_paid_amount: validation.amount,
              total_paid_amount: null,
              current_balance: nextBalance,
              payment_count: 1,
              reversed_payment_count: 0,
              reversed_amount: 0,
              is_fully_paid: nextBalance === 0,
              can_register_payment: nextBalance > 0,
            },
            idempotentReplay: groupedRes.idempotentReplay,
            message: msg,
          })
        }
        return
      }

      const result = await registerInvoicePayment({
        invoiceId: invoiceId ?? '',
        bsaleDocumentId: !invoiceId ? bsaleDocumentId : undefined,
        paymentDate: validation.paymentDate,
        amount: validation.amount,
        reference: validation.reference,
        operationId: tracker.operationId,
        ...(requireOriginAccount
          ? {
              originAccountId,
              paymentMethod,
            }
          : {}),
      })

      if (!result.ok) {
        setFormError(result.error)
        if (!result.uncertainOutcome) {
          attemptRef.current = null
        }
        return
      }

      attemptRef.current = null
      setReferenceText('')
      const nextMode: PaymentMovementMode = 'FULL'
      setMovementMode(nextMode)
      setAmountText(
        resolveDefaultPaymentAmountText(nextMode, result.balance.current_balance),
      )

      const label = movementMode === 'FULL' ? 'Pago' : 'Abono'
      const msg = result.idempotentReplay
        ? `${label} ya estaba registrado (confirmación idempotente).`
        : `${label} de ${formatFinancialClp(result.payment.amount, { allowDecimals: true })} registrado correctamente.`

      setFormNotice(msg)
      onPaymentRegistered({
        invoiceId: result.payment.invoice_id,
        payment: result.payment,
        balance: result.balance,
        idempotentReplay: result.idempotentReplay,
        message: msg,
      })
    } catch {
      setFormError(
        'Error de conexión al registrar el movimiento. Puede reintentar sin riesgo de duplicar.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="rounded-lg border border-theme-border bg-theme-surface p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-theme-text">
          <CreditCard className="h-3.5 w-3.5 text-theme-accent" />
          <span>Registrar pago o abono</span>
        </h4>

        <div
          role="group"
          aria-label="Tipo de movimiento de pago"
          className="inline-flex rounded-md border border-theme-border bg-theme-bg p-0.5 text-[11px] font-semibold"
        >
          <button
            type="button"
            onClick={() => handleSelectMode('FULL')}
            disabled={isSubmitting}
            className={cn(
              'rounded px-2.5 py-0.5 transition-colors',
              movementMode === 'FULL'
                ? 'bg-theme-accent text-white shadow-2xs'
                : 'text-theme-text-muted hover:text-theme-text',
            )}
          >
            Pago total
          </button>
          <button
            type="button"
            onClick={() => handleSelectMode('PARTIAL')}
            disabled={isSubmitting}
            className={cn(
              'rounded px-2.5 py-0.5 transition-colors',
              movementMode === 'PARTIAL'
                ? 'bg-theme-accent text-white shadow-2xs'
                : 'text-theme-text-muted hover:text-theme-text',
            )}
          >
            Abono
          </button>
        </div>
      </div>

      <form onSubmit={e => void handleSubmit(e)} className="space-y-2">
        <div className="grid grid-cols-12 gap-2">
          <label className="col-span-4 block">
            <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
              Monto (CLP)
            </span>
            <ClpAmountInput
              value={parseClpDigitsInput(amountText)}
              disabled={isSubmitting}
              onChangeValue={next => {
                setAmountText(next === null ? '' : String(next))
                setFormError(null)
                const n = Math.round(next ?? Number.NaN)
                if (Number.isFinite(n) && n > 0) {
                  syncSuggestedAllocations(n)
                }
              }}
              placeholder={
                movementMode === 'FULL'
                  ? amountToEditableString(currentBalance)
                  : 'Ej. 150000'
              }
              className={cn(erpInputClass, 'h-7 w-full px-2 text-xs font-semibold tabular-nums')}
            />
          </label>

          <label className="col-span-4 block">
            <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
              Fecha efectiva
            </span>
            <input
              type="date"
              value={paymentDate}
              max={todaySantiago}
              min={
                priorPaymentStatus === 'PARTIAL_PRIOR_PAYMENTS' &&
                historicalBalanceCutoffDate
                  ? historicalBalanceCutoffDate
                  : undefined
              }
              disabled={isSubmitting}
              onChange={e => {
                setPaymentDate(e.target.value)
                setFormError(null)
              }}
              className={cn(erpInputClass, 'h-7 w-full px-2 text-xs tabular-nums')}
            />
          </label>

          <label className="col-span-4 block">
            <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
              Referencia (opcional)
            </span>
            <input
              type="text"
              value={referenceText}
              maxLength={500}
              disabled={isSubmitting}
              onChange={e => {
                setReferenceText(e.target.value)
                setFormError(null)
              }}
              placeholder="TEF, cartola u obs."
              className={cn(erpInputClass, 'h-7 w-full px-2 text-xs')}
            />
          </label>
        </div>

        {(supplierId || requireOriginAccount) && (
          <div className="grid grid-cols-12 gap-2">
            <label className="col-span-4 block">
              <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                Cuenta de origen
              </span>
              <select
                value={originAccountId}
                disabled={isSubmitting}
                onChange={e => {
                  setOriginAccountId(e.target.value)
                  setFormError(null)
                }}
                className={cn(erpSelectClass, 'h-7 w-full px-2 text-xs')}
              >
                {accounts.length === 0 && <option value="">Cargando…</option>}
                {accounts.map(acc => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="col-span-4 block">
              <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                Medio de pago
              </span>
              <select
                value={paymentMethod}
                disabled={isSubmitting}
                onChange={e => {
                  setPaymentMethod(e.target.value as CxpPaymentMethod)
                  setFormError(null)
                }}
                className={cn(erpSelectClass, 'h-7 w-full px-2 text-xs')}
              >
                {CXP_PAYMENT_METHOD_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            {supplierId && (
              <label className="col-span-4 block">
                <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                  Comprobante (opc.)
                </span>
                <div className="flex items-center gap-1">
                  <label className="inline-flex h-7 flex-1 cursor-pointer items-center gap-1 truncate rounded border border-theme-border bg-theme-bg px-2 text-[11px] text-theme-text hover:bg-theme-surface-hover">
                    <Paperclip className="h-3 w-3 shrink-0" />
                    <span className="truncate">
                      {voucherFile ? voucherFile.name : 'Adjuntar'}
                    </span>
                    <input
                      type="file"
                      accept="application/pdf,image/jpeg,image/png,image/webp"
                      className="hidden"
                      onChange={e => {
                        setVoucherFile(e.target.files?.[0] ?? null)
                        setFormError(null)
                      }}
                    />
                  </label>
                </div>
              </label>
            )}
          </div>
        )}

        {supplierId && activeSchedules.length > 0 && (
          <div className="rounded border border-theme-border bg-theme-bg/50 px-2.5 py-1.5 space-y-1">
            <p className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
              Distribución en programaciones CxP-08 (sugerida, editable)
            </p>
            <div className="space-y-1">
              {activeSchedules.map(s => (
                <div
                  key={s.id}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="tabular-nums text-theme-text-muted">
                    {formatCivilDate(s.scheduledPaymentDate)} · pend.{' '}
                    {formatFinancialClp(s.remainingAmountClp)}
                  </span>
                  <ClpAmountInput
                    value={parseClpDigitsInput(allocationsById[s.id] ?? '')}
                    disabled={isSubmitting}
                    onChangeValue={next => {
                      setFormError(null)
                      setAllocationsById(prev => ({
                        ...prev,
                        [s.id]: next === null ? '' : String(next),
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
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-theme-text-muted">
            Saldo vigente:{' '}
            <strong className="font-semibold tabular-nums text-theme-text">
              {formatFinancialClp(currentBalance, { allowDecimals: true })}
            </strong>
            {priorPaymentStatus === 'PARTIAL_PRIOR_PAYMENTS' &&
              historicalBalanceCutoffDate && (
                <span>
                  {' '}
                  · Posterior a corte {formatCivilDate(historicalBalanceCutoffDate)}
                </span>
              )}
          </span>

          <button
            type="submit"
            disabled={isSubmitting}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-theme-accent px-3 text-xs font-semibold text-white transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Registrando…</span>
              </>
            ) : (
              <span>
                {movementMode === 'FULL' ? 'Registrar pago' : 'Registrar abono'}
              </span>
            )}
          </button>
        </div>
      </form>

      {formError && (
        <div
          role="alert"
          className="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs font-medium text-red-700 dark:text-red-300"
        >
          {formError}
        </div>
      )}

      {formNotice && (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-800 dark:text-emerald-200">
          {formNotice}
        </div>
      )}
    </div>
  )
}
