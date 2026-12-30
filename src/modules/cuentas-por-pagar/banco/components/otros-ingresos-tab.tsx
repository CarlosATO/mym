'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  getBankDestinationAccounts,
  listBankDirectIncomes,
  voidBankDirectIncome,
} from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankDestinationAccount,
  BankDirectIncome,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import { BANK_DIRECT_INCOME_CATEGORY_OPTIONS } from '../banco-categories'
import { formatClp } from '../banco-formatters'
import {
  fetchBankDestinationAccountsCached,
  fetchBankDirectIncomesCached,
  getFreshBankDestinationAccounts,
  getFreshBankDirectIncomes,
  invalidateBankBalancesCache,
  prependCachedBankDirectIncome,
  updateCachedBankDirectIncome,
} from '../banco-cash-cache'
import { NuevoIngresoDirectoModal } from './nuevo-ingreso-directo-modal'

async function fetchAllDirectIncomes(): Promise<BankDirectIncome[]> {
  const result = await listBankDirectIncomes()
  if (!result.ok) throw new Error(result.error)
  return result.data
}

async function fetchBankAccounts(): Promise<BankDestinationAccount[]> {
  const result = await getBankDestinationAccounts()
  if (!result.ok) throw new Error(result.error)
  return result.data
}

function sortIncomes(incomes: BankDirectIncome[]): BankDirectIncome[] {
  return [...incomes].sort((a, b) => {
    if (a.income_date !== b.income_date) {
      return a.income_date < b.income_date ? 1 : -1
    }
    if (a.created_at !== b.created_at) {
      return a.created_at < b.created_at ? 1 : -1
    }
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  })
}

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

export function OtrosIngresosTab({ cacheScope }: { cacheScope: string }) {
  const [incomes, setIncomes] = useState<BankDirectIncome[]>(
    () => getFreshBankDirectIncomes(cacheScope)?.data ?? [],
  )
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(
    () => getFreshBankDirectIncomes(cacheScope)?.updatedAt ?? null,
  )
  const [loading, setLoading] = useState(
    () => getFreshBankDirectIncomes(cacheScope) === null,
  )
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [accountFilter, setAccountFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')

  const [accounts, setAccounts] = useState<BankDestinationAccount[]>(
    () => getFreshBankDestinationAccounts(cacheScope)?.data ?? [],
  )
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)

  const [voidTarget, setVoidTarget] = useState<BankDirectIncome | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidError, setVoidError] = useState<string | null>(null)
  const [voiding, setVoiding] = useState(false)

  useEffect(() => {
    if (getFreshBankDirectIncomes(cacheScope)) return
    let active = true
    fetchBankDirectIncomesCached(cacheScope, fetchAllDirectIncomes)
      .then(entry => {
        if (!active) return
        setIncomes(entry.data)
        setLastUpdatedAt(entry.updatedAt)
        setError(null)
        setLoading(false)
      })
      .catch(fetchError => {
        if (!active) return
        setError(
          fetchError instanceof Error
            ? fetchError.message
            : 'No se pudo cargar el historial de ingresos directos.',
        )
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [cacheScope])

  useEffect(() => {
    if (getFreshBankDestinationAccounts(cacheScope)) return
    let active = true
    fetchBankDestinationAccountsCached(cacheScope, fetchBankAccounts)
      .then(entry => {
        if (active) setAccounts(entry.data)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [cacheScope])

  const handleRefresh = async () => {
    setLoading(true)
    try {
      const entry = await fetchBankDirectIncomesCached(
        cacheScope,
        fetchAllDirectIncomes,
        true,
      )
      setIncomes(entry.data)
      setLastUpdatedAt(entry.updatedAt)
      setError(null)
    } catch (refreshError) {
      setError(
        refreshError instanceof Error
          ? refreshError.message
          : 'No se pudo cargar el historial de ingresos directos.',
      )
    } finally {
      setLoading(false)
    }
  }

  const openNewIncomeModal = () => {
    setModalOpen(true)
    const cachedAccounts = getFreshBankDestinationAccounts(cacheScope)
    if (cachedAccounts) {
      setAccounts(cachedAccounts.data)
      setAccountsError(null)
      setAccountsLoading(false)
      return
    }
    setAccountsLoading(true)
    setAccountsError(null)
    fetchBankDestinationAccountsCached(cacheScope, fetchBankAccounts)
      .then(entry => {
        setAccounts(entry.data)
        setAccountsError(null)
      })
      .catch(accountsFetchError => {
        setAccountsError(
          accountsFetchError instanceof Error
            ? accountsFetchError.message
            : 'No se pudieron cargar las cuentas destino.',
        )
      })
      .finally(() => setAccountsLoading(false))
  }

  const handleCreated = (income: BankDirectIncome) => {
    const cached = prependCachedBankDirectIncome(cacheScope, income)
    if (cached) {
      setIncomes(cached.data)
    } else {
      setIncomes(current => sortIncomes([income, ...current]))
    }
    invalidateBankBalancesCache(cacheScope)
  }

  const activeSummary = useMemo(() => {
    let count = 0
    let total = 0
    for (const income of incomes) {
      if (income.status === 'ACTIVE') {
        count += 1
        total += Number(income.amount || 0)
      }
    }
    return { count, total }
  }, [incomes])

  const accountOptions = useMemo(() => {
    if (accounts.length > 0) {
      return accounts.map(account => ({ id: account.id, name: account.name }))
    }
    const map = new Map<string, string>()
    for (const income of incomes) {
      map.set(income.origin_account_id, income.origin_account_name)
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }))
  }, [accounts, incomes])

  const filteredIncomes = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase()
    return incomes.filter(income => {
      if (accountFilter && income.origin_account_id !== accountFilter) {
        return false
      }
      if (categoryFilter && income.category_code !== categoryFilter) {
        return false
      }
      if (normalizedSearch) {
        const haystack = [
          income.description,
          income.reference_number,
          income.category_label,
          income.origin_account_name,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(normalizedSearch)) return false
      }
      return true
    })
  }, [incomes, accountFilter, categoryFilter, search])

  const openVoidModal = (income: BankDirectIncome) => {
    setVoidTarget(income)
    setVoidReason('')
    setVoidError(null)
  }

  const closeVoidModal = useCallback(() => {
    setVoidTarget(null)
    setVoidReason('')
    setVoidError(null)
  }, [])

  const confirmVoid = async () => {
    if (!voidTarget) return
    if (!voidReason.trim()) {
      setVoidError('El motivo de anulación es obligatorio.')
      return
    }
    setVoiding(true)
    setVoidError(null)
    const result = await voidBankDirectIncome({
      incomeId: voidTarget.id,
      reason: voidReason.trim(),
    })
    if (!result.ok) {
      setVoidError(result.error)
      setVoiding(false)
      return
    }
    const cached = updateCachedBankDirectIncome(
      cacheScope,
      voidTarget.id,
      income => ({
        ...income,
        status: 'VOIDED',
        voided_at: result.data.voided_at,
        void_reason: result.data.void_reason,
      }),
    )
    if (cached) {
      setIncomes(cached.data)
    } else {
      setIncomes(current =>
        current.map(income =>
          income.id === voidTarget.id
            ? {
                ...income,
                status: 'VOIDED',
                voided_at: result.data.voided_at,
                void_reason: result.data.void_reason,
              }
            : income,
        ),
      )
    }
    invalidateBankBalancesCache(cacheScope)
    toast.success('Ingreso directo anulado.')
    setVoiding(false)
    closeVoidModal()
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-col gap-3 rounded-xl border border-theme-border bg-theme-surface px-3.5 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="grid grid-cols-2 gap-2 sm:max-w-md">
          <div className="rounded-lg border border-theme-border bg-theme-text/[0.02] px-3 py-2">
            <p className="text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">Ingresos activos</p>
            <p className="mt-0.5 font-mono text-lg font-black tabular-nums text-theme-text">
              {activeSummary.count}
            </p>
          </div>
          <div className="rounded-lg border border-theme-accent/35 bg-theme-accent/[0.05] px-3 py-2">
            <p className="text-[10px] font-bold uppercase tracking-wide text-theme-accent">Total ingresos directos</p>
            <p className="mt-0.5 font-mono text-lg font-black tabular-nums text-theme-text">
              {formatClp(activeSummary.total)}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={openNewIncomeModal}
          className="inline-flex h-8 items-center gap-1.5 self-start rounded-lg bg-theme-accent px-3 text-xs font-bold text-white hover:bg-theme-accent-hover lg:self-center"
        >
          <Plus className="h-3.5 w-3.5" />
          Nuevo ingreso
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface">
        <div className="flex flex-col gap-2 border-b border-theme-border px-3 py-2.5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-56 flex-1">
              <span className="sr-only">Buscar ingreso directo</span>
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-theme-text-muted" />
              <input
                value={search}
                onChange={event => setSearch(event.target.value)}
                placeholder="Buscar glosa o referencia…"
                className={cn(erpInputClass, 'h-8 w-full pl-8 text-xs')}
              />
            </label>
            <label>
              <span className="sr-only">Filtrar por cuenta</span>
              <select
                value={accountFilter}
                onChange={event => setAccountFilter(event.target.value)}
                className={cn(erpSelectClass, 'h-8 min-w-40 px-2 text-xs')}
              >
                <option value="">Todas las cuentas</option>
                {accountOptions.map(account => (
                  <option key={account.id} value={account.id}>{account.name}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="sr-only">Filtrar por categoría</span>
              <select
                value={categoryFilter}
                onChange={event => setCategoryFilter(event.target.value)}
                className={cn(erpSelectClass, 'h-8 min-w-44 px-2 text-xs')}
              >
                <option value="">Todas las categorías</option>
                {BANK_DIRECT_INCOME_CATEGORY_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[10.5px] text-theme-text-muted">
              Actualizado {formatUpdatedTime(lastUpdatedAt)}
            </span>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={loading}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-theme-border px-2.5 text-xs font-semibold text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
              Actualizar
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full min-w-[1040px] text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-theme-border bg-theme-surface text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
              <tr>
                <th className="px-3 py-2.5">Fecha</th>
                <th className="px-3 py-2.5">Cuenta destino</th>
                <th className="px-3 py-2.5">Categoría</th>
                <th className="px-3 py-2.5">Glosa / descripción</th>
                <th className="px-3 py-2.5">Referencia</th>
                <th className="px-3 py-2.5 text-right">Monto</th>
                <th className="px-3 py-2.5">Estado</th>
                <th className="px-3 py-2.5 text-right">Acción</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-theme-border/70">
              {loading && incomes.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-10 text-center text-theme-text-muted">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Cargando ingresos directos…
                    </span>
                  </td>
                </tr>
              ) : filteredIncomes.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-10 text-center text-theme-text-muted">
                    {incomes.length === 0
                      ? 'Aún no hay ingresos directos registrados.'
                      : 'No hay ingresos directos para los filtros seleccionados.'}
                  </td>
                </tr>
              ) : (
                filteredIncomes.map(income => (
                  <tr
                    key={income.id}
                    className={cn(
                      'transition-colors hover:bg-theme-text/[0.025]',
                      income.status === 'VOIDED' && 'opacity-65',
                    )}
                  >
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-theme-text">
                      {formatDate(income.income_date)}
                    </td>
                    <td className="px-3 py-2.5 font-semibold text-theme-text">{income.origin_account_name}</td>
                    <td className="px-3 py-2.5">
                      <span className="inline-flex rounded-full border border-theme-border bg-theme-text/[0.03] px-2 py-0.5 text-[10px] font-semibold text-theme-text">
                        {income.category_label}
                      </span>
                    </td>
                    <td className="max-w-[320px] px-3 py-2.5">
                      <p className="truncate text-theme-text" title={income.description}>{income.description}</p>
                    </td>
                    <td className="max-w-[160px] px-3 py-2.5">
                      <p className="truncate text-theme-text-muted" title={income.reference_number ?? undefined}>
                        {income.reference_number || '—'}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-theme-text">
                      {formatClp(income.amount)}
                    </td>
                    <td className="px-3 py-2.5">
                      <span
                        className={cn(
                          'inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold',
                          income.status === 'VOIDED'
                            ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                            : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                        )}
                      >
                        {income.status === 'VOIDED' ? 'Anulado' : 'Activo'}
                      </span>
                      {income.status === 'VOIDED' && income.void_reason && (
                        <p className="mt-1 max-w-[150px] truncate text-[10px] text-theme-text-muted" title={income.void_reason}>
                          {income.void_reason}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {income.status === 'ACTIVE' ? (
                        <button
                          type="button"
                          onClick={() => openVoidModal(income)}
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

        <div className="flex items-center justify-between border-t border-theme-border bg-theme-text/[0.02] px-3 py-2 text-[11px] text-theme-text-muted">
          <span>
            {filteredIncomes.length === 0
              ? 'Sin ingresos para mostrar'
              : `Mostrando ${filteredIncomes.length} de ${incomes.length} ingresos directos`}
          </span>
        </div>
      </section>

      {modalOpen && (
        <NuevoIngresoDirectoModal
          accounts={accounts}
          accountsLoading={accountsLoading}
          accountsError={accountsError}
          onClose={() => setModalOpen(false)}
          onCreated={handleCreated}
        />
      )}

      {voidTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="bank-void-income-title">
          <div className="w-full max-w-md rounded-xl border border-theme-border bg-theme-surface shadow-2xl">
            <header className="flex items-start justify-between gap-3 border-b border-theme-border px-5 py-4">
              <div>
                <h2 id="bank-void-income-title" className="text-sm font-bold text-theme-text">Anular ingreso directo</h2>
                <p className="mt-0.5 text-[11px] text-theme-text-muted">
                  {formatDate(voidTarget.income_date)} · {voidTarget.origin_account_name} · {formatClp(voidTarget.amount)}
                </p>
              </div>
              <button type="button" onClick={closeVoidModal} disabled={voiding} className="rounded p-1 text-theme-text-muted hover:bg-theme-text/10" aria-label="Cerrar">
                <X className="h-4 w-4" />
              </button>
            </header>
            <div className="space-y-3 px-5 py-4 text-xs">
              <p className="text-theme-text-muted">
                El ingreso quedará como <strong className="text-theme-text">Anulado</strong> y no se considerará en los totales activos.
              </p>
              <label className="flex flex-col gap-1 font-semibold text-theme-text">
                Motivo de anulación <span className="text-red-600">*</span>
                <textarea
                  autoFocus
                  value={voidReason}
                  onChange={event => {
                    setVoidReason(event.target.value)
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
                onClick={() => void confirmVoid()}
                disabled={voiding || !voidReason.trim()}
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
