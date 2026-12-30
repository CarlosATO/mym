'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Landmark,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react'
import { getBankBalancesAndMovements } from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankBalanceAccount,
  BankBalancesAndMovements,
  BankMovementSourceType,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import {
  fetchBankBalancesCached,
  getFreshBankBalances,
  invalidateBankBalancesCache,
} from '../banco-cash-cache'
import { formatClp, formatClpSigned } from '../banco-formatters'
import { EditarSaldoInicialModal } from './editar-saldo-inicial-modal'

const PAGE_SIZE = 50

const SOURCE_META: Record<
  BankMovementSourceType,
  { label: string; className: string }
> = {
  BSALE: {
    label: 'Bsale',
    className: 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
  },
  CASH_DEPOSIT: {
    label: 'Depósito efectivo',
    className: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  },
  DIRECT_INCOME: {
    label: 'Otro ingreso',
    className: 'bg-violet-500/10 text-violet-700 dark:text-violet-300',
  },
  CXP_PAYMENT: {
    label: 'Pago CxP',
    className: 'bg-amber-500/10 text-amber-800 dark:text-amber-200',
  },
}

async function fetchAllBalances(): Promise<BankBalancesAndMovements> {
  const result = await getBankBalancesAndMovements()
  if (!result.ok) throw new Error(result.error)
  return result.data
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

export function SaldosMovimientosTab({ cacheScope }: { cacheScope: string }) {
  const [balances, setBalances] = useState<BankBalancesAndMovements | null>(
    () => getFreshBankBalances(cacheScope)?.data ?? null,
  )
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(
    () => getFreshBankBalances(cacheScope)?.updatedAt ?? null,
  )
  const [loading, setLoading] = useState(
    () => getFreshBankBalances(cacheScope) === null,
  )
  const [error, setError] = useState<string | null>(null)

  const [accountFilter, setAccountFilter] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [directionFilter, setDirectionFilter] = useState<'ALL' | 'IN' | 'OUT'>('ALL')
  const [sourceFilter, setSourceFilter] = useState<'ALL' | BankMovementSourceType>('ALL')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [editingAccount, setEditingAccount] = useState<BankBalanceAccount | null>(null)

  useEffect(() => {
    if (getFreshBankBalances(cacheScope)) return
    let active = true
    fetchBankBalancesCached(cacheScope, fetchAllBalances)
      .then(entry => {
        if (!active) return
        setBalances(entry.data)
        setLastUpdatedAt(entry.updatedAt)
        setError(null)
        setLoading(false)
      })
      .catch(fetchError => {
        if (!active) return
        setError(
          fetchError instanceof Error
            ? fetchError.message
            : 'No se pudieron cargar los saldos y movimientos de Banco.',
        )
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [cacheScope])

  const reloadBalances = useCallback(
    async (forceRefresh = true) => {
      setLoading(true)
      try {
        const entry = await fetchBankBalancesCached(
          cacheScope,
          fetchAllBalances,
          forceRefresh,
        )
        setBalances(entry.data)
        setLastUpdatedAt(entry.updatedAt)
        setError(null)
      } catch (refreshError) {
        setError(
          refreshError instanceof Error
            ? refreshError.message
            : 'No se pudieron cargar los saldos y movimientos de Banco.',
        )
      } finally {
        setLoading(false)
      }
    },
    [cacheScope],
  )

  const handleOpeningSaved = useCallback(() => {
    setEditingAccount(null)
    invalidateBankBalancesCache(cacheScope)
    void reloadBalances(true)
  }, [cacheScope, reloadBalances])

  const accounts = balances?.accounts ?? []
  const movements = useMemo(() => balances?.movements ?? [], [balances])

  const filteredMovements = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase()
    return movements.filter(movement => {
      if (accountFilter && movement.origin_account_id !== accountFilter) return false
      if (dateFrom && movement.movement_date < dateFrom) return false
      if (dateTo && movement.movement_date > dateTo) return false
      if (directionFilter !== 'ALL' && movement.direction !== directionFilter) return false
      if (sourceFilter !== 'ALL' && movement.source_type !== sourceFilter) return false
      if (normalizedSearch) {
        const haystack = [
          movement.description,
          movement.reference,
          movement.account_name,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(normalizedSearch)) return false
      }
      return true
    })
  }, [
    movements,
    accountFilter,
    dateFrom,
    dateTo,
    directionFilter,
    sourceFilter,
    search,
  ])

  const total = filteredMovements.length
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount - 1)
  const visibleMovements = useMemo(
    () =>
      filteredMovements.slice(
        currentPage * PAGE_SIZE,
        (currentPage + 1) * PAGE_SIZE,
      ),
    [filteredMovements, currentPage],
  )
  const startRow = total === 0 ? 0 : currentPage * PAGE_SIZE + 1
  const endRow = Math.min(total, (currentPage + 1) * PAGE_SIZE)

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
        {loading && !balances ? (
          <div className="col-span-full flex h-28 items-center justify-center gap-2 rounded-xl border border-theme-border bg-theme-surface text-xs text-theme-text-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
            Cargando saldos y movimientos…
          </div>
        ) : (
          <>
            {accounts.map(account => (
              <BankBalanceCard
                key={account.origin_account_id}
                account={account}
                onEdit={() => setEditingAccount(account)}
              />
            ))}
            <div className="rounded-xl border border-theme-accent/40 bg-theme-accent/[0.06] px-3.5 py-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-bold uppercase tracking-wide text-theme-accent">Consolidado</p>
                <Landmark className="h-4 w-4 text-theme-accent" />
              </div>
              <p className="mt-1.5 font-mono text-xl font-black tabular-nums text-theme-text">
                {formatClp(balances?.consolidated.current_balance ?? 0)}
              </p>
              <p className="mt-1 text-[10.5px] text-theme-text-muted">
                Ingresos {formatClp(balances?.consolidated.total_inflows ?? 0)} · Egresos {formatClp(balances?.consolidated.total_outflows ?? 0)}
              </p>
            </div>
          </>
        )}
      </div>

      <p className="rounded-lg border border-theme-border bg-theme-text/[0.02] px-3 py-2 text-[10.5px] text-theme-text-muted">
        Saldo al cierre de esta fecha. Los movimientos se sumarán y restarán desde el día siguiente.
      </p>

      {(balances?.sin_tipo.count ?? 0) > 0 && (
        <div className="flex flex-col gap-1 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              <strong>Alerta Sin tipo:</strong> {balances?.sin_tipo.count} pago{balances?.sin_tipo.count === 1 ? '' : 's'} válido{balances?.sin_tipo.count === 1 ? '' : 's'} sin tipo de pago por <strong>{formatClp(balances?.sin_tipo.amount ?? 0)}</strong>. Revisar en Bsale.
            </span>
          </div>
          <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-amber-800 dark:text-amber-200">
            Sin tipo
          </span>
        </div>
      )}

      <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface">
        <div className="flex flex-col gap-2 border-b border-theme-border px-3 py-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-40 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Cuenta
              <select
                value={accountFilter}
                onChange={event => {
                  setAccountFilter(event.target.value)
                  setPage(0)
                }}
                className={cn(erpSelectClass, 'h-8 min-w-40 px-2 text-xs normal-case tracking-normal')}
              >
                <option value="">Todas las cuentas</option>
                {accounts.map(account => (
                  <option key={account.origin_account_id} value={account.origin_account_id}>
                    {account.account_name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Desde
              <input
                type="date"
                value={dateFrom}
                onChange={event => {
                  setDateFrom(event.target.value)
                  setPage(0)
                }}
                className={cn(erpInputClass, 'h-8 px-2 text-xs')}
              />
            </label>
            <label className="flex flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Hasta
              <input
                type="date"
                value={dateTo}
                onChange={event => {
                  setDateTo(event.target.value)
                  setPage(0)
                }}
                className={cn(erpInputClass, 'h-8 px-2 text-xs')}
              />
            </label>
            <label className="flex flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Tipo
              <select
                value={directionFilter}
                onChange={event => {
                  setDirectionFilter(event.target.value as 'ALL' | 'IN' | 'OUT')
                  setPage(0)
                }}
                className={cn(erpSelectClass, 'h-8 min-w-28 px-2 text-xs normal-case tracking-normal')}
              >
                <option value="ALL">Todos</option>
                <option value="IN">Ingresos</option>
                <option value="OUT">Egresos</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Origen
              <select
                value={sourceFilter}
                onChange={event => {
                  setSourceFilter(event.target.value as 'ALL' | BankMovementSourceType)
                  setPage(0)
                }}
                className={cn(erpSelectClass, 'h-8 min-w-40 px-2 text-xs normal-case tracking-normal')}
              >
                <option value="ALL">Todos</option>
                <option value="BSALE">Bsale</option>
                <option value="CASH_DEPOSIT">Depósito efectivo</option>
                <option value="DIRECT_INCOME">Otro ingreso</option>
                <option value="CXP_PAYMENT">Pago CxP</option>
              </select>
            </label>
            <label className="flex min-w-56 flex-1 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted">
              Buscar
              <span className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-theme-text-muted" />
                <input
                  value={search}
                  onChange={event => {
                    setSearch(event.target.value)
                    setPage(0)
                  }}
                  placeholder="Glosa, referencia o cuenta…"
                  className={cn(erpInputClass, 'h-8 w-full pl-8 text-xs normal-case tracking-normal')}
                />
              </span>
            </label>
            <div className="ml-auto flex items-center gap-2 pb-0.5">
              <span className="text-[10.5px] text-theme-text-muted">
                Actualizado {formatUpdatedTime(lastUpdatedAt)}
              </span>
              <button
                type="button"
                onClick={() => void reloadBalances(true)}
                disabled={loading}
                className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-theme-border px-2.5 text-xs font-semibold text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
                Actualizar
              </button>
            </div>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full min-w-[1040px] text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-theme-border bg-theme-surface text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
              <tr>
                <th className="px-3 py-2.5">Fecha</th>
                <th className="px-3 py-2.5">Cuenta</th>
                <th className="px-3 py-2.5">Origen</th>
                <th className="px-3 py-2.5">Descripción / glosa</th>
                <th className="px-3 py-2.5">Referencia</th>
                <th className="px-3 py-2.5 text-right">Monto</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-theme-border/70">
              {loading && movements.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-10 text-center text-theme-text-muted">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Cargando movimientos…
                    </span>
                  </td>
                </tr>
              ) : visibleMovements.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-10 text-center text-theme-text-muted">
                    {accounts.every(account => !account.opening_configured)
                      ? 'Configura el saldo inicial y fecha de corte de las cuentas para ver movimientos.'
                      : 'No hay movimientos para los filtros seleccionados.'}
                  </td>
                </tr>
              ) : (
                visibleMovements.map(movement => {
                  const source = SOURCE_META[movement.source_type] ?? SOURCE_META.BSALE
                  const isIncome = movement.direction === 'IN'
                  return (
                    <tr key={movement.id} className="transition-colors hover:bg-theme-text/[0.025]">
                      <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-theme-text-muted">
                        {formatDate(movement.movement_date)}
                      </td>
                      <td className="px-3 py-2.5 font-semibold text-theme-text">{movement.account_name}</td>
                      <td className="px-3 py-2.5">
                        <span className={cn('inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold', source.className)}>
                          {source.label}
                        </span>
                      </td>
                      <td className="max-w-[380px] px-3 py-2.5">
                        <p className="truncate font-medium text-theme-text" title={movement.description}>
                          {movement.description}
                        </p>
                      </td>
                      <td className="max-w-[180px] px-3 py-2.5">
                        <p className="truncate text-theme-text-muted" title={movement.reference ?? undefined}>
                          {movement.reference || '—'}
                        </p>
                      </td>
                      <td
                        className={cn(
                          'whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums',
                          isIncome ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300',
                        )}
                      >
                        {formatClpSigned(
                          movement.direction === 'IN'
                            ? Math.abs(movement.amount)
                            : -Math.abs(movement.amount),
                          true,
                        )}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-theme-border bg-theme-text/[0.02] px-3 py-2 text-[11px] text-theme-text-muted">
          <span>
            {total === 0
              ? 'Sin movimientos'
              : `Mostrando ${startRow}–${endRow} de ${total} movimientos`}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPage(Math.max(0, currentPage - 1))}
              disabled={currentPage === 0}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-theme-border px-2 text-[11px] font-semibold text-theme-text hover:bg-theme-text/5 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Anterior
            </button>
            <span className="tabular-nums">
              Página {currentPage + 1} de {pageCount}
            </span>
            <button
              type="button"
              onClick={() => setPage(Math.min(pageCount - 1, currentPage + 1))}
              disabled={currentPage >= pageCount - 1}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-theme-border px-2 text-[11px] font-semibold text-theme-text hover:bg-theme-text/5 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Siguiente
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </section>

      {editingAccount && (
        <EditarSaldoInicialModal
          account={editingAccount}
          onClose={() => setEditingAccount(null)}
          onSaved={handleOpeningSaved}
        />
      )}
    </div>
  )
}

function BankBalanceCard({
  account,
  onEdit,
}: {
  account: BankBalanceAccount
  onEdit: () => void
}) {
  return (
    <div className="flex flex-col rounded-xl border border-theme-border bg-theme-surface px-3.5 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-[11px] font-bold uppercase tracking-wide text-theme-text-muted">
            {account.account_name}
          </p>
          <p className="mt-0.5 text-[10px] text-theme-text-muted">Saldo actual</p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-wide',
            account.opening_configured
              ? 'bg-sky-500/10 text-sky-700 dark:text-sky-300'
              : 'bg-amber-500/10 text-amber-800 dark:text-amber-200',
          )}
        >
          {account.opening_configured ? 'Configurado' : 'Sin configurar'}
        </span>
      </div>
      <p className="mt-1.5 font-mono text-xl font-black tabular-nums text-theme-text">
        {formatClp(account.current_balance)}
      </p>
      <p className="mt-1 text-[10.5px] text-theme-text-muted">
        {account.opening_configured && account.opening_date
          ? `Saldo inicial ${formatClp(account.opening_balance)} · corte ${formatDate(account.opening_date)}`
          : 'Saldo inicial sin configurar'}
      </p>
      <p className="mt-1 text-[10px] text-theme-text-muted">
        Ingresos {formatClp(account.total_inflows)} · Egresos {formatClp(account.total_outflows)}
      </p>
      <button
        type="button"
        onClick={onEdit}
        className="mt-2.5 inline-flex h-7 items-center justify-center self-start rounded-lg border border-theme-border px-2.5 text-[10.5px] font-semibold text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text"
      >
        Editar saldo inicial
      </button>
    </div>
  )
}
