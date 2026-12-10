'use client'

import { useState } from 'react'
import { X } from 'lucide-react'
import { setInvoiceDueDate } from '@/app/actions/cuentas-por-pagar'
import { formatCivilDate } from '@/lib/datetime'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import type { ResolvedInvoiceDueDateInfo } from './bsale-financial-balance-resolver'

export interface DueDateModalTarget {
  reconciliationKey: string
  folioTitle: string
  supplierDisplayName: string
  issueDate: string | null
  candidateId: string | null
  invoiceId: string | null
  bsaleDocumentId: number | null
  dueDateInfo: ResolvedInvoiceDueDateInfo | null
}

export function DueDateEditModal({
  target,
  onClose,
  onSaved,
}: {
  target: DueDateModalTarget | null
  onClose: () => void
  onSaved: (result: {
    reconciliationKey: string
    dueDateInfo: ResolvedInvoiceDueDateInfo
    cxpInvoiceId: string | null
  }) => void
}) {
  if (!target) return null
  return (
    <DueDateEditModalContent
      key={`${target.reconciliationKey}:${target.dueDateInfo?.dueDate ?? ''}:${target.dueDateInfo?.suggestedDueDate ?? ''}`}
      target={target}
      onClose={onClose}
      onSaved={onSaved}
    />
  )
}

function DueDateEditModalContent({
  target,
  onClose,
  onSaved,
}: {
  target: DueDateModalTarget
  onClose: () => void
  onSaved: (result: {
    reconciliationKey: string
    dueDateInfo: ResolvedInvoiceDueDateInfo
    cxpInvoiceId: string | null
  }) => void
}) {
  const initialDate =
    target.dueDateInfo?.dueDate ?? target.dueDateInfo?.suggestedDueDate ?? ''
  const [dueDateDraft, setDueDateDraft] = useState(initialDate)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const currentSource = target.dueDateInfo?.source ?? null
  const isConfirmed = currentSource === 'SAVED' || currentSource === 'MANUAL'
  const hasReferential =
    Boolean(target.dueDateInfo?.dueDate) && !isConfirmed
  const isConfirmingUnchangedReferential =
    hasReferential && dueDateDraft === target.dueDateInfo?.dueDate

  const handleSubmit = async () => {
    if (!dueDateDraft) {
      setError('Seleccione una fecha de vencimiento válida.')
      return
    }
    if (target.issueDate && dueDateDraft < target.issueDate) {
      setError(
        `El vencimiento no puede ser anterior a la emisión (${formatCivilDate(target.issueDate)}).`,
      )
      return
    }
    setSaving(true)
    setError(null)
    try {
      const candidateId = target.candidateId ?? undefined
      const invoiceId = target.invoiceId ?? undefined
      const res = await setInvoiceDueDate({
        candidateId,
        invoiceId,
        bsaleDocumentId:
          target.bsaleDocumentId !== null ? target.bsaleDocumentId : undefined,
        dueDate: dueDateDraft,
      })
      if (!res.ok) {
        setError(res.error)
        return
      }
      const nextDueDateInfo: ResolvedInvoiceDueDateInfo = {
        ...(target.dueDateInfo ?? {
          dueDate: dueDateDraft,
          suggestedDueDate: null,
          source: 'MANUAL',
          sourceLabel: 'Confirmado manualmente',
          creditDaysApplied: null,
          rawTermsSummary: null,
          hasAmbiguousPurchaseOrderTerms: false,
          canEditDueDate: true,
        }),
        dueDate: dueDateDraft,
        source: 'MANUAL',
        sourceLabel: 'Confirmado manualmente',
        canEditDueDate: true,
      }
      onSaved({
        reconciliationKey: target.reconciliationKey,
        dueDateInfo: nextDueDateInfo,
        cxpInvoiceId: res.data.invoice_id ?? target.invoiceId ?? null,
      })
      onClose()
    } catch {
      setError('No se pudo guardar la fecha de vencimiento.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="due-date-modal-title"
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
    >
      <div className="w-full max-w-sm rounded-lg border border-theme-border bg-theme-surface shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-theme-border px-4 py-3">
          <div className="min-w-0">
            <h3
              id="due-date-modal-title"
              className="text-sm font-semibold text-theme-text"
            >
              Editar vencimiento
            </h3>
            <p className="truncate text-[11px] text-theme-text-muted">
              {target.folioTitle} · {target.supplierDisplayName}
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
          <div className="flex items-center justify-between gap-2 rounded border border-theme-border bg-theme-bg/60 px-2.5 py-2">
            <div>
              <span className="text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                Estado actual
              </span>
              <div className="mt-0.5 flex items-center gap-1.5">
                {isConfirmed ? (
                  <span className="inline-flex items-center rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800 dark:bg-sky-900/40 dark:text-sky-300">
                    Confirmado
                  </span>
                ) : hasReferential ? (
                  <span className="inline-flex items-center rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                    Referencial ({target.dueDateInfo?.sourceLabel})
                  </span>
                ) : (
                  <span className="inline-flex items-center rounded border border-theme-border bg-theme-surface px-1.5 py-0.5 text-[10px] font-semibold text-theme-text-muted">
                    Por confirmar
                  </span>
                )}
              </div>
            </div>
            <div className="text-right tabular-nums">
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                Emisión
              </span>
              <span className="text-[11px] font-medium text-theme-text">
                {target.issueDate ? formatCivilDate(target.issueDate) : '—'}
              </span>
            </div>
          </div>

          <div>
            <label
              htmlFor="cxp-due-date-modal-input"
              className="mb-1 block text-[11px] font-semibold text-theme-text-muted"
            >
              Fecha de vencimiento
            </label>
            <input
              id="cxp-due-date-modal-input"
              type="date"
              min={target.issueDate ?? undefined}
              value={dueDateDraft}
              onChange={e => {
                setDueDateDraft(e.target.value)
                setError(null)
              }}
              className={cn(erpInputClass, 'h-8 w-full px-2.5 text-xs tabular-nums')}
            />
            {hasReferential && (
              <p className="mt-1 text-[11px] text-theme-text-muted">
                Puedes confirmar la fecha referencial tal cual o ajustarla a una fecha distinta.
              </p>
            )}
          </div>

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
            disabled={saving || !dueDateDraft}
            onClick={() => void handleSubmit()}
            className="inline-flex h-7 items-center gap-1.5 rounded bg-sky-600 px-3 text-xs font-semibold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving
              ? 'Guardando…'
              : isConfirmingUnchangedReferential
                ? 'Confirmar fecha'
                : 'Guardar'}
          </button>
        </div>
      </div>
    </div>
  )
}
