'use client'

import { useState } from 'react'
import { Loader2, X } from 'lucide-react'
import { toast } from 'sonner'
import { createBankDirectIncome } from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankDestinationAccount,
  BankDirectIncome,
  BankDirectIncomeCategoryCode,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { todayInSantiago } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import { BANK_DIRECT_INCOME_CATEGORY_OPTIONS } from '../banco-categories'
import {
  formatClpInput,
  parseClpInput,
  sanitizeClpDigits,
} from '../banco-formatters'

interface NuevoIngresoDirectoModalProps {
  accounts: BankDestinationAccount[]
  accountsLoading: boolean
  accountsError: string | null
  onClose: () => void
  onCreated: (income: BankDirectIncome) => void
}

export function NuevoIngresoDirectoModal({
  accounts,
  accountsLoading,
  accountsError,
  onClose,
  onCreated,
}: NuevoIngresoDirectoModalProps) {
  const [accountId, setAccountId] = useState('')
  const [incomeDate, setIncomeDate] = useState(() => todayInSantiago())
  const [categoryCode, setCategoryCode] = useState<BankDirectIncomeCategoryCode>(
    'APORTE_CAPITAL',
  )
  const [amountDigits, setAmountDigits] = useState('')
  const [description, setDescription] = useState('')
  const [referenceNumber, setReferenceNumber] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const effectiveAccountId = accountId || accounts[0]?.id || ''

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!effectiveAccountId) {
      setError('Seleccione la cuenta destino del ingreso.')
      return
    }
    if (!incomeDate) {
      setError('Ingrese la fecha del ingreso.')
      return
    }
    const amount = parseClpInput(amountDigits)
    if (amount === null || amount <= 0) {
      setError('El monto del ingreso debe ser un monto CLP entero mayor a 0.')
      return
    }
    if (!description.trim()) {
      setError('La glosa o descripción es obligatoria.')
      return
    }

    setSaving(true)
    const result = await createBankDirectIncome({
      originAccountId: effectiveAccountId,
      incomeDate,
      categoryCode,
      amount,
      description: description.trim(),
      referenceNumber: referenceNumber.trim() || null,
    })
    if (!result.ok) {
      setError(result.error)
      setSaving(false)
      return
    }
    toast.success('Ingreso directo registrado.')
    onCreated(result.data)
    setSaving(false)
    onClose()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bank-new-direct-income-title"
    >
      <form
        onSubmit={handleSubmit}
        className="flex max-h-[95vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface shadow-2xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-theme-border px-5 py-4">
          <div>
            <h2 id="bank-new-direct-income-title" className="text-base font-bold text-theme-text">
              Nuevo ingreso directo
            </h2>
            <p className="mt-0.5 text-xs text-theme-text-muted">
              Registra un ingreso manual a una cuenta bancaria de CxP.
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

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-xs">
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
              Fecha
              <input
                type="date"
                value={incomeDate}
                onChange={event => setIncomeDate(event.target.value)}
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

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 font-semibold text-theme-text">
              Categoría
              <select
                value={categoryCode}
                onChange={event => setCategoryCode(event.target.value as BankDirectIncomeCategoryCode)}
                disabled={saving}
                required
                className={cn(erpSelectClass, 'h-9 w-full px-2.5 text-xs')}
              >
                {BANK_DIRECT_INCOME_CATEGORY_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 font-semibold text-theme-text">
              Monto
              <input
                inputMode="numeric"
                value={formatClpInput(amountDigits)}
                onChange={event => {
                  setAmountDigits(sanitizeClpDigits(event.target.value, false))
                  setError(null)
                }}
                disabled={saving}
                required
                placeholder="$ 0"
                className={cn(erpInputClass, 'h-9 w-full px-2.5 font-mono text-xs')}
              />
            </label>
          </div>

          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Glosa / descripción <span className="text-red-600">*</span>
            <textarea
              value={description}
              onChange={event => {
                setDescription(event.target.value)
                setError(null)
              }}
              disabled={saving}
              required
              rows={2}
              placeholder="Ej: Aporte de capital socio, devolución proveedor…"
              className={cn(erpInputClass, 'w-full resize-none px-2.5 py-2 text-xs font-normal')}
            />
          </label>

          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Referencia (opcional)
            <input
              value={referenceNumber}
              onChange={event => setReferenceNumber(event.target.value)}
              disabled={saving}
              placeholder="N.º de comprobante, transferencia o documento"
              className={cn(erpInputClass, 'h-9 w-full px-2.5 text-xs font-normal')}
            />
          </label>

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
            disabled={saving || accountsLoading || accounts.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg bg-theme-accent px-4 py-2 text-xs font-bold text-white hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {saving ? 'Guardando…' : 'Guardar ingreso'}
          </button>
        </footer>
      </form>
    </div>
  )
}
