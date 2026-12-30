'use client'

import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Search,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { registerBankDocumentDeposit } from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankBsaleCashDocument,
  BankDestinationAccount,
  BankDocumentDeposit,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { todayInSantiago } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import {
  formatClp,
  formatClpInput,
  formatClpSigned,
  parseClpInput,
  sanitizeClpDigits,
} from '../banco-formatters'

function formatDate(value: string): string {
  const [year, month, day] = value.split('-')
  return year && month && day ? `${day}/${month}/${year}` : value
}

interface RegistrarDepositoDocumentosModalProps {
  documents: BankBsaleCashDocument[]
  accounts: BankDestinationAccount[]
  accountsLoading: boolean
  accountsError: string | null
  onClose: () => void
  onRegistered: (deposit: BankDocumentDeposit) => void
}

export function RegistrarDepositoDocumentosModal({
  documents,
  accounts,
  accountsLoading,
  accountsError,
  onClose,
  onRegistered,
}: RegistrarDepositoDocumentosModalProps) {
  const pendingDocuments = useMemo(
    () =>
      documents.filter(
        document =>
          document.is_cash && document.deposit_status === 'PENDING',
      ),
    [documents],
  )
  const [selectedIds, setSelectedIds] = useState<Set<number>>(
    () => new Set(pendingDocuments.map(document => document.bsale_document_id)),
  )
  const [search, setSearch] = useState('')
  const [accountId, setAccountId] = useState('')
  const [depositDate, setDepositDate] = useState(() => todayInSantiago())
  const [referenceNumber, setReferenceNumber] = useState('')
  const [expenseDigits, setExpenseDigits] = useState('')
  const [expenseNote, setExpenseNote] = useState('')
  const [depositedDigits, setDepositedDigits] = useState('')
  const [depositedTouched, setDepositedTouched] = useState(false)
  const [differenceNote, setDifferenceNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const filteredDocuments = useMemo(() => {
    const normalized = search.trim().toLowerCase()
    if (!normalized) return pendingDocuments
    return pendingDocuments.filter(
      document =>
        document.folio.toLowerCase().includes(normalized) ||
        document.client_name.toLowerCase().includes(normalized),
    )
  }, [pendingDocuments, search])

  const selectedDocuments = useMemo(
    () =>
      pendingDocuments.filter(document =>
        selectedIds.has(document.bsale_document_id),
      ),
    [pendingDocuments, selectedIds],
  )
  const expectedAmount = useMemo(
    () =>
      selectedDocuments.reduce(
        (sum, document) => sum + Number(document.total_amount || 0),
        0,
      ),
    [selectedDocuments],
  )
  const allPendingSelected =
    pendingDocuments.length > 0 &&
    selectedDocuments.length === pendingDocuments.length

  const effectiveAccountId = accountId || accounts[0]?.id || ''
  const expenseAmount = parseClpInput(expenseDigits) ?? 0
  const netExpected = expectedAmount - expenseAmount
  const effectiveDepositedDigits = depositedTouched
    ? depositedDigits
    : selectedDocuments.length > 0
      ? String(Math.max(0, netExpected))
      : ''
  const depositedAmount = parseClpInput(effectiveDepositedDigits) ?? 0
  const difference = depositedAmount - netExpected
  const hasDifference = difference !== 0
  const differenceType =
    difference < 0 ? 'FALTANTE' : difference > 0 ? 'SOBRANTE' : 'NONE'

  const toggleOne = (documentId: number) => {
    setSelectedIds(current => {
      const next = new Set(current)
      if (next.has(documentId)) next.delete(documentId)
      else next.add(documentId)
      return next
    })
    setError(null)
  }

  const toggleAll = () => {
    if (allPendingSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(
        new Set(pendingDocuments.map(document => document.bsale_document_id)),
      )
    }
    setError(null)
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    if (selectedDocuments.length === 0) {
      setError('Seleccione al menos un documento pendiente de depósito.')
      return
    }
    if (!effectiveAccountId) {
      setError('Seleccione la cuenta destino del depósito.')
      return
    }
    if (!depositDate) {
      setError('Ingrese la fecha del depósito.')
      return
    }
    if (!Number.isSafeInteger(expenseAmount) || expenseAmount < 0) {
      setError('El gasto autorizado debe ser un monto entero mayor o igual a 0.')
      return
    }
    if (expenseAmount > expectedAmount) {
      setError('El gasto autorizado no puede superar el total esperado.')
      return
    }
    if (!Number.isSafeInteger(depositedAmount) || depositedAmount <= 0) {
      setError('El monto realmente depositado debe ser un monto entero mayor a 0.')
      return
    }
    if (hasDifference && !differenceNote.trim()) {
      setError('Indique el motivo de la diferencia (faltante o sobrante).')
      return
    }

    setSaving(true)
    const result = await registerBankDocumentDeposit({
      originAccountId: effectiveAccountId,
      depositDate,
      referenceNumber: referenceNumber.trim() || null,
      bsaleDocumentIds: selectedDocuments.map(
        document => document.bsale_document_id,
      ),
      authorizedExpenseAmount: expenseAmount,
      authorizedExpenseNote: expenseNote.trim() || null,
      depositedAmount,
      differenceNote: differenceNote.trim() || null,
    })
    if (!result.ok) {
      setError(result.error)
      setSaving(false)
      return
    }
    toast.success('Depósito registrado.')
    onRegistered(result.data)
    setSaving(false)
    onClose()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bank-document-deposit-title"
    >
      <form
        onSubmit={handleSubmit}
        className="flex max-h-[95vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface shadow-2xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-theme-border px-5 py-4">
          <div>
            <h2 id="bank-document-deposit-title" className="text-base font-bold text-theme-text">
              Registrar depósito
            </h2>
            <p className="mt-0.5 text-xs text-theme-text-muted">
              Documentos marcados Efectivo: Sí pendientes de depósito · {selectedDocuments.length} de {pendingDocuments.length} seleccionados
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded p-1 text-theme-text-muted hover:bg-theme-text/10 hover:text-theme-text"
            aria-label="Cerrar"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <section className="rounded-lg border border-theme-border p-3">
            <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
                  Documentos disponibles
                </p>
                <p className="mt-0.5 text-[10.5px] text-theme-text-muted">
                  Solo documentos en memoria con Efectivo: Sí y estado Pendiente.
                </p>
              </div>
              <label className="relative min-w-56 flex-1">
                <span className="sr-only">Buscar documento por folio o cliente</span>
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-theme-text-muted" />
                <input
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                  placeholder="Buscar por folio o cliente…"
                  className={cn(erpInputClass, 'h-8 w-full pl-8 text-xs')}
                />
              </label>
            </div>

            <div className="max-h-64 overflow-auto rounded-lg border border-theme-border">
              <table className="w-full min-w-[720px] text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-theme-border bg-theme-surface text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
                  <tr>
                    <th className="w-28 px-3 py-2">
                      <label className="flex cursor-pointer items-center gap-2 normal-case tracking-normal">
                        <input
                          type="checkbox"
                          checked={allPendingSelected}
                          onChange={toggleAll}
                          className="h-3.5 w-3.5 accent-theme-accent"
                        />
                        Todos
                      </label>
                    </th>
                    <th className="px-3 py-2">Tipo</th>
                    <th className="px-3 py-2">Folio</th>
                    <th className="px-3 py-2">Cliente</th>
                    <th className="px-3 py-2">Fecha</th>
                    <th className="px-3 py-2 text-right">Monto</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-theme-border/70">
                  {filteredDocuments.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-theme-text-muted">
                        No hay documentos pendientes para el filtro.
                      </td>
                    </tr>
                  ) : (
                    filteredDocuments.map(document => {
                      const checked = selectedIds.has(document.bsale_document_id)
                      return (
                        <tr
                          key={document.bsale_document_id}
                          className={cn(
                            'transition-colors',
                            checked ? 'bg-theme-accent/[0.045]' : 'hover:bg-theme-text/[0.025]',
                          )}
                        >
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleOne(document.bsale_document_id)}
                              className="h-3.5 w-3.5 accent-theme-accent"
                              aria-label={`Seleccionar ${document.document_type} ${document.folio}`}
                            />
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={cn(
                                'inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold',
                                document.document_type === 'Factura'
                                  ? 'bg-sky-500/10 text-sky-700 dark:text-sky-300'
                                  : 'bg-violet-500/10 text-violet-700 dark:text-violet-300',
                              )}
                            >
                              {document.document_type}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-mono font-semibold text-theme-text">{document.folio}</td>
                          <td className="max-w-[260px] px-3 py-2">
                            <p className="truncate text-theme-text" title={document.client_name}>{document.client_name}</p>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 tabular-nums text-theme-text-muted">{formatDate(document.emission_date)}</td>
                          <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold tabular-nums text-theme-text">
                            {formatClp(document.total_amount)}
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid grid-cols-2 gap-2 rounded-lg border border-theme-accent/30 bg-theme-accent/[0.05] px-3 py-2.5">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">Total esperado</p>
              <p className="mt-0.5 font-mono text-base font-black tabular-nums text-theme-text">{formatClp(expectedAmount)}</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">Esperado neto de gasto</p>
              <p className="mt-0.5 font-mono text-base font-bold tabular-nums text-theme-text">{formatClp(netExpected)}</p>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 font-semibold text-theme-text">
              Cuenta destino
              <select
                value={effectiveAccountId}
                onChange={event => {
                  setAccountId(event.target.value)
                  setError(null)
                }}
                disabled={saving || accountsLoading || accounts.length === 0}
                required
                className={cn(erpSelectClass, 'h-9 w-full px-2.5 text-xs')}
              >
                {accounts.length === 0 ? (
                  <option value="">
                    {accountsLoading ? 'Cargando cuentas…' : 'Sin cuentas disponibles'}
                  </option>
                ) : (
                  accounts.map(account => (
                    <option key={account.id} value={account.id}>{account.name}</option>
                  ))
                )}
              </select>
            </label>
            <label className="flex flex-col gap-1 font-semibold text-theme-text">
              Fecha de depósito
              <input
                type="date"
                value={depositDate}
                onChange={event => setDepositDate(event.target.value)}
                disabled={saving}
                required
                className={cn(erpInputClass, 'h-9 w-full px-2.5 text-xs')}
              />
            </label>
          </div>

          {accountsError && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
              {accountsError}
            </p>
          )}

          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Referencia / comprobante
            <input
              value={referenceNumber}
              onChange={event => setReferenceNumber(event.target.value)}
              disabled={saving}
              placeholder="N.º de comprobante, transferencia o depósito"
              className={cn(erpInputClass, 'h-9 w-full px-2.5 text-xs font-normal')}
            />
          </label>

          <div className="rounded-lg border border-theme-border p-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">Gasto autorizado (opcional)</p>
            <div className="mt-2 grid gap-2.5 sm:grid-cols-[150px_minmax(0,1fr)]">
              <label className="flex flex-col gap-1 font-semibold text-theme-text">
                Monto
                <input
                  inputMode="numeric"
                  value={formatClpInput(expenseDigits)}
                  onChange={event => {
                    setExpenseDigits(sanitizeClpDigits(event.target.value, false))
                    setError(null)
                  }}
                  disabled={saving}
                  placeholder="$ 0"
                  className={cn(erpInputClass, 'h-9 w-full px-2.5 font-mono text-xs')}
                />
              </label>
              <label className="flex flex-col gap-1 font-semibold text-theme-text">
                Glosa / motivo
                <input
                  value={expenseNote}
                  onChange={event => setExpenseNote(event.target.value)}
                  disabled={saving}
                  placeholder="Ej: gasto de ruta autorizado"
                  className={cn(erpInputClass, 'h-9 w-full px-2.5 text-xs font-normal')}
                />
              </label>
            </div>
          </div>

          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Monto realmente depositado
            <input
              inputMode="numeric"
              value={formatClpInput(effectiveDepositedDigits)}
              onChange={event => {
                setDepositedTouched(true)
                setDepositedDigits(sanitizeClpDigits(event.target.value, false))
                setError(null)
              }}
              disabled={saving}
              required
              className={cn(erpInputClass, 'h-9 w-full px-2.5 font-mono text-xs font-semibold')}
            />
            <span className="text-[10px] font-normal text-theme-text-muted">
              Sugerido: {formatClp(Math.max(0, netExpected))}
            </span>
          </label>

          <div
            className={cn(
              'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5',
              hasDifference
                ? difference < 0
                  ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200'
                  : 'border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/20 dark:text-sky-200'
                : 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/20 dark:text-emerald-200',
            )}
          >
            <span className="text-xs font-semibold">Diferencia</span>
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-black tabular-nums">{formatClpSigned(difference, true)}</span>
              {hasDifference ? (
                <span
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide',
                    difference < 0 ? 'bg-amber-500/20' : 'bg-sky-500/20',
                  )}
                >
                  <AlertTriangle className="h-3 w-3" />
                  {differenceType}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide">
                  <CheckCircle2 className="h-3 w-3" /> Cuadrado
                </span>
              )}
            </div>
          </div>

          {hasDifference && (
            <label className="flex flex-col gap-1 font-semibold text-theme-text">
              Motivo de la diferencia <span className="text-red-600">*</span>
              <textarea
                value={differenceNote}
                onChange={event => {
                  setDifferenceNote(event.target.value)
                  setError(null)
                }}
                disabled={saving}
                required
                rows={2}
                placeholder={differenceType === 'FALTANTE' ? 'Explica por qué falta efectivo…' : 'Explica por qué sobra efectivo…'}
                className={cn(erpInputClass, 'w-full resize-none px-2.5 py-2 text-xs font-normal')}
              />
            </label>
          )}

          {error && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
              {error}
            </p>
          )}
        </div>

        <footer className="flex shrink-0 justify-end gap-2 border-t border-theme-border px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border border-theme-border px-4 py-2 text-xs font-bold text-theme-text hover:bg-theme-text/5 disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={
              saving ||
              selectedDocuments.length === 0 ||
              accountsLoading ||
              accounts.length === 0
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-theme-accent px-4 py-2 text-xs font-bold text-white hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {saving ? 'Registrando…' : 'Confirmar depósito'}
          </button>
        </footer>
      </form>
    </div>
  )
}
