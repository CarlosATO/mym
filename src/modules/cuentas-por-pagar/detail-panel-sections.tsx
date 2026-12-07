'use client'

import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Paperclip, RotateCcw } from 'lucide-react'
import { getCxpPaymentVoucherSignedUrl } from '@/app/actions/cuentas-por-pagar'
import { formatCivilDate } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import {
  CXP_PAYMENT_METHOD_OPTIONS,
  type InvoicePaymentRecord,
} from './types'

const PAYMENT_METHOD_LABEL_BY_CODE = new Map<string, string>(
  CXP_PAYMENT_METHOD_OPTIONS.map(o => [o.value, o.label]),
)

function formatClp(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '—'
  }
  return `$${Math.round(amount).toLocaleString('es-CL')}`
}

export function CollapsibleDetailSection({
  title,
  count,
  badge,
  defaultOpen = false,
  children,
}: {
  title: string
  count?: number | null
  badge?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <section className="px-3.5 py-2">
      <button
        type="button"
        onClick={() => setOpen(prev => !prev)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 py-0.5 text-left"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-theme-text-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-theme-text-muted" />
          )}
          <span className="text-[10.5px] font-bold uppercase tracking-wider text-theme-text">
            {title}
          </span>
          {typeof count === 'number' && (
            <span className="rounded bg-theme-bg px-1.5 py-0.2 text-[10px] font-semibold tabular-nums text-theme-text-muted">
              {count}
            </span>
          )}
        </div>
        {badge && <div className="shrink-0">{badge}</div>}
      </button>
      {open && <div className="mt-2 space-y-2">{children}</div>}
    </section>
  )
}

export function PaymentHistoryList({
  payments,
  activePaidClp,
  reversedClp,
  onStartReversal,
  canReverse,
}: {
  payments: InvoicePaymentRecord[]
  activePaidClp: number
  reversedClp: number
  onStartReversal?: (paymentId: string) => void
  canReverse?: boolean
}) {
  const [openingVoucherId, setOpeningVoucherId] = useState<string | null>(null)
  const [voucherError, setVoucherError] = useState<string | null>(null)

  const handleOpenVoucher = async (payment: InvoicePaymentRecord) => {
    if (!payment.voucher_storage_path) return
    setOpeningVoucherId(payment.id)
    setVoucherError(null)
    try {
      const res = await getCxpPaymentVoucherSignedUrl(
        payment.voucher_storage_path,
      )
      if ('error' in res) {
        setVoucherError(res.error)
        return
      }
      window.open(res.url, '_blank', 'noopener,noreferrer')
    } finally {
      setOpeningVoucherId(null)
    }
  }

  if (payments.length === 0) {
    return (
      <p className="text-[11px] text-theme-text-muted">
        Sin pagos ni abonos registrados en el módulo.
      </p>
    )
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-theme-bg/60 px-2.5 py-1 text-[10.5px]">
        <span className="text-theme-text-muted">
          Total vigente:{' '}
          <strong className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
            {formatClp(activePaidClp)}
          </strong>
        </span>
        {reversedClp > 0 && (
          <span className="text-theme-text-muted">
            Reversado:{' '}
            <strong className="font-semibold tabular-nums text-red-600 dark:text-red-400">
              {formatClp(reversedClp)}
            </strong>
          </span>
        )}
      </div>

      {voucherError && (
        <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
          {voucherError}
        </p>
      )}

      <div className="space-y-1">
        {payments.map(p => {
          const methodLabel = p.payment_method
            ? (PAYMENT_METHOD_LABEL_BY_CODE.get(p.payment_method) ??
              p.payment_method)
            : null
          const hasGroupedTotal =
            typeof p.batch_total_amount === 'number' &&
            Number.isFinite(p.batch_total_amount) &&
            Math.round(p.batch_total_amount) > Math.round(p.amount)
          const refText = p.bank_reference || p.reference

          return (
            <div
              key={p.id}
              className={cn(
                'rounded border px-2.5 py-1.5 text-[11px]',
                p.is_reversed
                  ? 'border-red-500/25 bg-red-500/[0.04] opacity-85'
                  : 'border-theme-border bg-theme-surface',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold tabular-nums text-theme-text">
                    {formatCivilDate(p.payment_date)}
                  </span>
                  {p.origin_account_name && (
                    <span className="rounded bg-theme-bg px-1.5 py-0.5 text-[10px] font-medium text-theme-text">
                      {p.origin_account_name}
                    </span>
                  )}
                  {methodLabel && (
                    <span className="rounded border border-theme-border px-1.5 py-0.5 text-[10px] text-theme-text-muted">
                      {methodLabel}
                    </span>
                  )}
                  <span
                    className={cn(
                      'rounded px-1.5 py-0.5 text-[9.5px] font-bold uppercase',
                      p.is_reversed
                        ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                        : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
                    )}
                  >
                    {p.is_reversed ? 'Reversado' : 'Vigente'}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <div className="text-right">
                    <span
                      className={cn(
                        'font-bold tabular-nums',
                        p.is_reversed
                          ? 'line-through text-theme-text-muted'
                          : 'text-theme-text',
                      )}
                    >
                      {formatClp(p.amount)}
                    </span>
                    {hasGroupedTotal && (
                      <span className="ml-1.5 text-[10px] tabular-nums text-theme-text-muted">
                        (Lote {formatClp(p.batch_total_amount)})
                      </span>
                    )}
                  </div>

                  {p.voucher_storage_path && (
                    <button
                      type="button"
                      disabled={openingVoucherId === p.id}
                      onClick={() => void handleOpenVoucher(p)}
                      title={p.voucher_file_name ?? 'Ver comprobante'}
                      className="inline-flex items-center gap-1 rounded border border-theme-border px-1.5 py-0.5 text-[10px] font-medium text-sky-700 hover:bg-theme-surface-hover dark:text-sky-400"
                    >
                      <Paperclip className="h-3 w-3" />
                      <span>Comprobante</span>
                    </button>
                  )}

                  {canReverse && !p.is_reversed && onStartReversal && (
                    <button
                      type="button"
                      onClick={() => onStartReversal(p.id)}
                      className="inline-flex items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-[10px] font-medium text-red-600 hover:bg-red-500/10 dark:text-red-400"
                      title="Anular pago mediante reversa auditada"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Anular</span>
                    </button>
                  )}
                </div>
              </div>

              {refText && (
                <p className="mt-0.5 truncate text-[10.5px] text-theme-text-muted">
                  Ref: {refText}
                </p>
              )}

              {p.is_reversed && p.reversal && (
                <p className="mt-0.5 text-[10.5px] text-red-700 dark:text-red-300">
                  Motivo reversa: {p.reversal.reason}
                </p>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
