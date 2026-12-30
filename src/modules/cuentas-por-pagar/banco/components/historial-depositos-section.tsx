'use client'

import { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { voidBankDocumentDeposit } from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankDocumentDeposit,
  BankDocumentDepositVoidResult,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import { formatClp } from '../banco-formatters'

function formatDate(value: string): string {
  const [datePart] = value.split('T')
  const [year, month, day] = datePart.split('-')
  return year && month && day ? `${day}/${month}/${year}` : value
}

function formatUpdatedTime(timestamp: number | null): string {
  if (!timestamp) return '—'
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(timestamp))
}

interface HistorialDepositosSectionProps {
  deposits: BankDocumentDeposit[]
  loading: boolean
  error: string | null
  lastUpdatedAt: number | null
  onRefresh: () => Promise<void>
  onVoided: (depositId: string, result: BankDocumentDepositVoidResult) => void
}

export function HistorialDepositosSection({
  deposits,
  loading,
  error,
  lastUpdatedAt,
  onRefresh,
  onVoided,
}: HistorialDepositosSectionProps) {
  const [voidTarget, setVoidTarget] = useState<BankDocumentDeposit | null>(null)
  const [reason, setReason] = useState('')
  const [voidError, setVoidError] = useState<string | null>(null)
  const [voiding, setVoiding] = useState(false)

  const openVoidModal = (deposit: BankDocumentDeposit) => {
    setVoidTarget(deposit)
    setReason('')
    setVoidError(null)
  }

  const closeVoidModal = () => {
    if (voiding) return
    setVoidTarget(null)
    setReason('')
    setVoidError(null)
  }

  const handleConfirmVoid = async () => {
    if (!voidTarget) return
    if (!reason.trim()) {
      setVoidError('El motivo de anulación es obligatorio.')
      return
    }
    setVoiding(true)
    setVoidError(null)
    const result = await voidBankDocumentDeposit({
      depositId: voidTarget.id,
      reason: reason.trim(),
    })
    if (!result.ok) {
      setVoidError(result.error)
      setVoiding(false)
      return
    }
    toast.success('Depósito anulado. Los documentos vuelven a Pendiente de depósito.')
    onVoided(voidTarget.id, result.data)
    setVoiding(false)
    setVoidTarget(null)
    setReason('')
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border px-3 py-2.5">
          <div>
            <h2 className="text-xs font-bold text-theme-text">Historial de depósitos</h2>
            <p className="mt-0.5 text-[10.5px] text-theme-text-muted">
              {deposits.length} depósito{deposits.length === 1 ? '' : 's'} registrado{deposits.length === 1 ? '' : 's'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[10.5px] text-theme-text-muted">
              Actualizado {formatUpdatedTime(lastUpdatedAt)}
            </span>
            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={loading}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-theme-border px-2.5 text-xs font-semibold text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
              Actualizar
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full min-w-[1180px] text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-theme-border bg-theme-surface text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
              <tr>
                <th className="px-3 py-2.5">Fecha depósito</th>
                <th className="px-3 py-2.5">Cuenta destino</th>
                <th className="px-3 py-2.5">Referencia</th>
                <th className="px-3 py-2.5">Documentos asociados</th>
                <th className="px-3 py-2.5 text-right">Total esperado</th>
                <th className="px-3 py-2.5 text-right">Gasto autorizado</th>
                <th className="px-3 py-2.5 text-right">Depositado</th>
                <th className="px-3 py-2.5">Diferencia</th>
                <th className="px-3 py-2.5">Estado</th>
                <th className="px-3 py-2.5 text-right">Acción</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-theme-border/70">
              {loading && deposits.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-3 py-10 text-center text-theme-text-muted">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Cargando historial de depósitos…
                    </span>
                  </td>
                </tr>
              ) : deposits.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-3 py-10 text-center text-theme-text-muted">
                    Aún no hay depósitos registrados.
                  </td>
                </tr>
              ) : (
                deposits.map(deposit => (
                  <tr
                    key={deposit.id}
                    className={cn(
                      'align-top transition-colors hover:bg-theme-text/[0.025]',
                      deposit.status === 'VOIDED' && 'opacity-65',
                    )}
                  >
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-theme-text">
                      {formatDate(deposit.deposit_date)}
                    </td>
                    <td className="px-3 py-2.5 font-semibold text-theme-text">{deposit.origin_account_name}</td>
                    <td className="max-w-[170px] px-3 py-2.5 text-theme-text-muted">
                      <p className="truncate" title={deposit.reference_number ?? undefined}>
                        {deposit.reference_number || '—'}
                      </p>
                    </td>
                    <td className="max-w-[330px] px-3 py-2.5">
                      <div className="flex max-h-28 flex-col gap-1 overflow-auto">
                        {deposit.documents.map(document => (
                          <div key={document.bsale_document_id} className="rounded border border-theme-border/70 bg-theme-text/[0.02] px-2 py-1">
                            <p className="font-semibold text-theme-text">
                              {document.document_type} {document.folio}
                              <span className="ml-1.5 font-mono font-normal text-theme-text-muted">{formatClp(document.document_amount)}</span>
                            </p>
                            <p className="truncate text-[10px] text-theme-text-muted" title={document.client_name}>{document.client_name}</p>
                          </div>
                        ))}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-theme-text">
                      {formatClp(deposit.expected_amount)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <p className="font-mono tabular-nums text-theme-text">{formatClp(deposit.authorized_expense_amount)}</p>
                      {deposit.authorized_expense_note && (
                        <p className="mt-0.5 max-w-[150px] truncate text-[10px] text-theme-text-muted" title={deposit.authorized_expense_note}>
                          {deposit.authorized_expense_note}
                        </p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-theme-text">
                      {formatClp(deposit.deposited_amount)}
                    </td>
                    <td className="px-3 py-2.5">
                      <DifferenceBadge deposit={deposit} />
                    </td>
                    <td className="px-3 py-2.5">
                      <span
                        className={cn(
                          'inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold',
                          deposit.status === 'VOIDED'
                            ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                            : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                        )}
                      >
                        {deposit.status === 'VOIDED' ? 'Anulado' : 'Registrado'}
                      </span>
                      {deposit.status === 'VOIDED' && deposit.void_reason && (
                        <p className="mt-1 max-w-[150px] truncate text-[10px] text-theme-text-muted" title={deposit.void_reason}>
                          {deposit.void_reason}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {deposit.status === 'ACTIVE' ? (
                        <button
                          type="button"
                          onClick={() => openVoidModal(deposit)}
                          className="rounded-lg border border-red-200 px-2.5 py-1 text-[11px] font-semibold text-red-600 hover:bg-red-50 dark:border-red-900/50 dark:text-red-300 dark:hover:bg-red-950/20"
                        >
                          Anular
                        </button>
                      ) : (
                        <span className="text-theme-text-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {voidTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="bank-void-deposit-title">
          <div className="w-full max-w-md rounded-xl border border-theme-border bg-theme-surface shadow-2xl">
            <header className="flex items-start justify-between gap-3 border-b border-theme-border px-5 py-4">
              <div>
                <h2 id="bank-void-deposit-title" className="text-sm font-bold text-theme-text">Anular depósito</h2>
                <p className="mt-0.5 text-[11px] text-theme-text-muted">
                  {formatDate(voidTarget.deposit_date)} · {voidTarget.origin_account_name} · {formatClp(voidTarget.deposited_amount)}
                </p>
              </div>
              <button type="button" onClick={closeVoidModal} disabled={voiding} className="rounded p-1 text-theme-text-muted hover:bg-theme-text/10" aria-label="Cerrar">
                <X className="h-4 w-4" />
              </button>
            </header>
            <div className="space-y-3 px-5 py-4 text-xs">
              <p className="text-theme-text-muted">
                Los documentos asociados volverán a quedar como <strong className="text-theme-text">Efectivo: Sí · Pendiente de depósito</strong>.
              </p>
              <label className="flex flex-col gap-1 font-semibold text-theme-text">
                Motivo de anulación <span className="text-red-600">*</span>
                <textarea
                  autoFocus
                  value={reason}
                  onChange={event => {
                    setReason(event.target.value)
                    setVoidError(null)
                  }}
                  disabled={voiding}
                  rows={3}
                  placeholder="Indica el motivo de la anulación…"
                  className={cn(erpInputClass, 'w-full resize-none px-2.5 py-2 text-xs font-normal')}
                />
              </label>
              {voidError && (
                <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">{voidError}</p>
              )}
            </div>
            <footer className="flex justify-end gap-2 border-t border-theme-border px-5 py-3">
              <button type="button" onClick={closeVoidModal} disabled={voiding} className="rounded-lg border border-theme-border px-3 py-2 text-xs font-bold text-theme-text disabled:opacity-50">
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmVoid()}
                disabled={voiding || !reason.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-2 text-xs font-bold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {voiding && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {voiding ? 'Anulando…' : 'Confirmar anulación'}
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  )
}

function DifferenceBadge({ deposit }: { deposit: BankDocumentDeposit }) {
  if (deposit.difference_type === 'NONE') {
    return (
      <div>
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-3 w-3" /> Cuadrado
        </span>
      </div>
    )
  }
  const isShortage = deposit.difference_type === 'FALTANTE'
  return (
    <div>
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold',
          isShortage
            ? 'bg-amber-500/10 text-amber-800 dark:text-amber-200'
            : 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
        )}
      >
        <AlertTriangle className="h-3 w-3" />
        {deposit.difference_type} {formatClp(Math.abs(deposit.difference_amount))}
      </span>
      {deposit.difference_note && (
        <p className="mt-1 max-w-[180px] truncate text-[10px] text-theme-text-muted" title={deposit.difference_note}>
          {deposit.difference_note}
        </p>
      )}
    </div>
  )
}
