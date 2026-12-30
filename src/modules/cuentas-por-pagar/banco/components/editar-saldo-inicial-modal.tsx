'use client'

import { useState } from 'react'
import { Loader2, X } from 'lucide-react'
import { toast } from 'sonner'
import { upsertBankOpeningBalance } from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankBalanceAccount,
  BankOpeningBalanceResult,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import {
  formatClpInput,
  parseClpInput,
  sanitizeClpDigits,
} from '../banco-formatters'

interface EditarSaldoInicialModalProps {
  account: BankBalanceAccount
  onClose: () => void
  onSaved: (result: BankOpeningBalanceResult) => void
}

export function EditarSaldoInicialModal({
  account,
  onClose,
  onSaved,
}: EditarSaldoInicialModalProps) {
  const [openingDate, setOpeningDate] = useState(
    account.opening_date ?? '2026-01-01',
  )
  const [openingBalance, setOpeningBalance] = useState(() =>
    sanitizeClpDigits(String(account.opening_balance ?? 0), true),
  )
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!openingDate) {
      setError('Ingrese la fecha de corte.')
      return
    }
    const parsedBalance = parseClpInput(openingBalance)
    if (parsedBalance === null) {
      setError('El saldo inicial debe ser un monto CLP entero (puede ser negativo o cero).')
      return
    }
    if (notes.trim().length > 500) {
      setError('La nota no puede superar 500 caracteres.')
      return
    }
    setSaving(true)
    const result = await upsertBankOpeningBalance({
      originAccountId: account.origin_account_id,
      openingDate,
      openingBalance: parsedBalance,
      notes: notes.trim() || null,
    })
    if (!result.ok) {
      setError(result.error)
      setSaving(false)
      return
    }
    toast.success('Saldo inicial actualizado.')
    onSaved(result.data)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bank-opening-balance-title"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md overflow-hidden rounded-xl border border-theme-border bg-theme-surface shadow-2xl"
      >
        <header className="flex items-start justify-between gap-3 border-b border-theme-border px-5 py-4">
          <div>
            <h2 id="bank-opening-balance-title" className="text-base font-bold text-theme-text">
              Editar saldo inicial
            </h2>
            <p className="mt-0.5 text-xs text-theme-text-muted">{account.account_name}</p>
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

        <div className="space-y-3 px-5 py-4 text-xs">
          <p className="rounded-lg border border-theme-accent/30 bg-theme-accent/[0.05] px-3 py-2 text-[11px] text-theme-text-muted">
            Saldo al cierre de esta fecha. Los movimientos se sumarán y restarán desde el día siguiente.
          </p>
          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Fecha de corte
            <input
              type="date"
              value={openingDate}
              onChange={event => {
                setOpeningDate(event.target.value)
                setError(null)
              }}
              disabled={saving}
              required
              className={cn(erpInputClass, 'h-9 w-full px-2.5 text-xs')}
            />
            <span className="text-[10px] font-normal text-theme-text-muted">
              Saldo al cierre de esta fecha. Los movimientos se sumarán y restarán desde el día siguiente.
            </span>
          </label>
          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Saldo inicial (CLP)
            <input
              inputMode="numeric"
              value={formatClpInput(openingBalance)}
              onChange={event => {
                setOpeningBalance(sanitizeClpDigits(event.target.value, true))
                setError(null)
              }}
              disabled={saving}
              required
              placeholder="$0"
              className={cn(erpInputClass, 'h-9 w-full px-2.5 font-mono text-xs')}
            />
          </label>
          <label className="flex flex-col gap-1 font-semibold text-theme-text">
            Nota (opcional)
            <textarea
              value={notes}
              onChange={event => setNotes(event.target.value)}
              disabled={saving}
              rows={2}
              placeholder="Ej: saldo según cartola al inicio de marcha blanca"
              className={cn(erpInputClass, 'w-full resize-none px-2.5 py-2 text-xs font-normal')}
            />
          </label>
          {error && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
              {error}
            </p>
          )}
        </div>

        <footer className="flex justify-end gap-2 border-t border-theme-border px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border border-theme-border px-3 py-2 text-xs font-bold text-theme-text disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg bg-theme-accent px-3 py-2 text-xs font-bold text-white hover:bg-theme-accent-hover disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {saving ? 'Guardando…' : 'Guardar saldo inicial'}
          </button>
        </footer>
      </form>
    </div>
  )
}
