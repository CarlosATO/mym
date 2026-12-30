'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  getBankDestinationAccounts,
  listBankBsaleDocuments,
  listBankDocumentDeposits,
  toggleBankDocumentCash,
} from '@/app/actions/cuentas-por-pagar/banco'
import type {
  BankBsaleCashDocument,
  BankDestinationAccount,
  BankDocumentDeposit,
  BankDocumentDepositVoidResult,
} from '@/modules/cuentas-por-pagar/banco-types'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import { formatClp } from '../banco-formatters'
import {
  fetchBankCashDocumentsCached,
  fetchBankDestinationAccountsCached,
  fetchBankDocumentDepositsCached,
  getFreshBankCashDocuments,
  getFreshBankDestinationAccounts,
  getFreshBankDocumentDeposits,
  invalidateBankBalancesCache,
  prependCachedBankDocumentDeposit,
  summarizeBankCashDocuments,
  updateCachedBankCashDocuments,
  updateCachedBankDocumentDeposit,
} from '../banco-cash-cache'
import { RegistrarDepositoDocumentosModal } from './registrar-deposito-documentos-modal'
import { HistorialDepositosSection } from './historial-depositos-section'

const PAGE_SIZE = 50
const BANK_CASH_FETCH_LIMIT = 10000

async function fetchAllBankCashDocuments(): Promise<BankBsaleCashDocument[]> {
  const result = await listBankBsaleDocuments({
    limit: BANK_CASH_FETCH_LIMIT,
    offset: 0,
  })
  if (!result.ok) throw new Error(result.error)
  return result.data.documents
}

async function fetchBankAccounts(): Promise<BankDestinationAccount[]> {
  const result = await getBankDestinationAccounts()
  if (!result.ok) throw new Error(result.error)
  return result.data
}

async function fetchAllBankDeposits(): Promise<BankDocumentDeposit[]> {
  const result = await listBankDocumentDeposits()
  if (!result.ok) throw new Error(result.error)
  return result.data
}

function formatDate(value: string): string {
  const [year, month, day] = value.split('-')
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

function CashToggle({
  value,
  disabled,
  busy,
  onChange,
}: {
  value: boolean
  disabled: boolean
  busy: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <div
      className={cn(
        'inline-flex overflow-hidden rounded-lg border border-theme-border bg-theme-surface',
        (disabled || busy) && 'opacity-60',
      )}
      role="group"
      aria-label="Efectivo Sí o No"
      title={disabled ? 'El documento ya está depositado' : 'Efectivo: Sí / No'}
    >
      <button
        type="button"
        onClick={() => onChange(false)}
        disabled={disabled || busy}
        aria-pressed={!value}
        className={cn(
          'h-7 min-w-8 px-2 text-[11px] font-bold transition-colors disabled:cursor-not-allowed',
          !value
            ? 'bg-theme-text text-theme-surface'
            : 'text-theme-text-muted hover:bg-theme-text/5',
        )}
      >
        No
      </button>
      <button
        type="button"
        onClick={() => onChange(true)}
        disabled={disabled || busy}
        aria-pressed={value}
        className={cn(
          'h-7 min-w-8 border-l border-theme-border px-2 text-[11px] font-bold transition-colors disabled:cursor-not-allowed',
          value
            ? 'bg-emerald-600 text-white'
            : 'text-theme-text-muted hover:bg-theme-text/5',
        )}
      >
        Sí
      </button>
    </div>
  )
}

export function EfectivoDepositarTab({ cacheScope }: { cacheScope: string }) {
  const [subView, setSubView] = useState<'DOCS' | 'HISTORY'>('DOCS')
  const [documents, setDocuments] = useState<BankBsaleCashDocument[]>(
    () => getFreshBankCashDocuments(cacheScope)?.data.documents ?? [],
  )
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(
    () => getFreshBankCashDocuments(cacheScope)?.updatedAt ?? null,
  )
  const [loading, setLoading] = useState(
    () => getFreshBankCashDocuments(cacheScope) === null,
  )
  const [error, setError] = useState<string | null>(null)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const [pendingToggleIds, setPendingToggleIds] = useState<Set<number>>(new Set())
  const [search, setSearch] = useState('')
  const [onlyCash, setOnlyCash] = useState(false)
  const [page, setPage] = useState(0)

  const [depositModalOpen, setDepositModalOpen] = useState(false)
  const [accounts, setAccounts] = useState<BankDestinationAccount[]>(
    () => getFreshBankDestinationAccounts(cacheScope)?.data ?? [],
  )
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [accountsError, setAccountsError] = useState<string | null>(null)

  const [history, setHistory] = useState<BankDocumentDeposit[]>(
    () => getFreshBankDocumentDeposits(cacheScope)?.data ?? [],
  )
  const [historyLastUpdatedAt, setHistoryLastUpdatedAt] = useState<number | null>(
    () => getFreshBankDocumentDeposits(cacheScope)?.updatedAt ?? null,
  )
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)

  useEffect(() => {
    if (getFreshBankCashDocuments(cacheScope)) return
    let active = true
    fetchBankCashDocumentsCached(cacheScope, fetchAllBankCashDocuments)
      .then(entry => {
        if (!active) return
        setDocuments(entry.data.documents)
        setLastUpdatedAt(entry.updatedAt)
        setError(null)
        setLoading(false)
      })
      .catch(fetchError => {
        if (!active) return
        setError(
          fetchError instanceof Error
            ? fetchError.message
            : 'No se pudo cargar Control de Efectivo desde Bsale.',
        )
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [cacheScope])

  const handleRefreshDocuments = async () => {
    setLoading(true)
    try {
      const entry = await fetchBankCashDocumentsCached(
        cacheScope,
        fetchAllBankCashDocuments,
        true,
      )
      setDocuments(entry.data.documents)
      setLastUpdatedAt(entry.updatedAt)
      setError(null)
    } catch (refreshError) {
      setError(
        refreshError instanceof Error
          ? refreshError.message
          : 'No se pudo cargar Control de Efectivo desde Bsale.',
      )
    } finally {
      setLoading(false)
    }
  }

  const loadHistory = useCallback(
    async (forceRefresh = false) => {
      setHistoryLoading(true)
      try {
        const entry = await fetchBankDocumentDepositsCached(
          cacheScope,
          fetchAllBankDeposits,
          forceRefresh,
        )
        setHistory(entry.data)
        setHistoryLastUpdatedAt(entry.updatedAt)
        setHistoryError(null)
      } catch (historyFetchError) {
        setHistoryError(
          historyFetchError instanceof Error
            ? historyFetchError.message
            : 'No se pudo cargar el historial de depósitos.',
        )
      } finally {
        setHistoryLoading(false)
      }
    },
    [cacheScope],
  )

  const handleSelectSubView = (next: 'DOCS' | 'HISTORY') => {
    setSubView(next)
    if (next === 'HISTORY' && !getFreshBankDocumentDeposits(cacheScope)) {
      void loadHistory(false)
    }
  }

  const handleRefreshHistory = useCallback(async () => {
    await loadHistory(true)
  }, [loadHistory])

  const openDepositModal = () => {
    setDepositModalOpen(true)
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

  const summary = useMemo(
    () => summarizeBankCashDocuments(documents),
    [documents],
  )

  const filteredDocuments = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase()
    return documents.filter(document => {
      if (
        onlyCash &&
        !(document.is_cash && document.deposit_status === 'PENDING')
      ) {
        return false
      }
      if (!normalizedSearch) return true
      return (
        document.folio.toLowerCase().includes(normalizedSearch) ||
        document.client_name.toLowerCase().includes(normalizedSearch)
      )
    })
  }, [documents, onlyCash, search])

  const total = filteredDocuments.length
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount - 1)
  const visibleDocuments = useMemo(
    () =>
      filteredDocuments.slice(
        currentPage * PAGE_SIZE,
        (currentPage + 1) * PAGE_SIZE,
      ),
    [filteredDocuments, currentPage],
  )
  const startRow = total === 0 ? 0 : currentPage * PAGE_SIZE + 1
  const endRow = Math.min(total, (currentPage + 1) * PAGE_SIZE)

  const setLocalDocument = useCallback(
    (documentId: number, replacement: BankBsaleCashDocument) => {
      const cached = updateCachedBankCashDocuments(cacheScope, current =>
        current.map(document =>
          document.bsale_document_id === documentId
            ? replacement
            : document,
        ),
      )
      if (cached) {
        setDocuments(cached.data.documents)
      } else {
        setDocuments(current =>
          current.map(document =>
            document.bsale_document_id === documentId
              ? replacement
              : document,
          ),
        )
      }
    },
    [cacheScope],
  )

  const handleToggle = async (
    document: BankBsaleCashDocument,
    nextIsCash: boolean,
  ) => {
    if (
      document.deposit_status === 'DEPOSITED' ||
      pendingToggleIds.has(document.bsale_document_id)
    ) {
      return
    }
    setToggleError(null)
    setPendingToggleIds(current => {
      const next = new Set(current)
      next.add(document.bsale_document_id)
      return next
    })

    const optimisticDocument: BankBsaleCashDocument = {
      ...document,
      is_cash: nextIsCash,
      deposit_status: nextIsCash ? 'PENDING' : null,
      marked_at: new Date().toISOString(),
    }
    setLocalDocument(document.bsale_document_id, optimisticDocument)

    const result = await toggleBankDocumentCash({
      bsaleDocumentId: document.bsale_document_id,
      isCash: nextIsCash,
    })

    if (!result.ok) {
      setLocalDocument(document.bsale_document_id, document)
      setToggleError(result.error)
      toast.error(result.error)
    } else {
      const confirmedDocument: BankBsaleCashDocument = {
        ...optimisticDocument,
        is_cash: result.data.is_cash,
        deposit_status: result.data.is_cash ? result.data.deposit_status : null,
        marked_at: result.data.marked_at,
      }
      setLocalDocument(document.bsale_document_id, confirmedDocument)
      invalidateBankBalancesCache(cacheScope)
      toast.success(
        result.data.is_cash
          ? 'Documento marcado como Efectivo: Sí.'
          : 'Documento marcado como Efectivo: No.',
      )
    }

    setPendingToggleIds(current => {
      const next = new Set(current)
      next.delete(document.bsale_document_id)
      return next
    })
  }

  const handleDepositRegistered = (deposit: BankDocumentDeposit) => {
    const depositedIds = new Set(
      deposit.documents.map(document => document.bsale_document_id),
    )
    const cachedDocuments = updateCachedBankCashDocuments(
      cacheScope,
      current =>
        current.map(document =>
          depositedIds.has(document.bsale_document_id)
            ? { ...document, deposit_status: 'DEPOSITED' }
            : document,
        ),
    )
    if (cachedDocuments) {
      setDocuments(cachedDocuments.data.documents)
    } else {
      setDocuments(current =>
        current.map(document =>
          depositedIds.has(document.bsale_document_id)
            ? { ...document, deposit_status: 'DEPOSITED' }
            : document,
        ),
      )
    }

    const cachedHistory = prependCachedBankDocumentDeposit(cacheScope, deposit)
    if (cachedHistory) {
      setHistory(cachedHistory.data)
      setHistoryLastUpdatedAt(cachedHistory.updatedAt)
    } else {
      setHistory(current => [
        deposit,
        ...current.filter(item => item.id !== deposit.id),
      ])
    }
    invalidateBankBalancesCache(cacheScope)
  }

  const handleDepositVoided = (
    depositId: string,
    result: BankDocumentDepositVoidResult,
  ) => {
    const cachedHistory = updateCachedBankDocumentDeposit(
      cacheScope,
      depositId,
      deposit => ({
        ...deposit,
        status: 'VOIDED',
        voided_at: result.voided_at,
        void_reason: result.void_reason,
      }),
    )
    if (cachedHistory) {
      setHistory(cachedHistory.data)
      setHistoryLastUpdatedAt(cachedHistory.updatedAt)
    } else {
      setHistory(current =>
        current.map(deposit =>
          deposit.id === depositId
            ? {
                ...deposit,
                status: 'VOIDED',
                voided_at: result.voided_at,
                void_reason: result.void_reason,
              }
            : deposit,
        ),
      )
    }

    const releasedIds = new Set(result.released_document_ids)
    if (releasedIds.size > 0) {
      const cachedDocuments = updateCachedBankCashDocuments(
        cacheScope,
        current =>
          current.map(document =>
            releasedIds.has(document.bsale_document_id)
              ? { ...document, deposit_status: 'PENDING' }
              : document,
          ),
      )
      if (cachedDocuments) {
        setDocuments(cachedDocuments.data.documents)
      } else {
        setDocuments(current =>
          current.map(document =>
            releasedIds.has(document.bsale_document_id)
              ? { ...document, deposit_status: 'PENDING' }
              : document,
          ),
        )
      }
    }
    invalidateBankBalancesCache(cacheScope)
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-col gap-3 rounded-xl border border-theme-border bg-theme-surface px-3.5 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="grid grid-cols-2 gap-2 sm:max-w-md">
          <div className="rounded-lg border border-theme-border bg-theme-text/[0.02] px-3 py-2">
            <p className="text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">Pendientes de depósito</p>
            <p className="mt-0.5 font-mono text-lg font-black tabular-nums text-theme-text">
              {summary.pending_cash_count}
            </p>
          </div>
          <div className="rounded-lg border border-theme-accent/35 bg-theme-accent/[0.05] px-3 py-2">
            <p className="text-[10px] font-bold uppercase tracking-wide text-theme-accent">Total efectivo pendiente</p>
            <p className="mt-0.5 font-mono text-lg font-black tabular-nums text-theme-text">
              {formatClp(summary.pending_cash_total)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 self-start lg:self-center">
          <button
            type="button"
            onClick={openDepositModal}
            disabled={summary.pending_cash_count === 0}
            title={
              summary.pending_cash_count === 0
                ? 'Marca al menos un documento como Efectivo: Sí pendiente'
                : 'Registrar depósito'
            }
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-theme-accent px-3 text-xs font-bold text-white hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:opacity-45"
          >
            Registrar depósito
          </button>
        </div>
      </div>

      <div className="inline-flex self-start overflow-hidden rounded-lg border border-theme-border bg-theme-surface">
        <button
          type="button"
          onClick={() => handleSelectSubView('DOCS')}
          className={cn(
            'h-8 px-3 text-[11px] font-bold transition-colors',
            subView === 'DOCS'
              ? 'bg-theme-accent text-white'
              : 'text-theme-text-muted hover:bg-theme-text/5',
          )}
        >
          Documentos Bsale
        </button>
        <button
          type="button"
          onClick={() => handleSelectSubView('HISTORY')}
          className={cn(
            'h-8 border-l border-theme-border px-3 text-[11px] font-bold transition-colors',
            subView === 'HISTORY'
              ? 'bg-theme-accent text-white'
              : 'text-theme-text-muted hover:bg-theme-text/5',
          )}
        >
          Historial de depósitos
        </button>
      </div>

      {subView === 'DOCS' && error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {subView === 'DOCS' && toggleError && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{toggleError}</span>
        </div>
      )}

      {subView === 'DOCS' ? (
        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-theme-border bg-theme-surface">
          <div className="flex flex-col gap-2 border-b border-theme-border px-3 py-2.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <label className="relative min-w-64 flex-1">
                <span className="sr-only">Buscar por folio o cliente</span>
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-theme-text-muted" />
                <input
                  value={search}
                  onChange={event => {
                    setSearch(event.target.value)
                    setPage(0)
                  }}
                  placeholder="Buscar por factura/boleta o cliente…"
                  className={cn(erpInputClass, 'h-8 w-full pl-8 text-xs')}
                />
              </label>
              <div className="inline-flex overflow-hidden rounded-lg border border-theme-border">
                <button
                  type="button"
                  onClick={() => {
                    setOnlyCash(false)
                    setPage(0)
                  }}
                  className={cn(
                    'h-8 px-3 text-[11px] font-bold transition-colors',
                    !onlyCash
                      ? 'bg-theme-accent text-white'
                      : 'bg-theme-surface text-theme-text-muted hover:bg-theme-text/5',
                  )}
                >
                  Todas (desde 01-01-2026)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOnlyCash(true)
                    setPage(0)
                  }}
                  className={cn(
                    'h-8 border-l border-theme-border px-3 text-[11px] font-bold transition-colors',
                    onlyCash
                      ? 'bg-theme-accent text-white'
                      : 'bg-theme-surface text-theme-text-muted hover:bg-theme-text/5',
                  )}
                >
                  Solo efectivo pendiente
                </button>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-[10.5px] text-theme-text-muted">
                Actualizado {formatUpdatedTime(lastUpdatedAt)}
              </span>
              <button
                type="button"
                onClick={() => void handleRefreshDocuments()}
                disabled={loading}
                className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-theme-border px-2.5 text-xs font-semibold text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
                Actualizar
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full min-w-[1020px] text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-theme-border bg-theme-surface text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
                <tr>
                  <th className="px-3 py-2.5">Tipo</th>
                  <th className="px-3 py-2.5">Folio</th>
                  <th className="px-3 py-2.5">Fecha</th>
                  <th className="px-3 py-2.5">Cliente</th>
                  <th className="px-3 py-2.5 text-right">Monto</th>
                  <th className="px-3 py-2.5">Estado</th>
                  <th className="px-3 py-2.5">Efectivo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-theme-border/70">
                {loading && documents.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-10 text-center text-theme-text-muted">
                      <span className="inline-flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Cargando documentos Bsale…
                      </span>
                    </td>
                  </tr>
                ) : visibleDocuments.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-10 text-center text-theme-text-muted">
                      {onlyCash
                        ? 'No hay documentos marcados como Efectivo: Sí pendientes de depósito.'
                        : 'No se encontraron facturas o boletas para los filtros seleccionados.'}
                    </td>
                  </tr>
                ) : (
                  visibleDocuments.map(document => {
                    const locked = document.deposit_status === 'DEPOSITED'
                    const busy = pendingToggleIds.has(document.bsale_document_id)
                    return (
                      <tr
                        key={document.bsale_document_id}
                        className={cn(
                          'transition-colors hover:bg-theme-text/[0.025]',
                          document.is_cash && 'bg-emerald-500/[0.025]',
                        )}
                      >
                        <td className="px-3 py-2.5">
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
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono font-semibold text-theme-text">
                          {document.folio}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-theme-text-muted">
                          {formatDate(document.emission_date)}
                        </td>
                        <td className="max-w-[360px] px-3 py-2.5">
                          <p className="truncate font-medium text-theme-text" title={document.client_name}>
                            {document.client_name}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-theme-text">
                          {formatClp(document.total_amount)}
                        </td>
                        <td className="px-3 py-2.5">
                          {document.deposit_status === 'PENDING' ? (
                            <span className="inline-flex rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:text-amber-200">
                              Pendiente depósito
                            </span>
                          ) : document.deposit_status === 'DEPOSITED' ? (
                            <span className="inline-flex rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                              Depositado
                            </span>
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5">
                          <CashToggle
                            value={document.is_cash}
                            disabled={locked}
                            busy={busy}
                            onChange={next => void handleToggle(document, next)}
                          />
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
                ? 'Sin documentos'
                : `Mostrando ${startRow}–${endRow} de ${total} documentos`}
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
      ) : (
        <HistorialDepositosSection
          deposits={history}
          loading={historyLoading}
          error={historyError}
          lastUpdatedAt={historyLastUpdatedAt}
          onRefresh={handleRefreshHistory}
          onVoided={handleDepositVoided}
        />
      )}

      {depositModalOpen && (
        <RegistrarDepositoDocumentosModal
          documents={documents}
          accounts={accounts}
          accountsLoading={accountsLoading}
          accountsError={accountsError}
          onClose={() => setDepositModalOpen(false)}
          onRegistered={handleDepositRegistered}
        />
      )}
    </div>
  )
}
