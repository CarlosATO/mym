'use client'

import { useRef, useState } from 'react'
import { CreditCard, Loader2 } from 'lucide-react'
import { registerInvoicePayment } from '@/app/actions/cuentas-por-pagar'
import { formatCivilDate } from '@/lib/datetime'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import {
  amountToEditableString,
  formatFinancialClp,
  resolveDefaultPaymentAmountText,
  resolveOperationIdForAttempt,
  validatePaymentFormDraft,
  type OperationAttemptTracker,
  type PaymentMovementMode,
} from './financial-detail-model'
import type {
  InvoicePaymentBalanceSummary,
  InvoicePaymentRecord,
  PriorPaymentStatus,
} from './types'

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
 * Formulario reutilizable para registrar pago total o abono sobre una factura,
 * incorporándola automáticamente en el primer pago si aún no existe en CxP.
 */
export function InvoicePaymentForm({
  invoiceId,
  bsaleDocumentId,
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
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [formNotice, setFormNotice] = useState<string | null>(null)
  const attemptRef = useRef<OperationAttemptTracker | null>(null)

  function handleSelectMode(nextMode: PaymentMovementMode) {
    setMovementMode(nextMode)
    setFormError(null)
    setFormNotice(null)
    if (nextMode === 'FULL') {
      setAmountText(amountToEditableString(currentBalance))
    } else if (amountText.trim() === amountToEditableString(currentBalance)) {
      setAmountText('')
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

    setIsSubmitting(true)
    try {
      const result = await registerInvoicePayment({
        invoiceId: invoiceId ?? '',
        bsaleDocumentId: !invoiceId ? bsaleDocumentId : undefined,
        paymentDate: validation.paymentDate,
        amount: validation.amount,
        reference: validation.reference,
        operationId: tracker.operationId,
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
            <input
              type="text"
              inputMode="numeric"
              value={amountText}
              disabled={isSubmitting}
              onChange={e => {
                setAmountText(e.target.value)
                setFormError(null)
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
