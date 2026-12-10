'use client'

import { useState } from 'react'
import { CheckCircle2, X } from 'lucide-react'
import { recognizeManualDebts } from '@/app/actions/cuentas-por-pagar'
import { formatClp } from './validation-rules'

export interface RecognizeDebtTarget {
  reconciliationKey: string
  bsaleDocumentId: number
  folioTitle: string
  supplierDisplayName: string
  amountClp: number
}

export function RecognizeDebtModal({
  targets,
  onClose,
  onSuccess,
}: {
  targets: RecognizeDebtTarget[]
  onClose: () => void
  onSuccess: (result: {
    recognizedCount: number
    alreadyRecognizedCount: number
    invoiceIds: string[]
  }) => void
}) {
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (targets.length === 0) return null

  const totalAmountClp = targets.reduce((sum, t) => sum + Math.max(0, t.amountClp), 0)
  const distinctSuppliers = new Set(targets.map(t => t.supplierDisplayName)).size

  const handleConfirm = async () => {
    setSubmitting(true)
    setError(null)
    try {
      const res = await recognizeManualDebts(targets.map(t => t.bsaleDocumentId))
      if (!res.ok) {
        setError(res.error)
        return
      }
      onSuccess({
        recognizedCount: res.data.recognized_count,
        alreadyRecognizedCount: res.data.already_recognized_count,
        invoiceIds: res.data.invoice_ids,
      })
      onClose()
    } catch {
      setError('No se pudo reconocer la deuda seleccionada.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="recognize-debt-modal-title"
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
    >
      <div className="w-full max-w-md rounded-lg border border-theme-border bg-theme-surface shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-theme-border px-4 py-3">
          <div className="min-w-0">
            <h3
              id="recognize-debt-modal-title"
              className="text-sm font-semibold text-theme-text"
            >
              Confirmar reconocimiento de deuda
            </h3>
            <p className="truncate text-[11px] text-theme-text-muted">
              {targets.length === 1
                ? `${targets[0].folioTitle} · ${targets[0].supplierDisplayName}`
                : `${targets.length} facturas · ${distinctSuppliers} proveedor(es)`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar modal"
            className="rounded p-1 text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 px-4 py-3 text-xs">
          <div className="grid grid-cols-2 gap-2 rounded border border-theme-border bg-theme-bg/60 p-2.5">
            <div>
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                Facturas a reconocer
              </span>
              <span className="text-sm font-bold tabular-nums text-theme-text">
                {targets.length}
              </span>
            </div>
            <div className="text-right">
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                Monto total
              </span>
              <span className="text-sm font-bold tabular-nums text-sky-700 dark:text-sky-400">
                {formatClp(totalAmountClp)}
              </span>
            </div>
          </div>

          {targets.length > 1 && (
            <div className="max-h-36 overflow-y-auto rounded border border-theme-border divide-y divide-theme-border/60 text-[11px]">
              {targets.map(t => (
                <div
                  key={t.reconciliationKey}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                >
                  <span className="truncate text-theme-text">
                    <span className="font-mono font-medium">{t.folioTitle}</span>{' '}
                    · {t.supplierDisplayName}
                  </span>
                  <span className="shrink-0 font-semibold tabular-nums text-theme-text">
                    {formatClp(t.amountClp)}
                  </span>
                </div>
              ))}
            </div>
          )}

          <p className="text-[11px] leading-relaxed text-theme-text-muted">
            Las facturas pasarán a <strong className="text-theme-text">Por pagar</strong> sin exigir fecha de vencimiento ni recepción de Bodega. No se registrarán pagos ni programaciones ni se modificará Bsale.
          </p>

          {error && (
            <p className="rounded border border-red-300 bg-red-50 px-2.5 py-1.5 text-[11px] font-medium text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-theme-border px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 items-center rounded border border-theme-border bg-theme-surface px-3 text-xs font-medium text-theme-text hover:bg-theme-bg"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex h-7 items-center gap-1.5 rounded bg-amber-600 px-3 text-xs font-semibold text-white hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>{submitting ? 'Reconociendo…' : 'Reconocer deuda'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
