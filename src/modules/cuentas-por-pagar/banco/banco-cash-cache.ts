import type {
  BankBalancesAndMovements,
  BankBsaleCashDocument,
  BankBsaleCashDocumentsSummary,
  BankDestinationAccount,
  BankDirectIncome,
  BankDocumentDeposit,
} from '../banco-types'

export const BANK_CASH_DOCS_TTL_MS = 5 * 60 * 1000
export const BANK_DOCUMENT_DEPOSITS_TTL_MS = 5 * 60 * 1000
export const BANK_DIRECT_INCOMES_TTL_MS = 5 * 60 * 1000
export const BANK_BALANCES_TTL_MS = 5 * 60 * 1000

export interface BankCashDocumentsData {
  documents: BankBsaleCashDocument[]
  summary: BankBsaleCashDocumentsSummary
  total: number
}

export interface BankCashDocumentsCacheEntry {
  data: BankCashDocumentsData
  updatedAt: number
}

export interface BankDocumentDepositsCacheEntry {
  data: BankDocumentDeposit[]
  updatedAt: number
}

export interface BankDestinationAccountsCacheEntry {
  data: BankDestinationAccount[]
  updatedAt: number
}

export interface BankDirectIncomesCacheEntry {
  data: BankDirectIncome[]
  updatedAt: number
}

export interface BankBalancesCacheEntry {
  data: BankBalancesAndMovements
  updatedAt: number
}

const documentsCache = new Map<string, BankCashDocumentsCacheEntry>()
const documentsInFlight = new Map<string, Promise<BankCashDocumentsCacheEntry>>()
const documentDepositsCache = new Map<string, BankDocumentDepositsCacheEntry>()
const documentDepositsInFlight = new Map<string, Promise<BankDocumentDepositsCacheEntry>>()
const destinationAccountsCache = new Map<string, BankDestinationAccountsCacheEntry>()
const destinationAccountsInFlight = new Map<string, Promise<BankDestinationAccountsCacheEntry>>()
const directIncomesCache = new Map<string, BankDirectIncomesCacheEntry>()
const directIncomesInFlight = new Map<string, Promise<BankDirectIncomesCacheEntry>>()
const bankBalancesCache = new Map<string, BankBalancesCacheEntry>()
const bankBalancesInFlight = new Map<string, Promise<BankBalancesCacheEntry>>()
const bankBalancesGenerations = new Map<string, number>()

function getBankBalancesGeneration(scope: string): number {
  return bankBalancesGenerations.get(scope) ?? 0
}

function sortDirectIncomes(incomes: BankDirectIncome[]): BankDirectIncome[] {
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

function isFresh(updatedAt: number, now = Date.now()): boolean {
  return now - updatedAt < BANK_CASH_DOCS_TTL_MS
}

export function summarizeBankCashDocuments(
  documents: BankBsaleCashDocument[],
): BankBsaleCashDocumentsSummary {
  let pendingCashCount = 0
  let pendingCashTotal = 0
  for (const document of documents) {
    if (document.is_cash && document.deposit_status === 'PENDING') {
      pendingCashCount += 1
      pendingCashTotal += Number(document.total_amount || 0)
    }
  }
  return {
    pending_cash_count: pendingCashCount,
    pending_cash_total: pendingCashTotal,
  }
}

function buildEntry(
  documents: BankBsaleCashDocument[],
  updatedAt = Date.now(),
): BankCashDocumentsCacheEntry {
  return {
    data: {
      documents,
      summary: summarizeBankCashDocuments(documents),
      total: documents.length,
    },
    updatedAt,
  }
}

export function getFreshBankCashDocuments(
  scope: string,
): BankCashDocumentsCacheEntry | null {
  const entry = documentsCache.get(scope)
  return entry && isFresh(entry.updatedAt) ? entry : null
}

export function setCachedBankCashDocuments(
  scope: string,
  documents: BankBsaleCashDocument[],
): BankCashDocumentsCacheEntry {
  const entry = buildEntry(documents)
  documentsCache.set(scope, entry)
  return entry
}

export function updateCachedBankCashDocuments(
  scope: string,
  updater: (documents: BankBsaleCashDocument[]) => BankBsaleCashDocument[],
): BankCashDocumentsCacheEntry | null {
  const current = documentsCache.get(scope)
  if (!current) return null
  const nextDocuments = updater(current.data.documents)
  const entry = buildEntry(nextDocuments, current.updatedAt)
  documentsCache.set(scope, entry)
  return entry
}

export function fetchBankCashDocumentsCached(
  scope: string,
  fetcher: () => Promise<BankBsaleCashDocument[]>,
  forceRefresh = false,
): Promise<BankCashDocumentsCacheEntry> {
  if (!forceRefresh) {
    const cached = getFreshBankCashDocuments(scope)
    if (cached) return Promise.resolve(cached)
  }
  const existing = documentsInFlight.get(scope)
  if (existing) return existing

  const promise = fetcher()
    .then(documents => setCachedBankCashDocuments(scope, documents))
    .finally(() => {
      if (documentsInFlight.get(scope) === promise) {
        documentsInFlight.delete(scope)
      }
    })

  documentsInFlight.set(scope, promise)
  return promise
}

export function getFreshBankDocumentDeposits(
  scope: string,
): BankDocumentDepositsCacheEntry | null {
  const entry = documentDepositsCache.get(scope)
  if (!entry) return null
  return Date.now() - entry.updatedAt < BANK_DOCUMENT_DEPOSITS_TTL_MS
    ? entry
    : null
}

export function setCachedBankDocumentDeposits(
  scope: string,
  deposits: BankDocumentDeposit[],
  updatedAt = Date.now(),
): BankDocumentDepositsCacheEntry {
  const entry = { data: deposits, updatedAt }
  documentDepositsCache.set(scope, entry)
  return entry
}

export function fetchBankDocumentDepositsCached(
  scope: string,
  fetcher: () => Promise<BankDocumentDeposit[]>,
  forceRefresh = false,
): Promise<BankDocumentDepositsCacheEntry> {
  if (!forceRefresh) {
    const cached = getFreshBankDocumentDeposits(scope)
    if (cached) return Promise.resolve(cached)
  }
  const existing = documentDepositsInFlight.get(scope)
  if (existing) return existing

  const promise = fetcher()
    .then(deposits => setCachedBankDocumentDeposits(scope, deposits))
    .finally(() => {
      if (documentDepositsInFlight.get(scope) === promise) {
        documentDepositsInFlight.delete(scope)
      }
    })

  documentDepositsInFlight.set(scope, promise)
  return promise
}

export function prependCachedBankDocumentDeposit(
  scope: string,
  deposit: BankDocumentDeposit,
): BankDocumentDepositsCacheEntry | null {
  const current = documentDepositsCache.get(scope)
  if (!current) return null
  const existingIndex = current.data.findIndex(item => item.id === deposit.id)
  const deposits =
    existingIndex >= 0
      ? current.data.map(item => (item.id === deposit.id ? deposit : item))
      : [deposit, ...current.data]
  const entry = { data: deposits, updatedAt: current.updatedAt }
  documentDepositsCache.set(scope, entry)
  return entry
}

export function updateCachedBankDocumentDeposit(
  scope: string,
  depositId: string,
  updater: (deposit: BankDocumentDeposit) => BankDocumentDeposit,
): BankDocumentDepositsCacheEntry | null {
  const current = documentDepositsCache.get(scope)
  if (!current) return null
  const deposits = current.data.map(deposit =>
    deposit.id === depositId ? updater(deposit) : deposit,
  )
  const entry = { data: deposits, updatedAt: current.updatedAt }
  documentDepositsCache.set(scope, entry)
  return entry
}

export function getFreshBankDestinationAccounts(
  scope: string,
): BankDestinationAccountsCacheEntry | null {
  const entry = destinationAccountsCache.get(scope)
  if (!entry) return null
  return Date.now() - entry.updatedAt < BANK_CASH_DOCS_TTL_MS ? entry : null
}

export function fetchBankDestinationAccountsCached(
  scope: string,
  fetcher: () => Promise<BankDestinationAccount[]>,
  forceRefresh = false,
): Promise<BankDestinationAccountsCacheEntry> {
  if (!forceRefresh) {
    const cached = getFreshBankDestinationAccounts(scope)
    if (cached) return Promise.resolve(cached)
  }
  const existing = destinationAccountsInFlight.get(scope)
  if (existing) return existing

  const promise = fetcher()
    .then(accounts => {
      const entry: BankDestinationAccountsCacheEntry = {
        data: accounts,
        updatedAt: Date.now(),
      }
      destinationAccountsCache.set(scope, entry)
      return entry
    })
    .finally(() => {
      if (destinationAccountsInFlight.get(scope) === promise) {
        destinationAccountsInFlight.delete(scope)
      }
    })

  destinationAccountsInFlight.set(scope, promise)
  return promise
}

export function getFreshBankDirectIncomes(
  scope: string,
): BankDirectIncomesCacheEntry | null {
  const entry = directIncomesCache.get(scope)
  if (!entry) return null
  return Date.now() - entry.updatedAt < BANK_DIRECT_INCOMES_TTL_MS
    ? entry
    : null
}

export function fetchBankDirectIncomesCached(
  scope: string,
  fetcher: () => Promise<BankDirectIncome[]>,
  forceRefresh = false,
): Promise<BankDirectIncomesCacheEntry> {
  if (!forceRefresh) {
    const cached = getFreshBankDirectIncomes(scope)
    if (cached) return Promise.resolve(cached)
  }
  const existing = directIncomesInFlight.get(scope)
  if (existing) return existing

  const promise = fetcher()
    .then(incomes => {
      const entry: BankDirectIncomesCacheEntry = {
        data: sortDirectIncomes(incomes),
        updatedAt: Date.now(),
      }
      directIncomesCache.set(scope, entry)
      return entry
    })
    .finally(() => {
      if (directIncomesInFlight.get(scope) === promise) {
        directIncomesInFlight.delete(scope)
      }
    })

  directIncomesInFlight.set(scope, promise)
  return promise
}

export function prependCachedBankDirectIncome(
  scope: string,
  income: BankDirectIncome,
): BankDirectIncomesCacheEntry | null {
  const current = directIncomesCache.get(scope)
  if (!current) return null
  const exists = current.data.some(item => item.id === income.id)
  const next = exists
    ? current.data.map(item => (item.id === income.id ? income : item))
    : [...current.data, income]
  const entry: BankDirectIncomesCacheEntry = {
    data: sortDirectIncomes(next),
    updatedAt: current.updatedAt,
  }
  directIncomesCache.set(scope, entry)
  return entry
}

export function updateCachedBankDirectIncome(
  scope: string,
  incomeId: string,
  updater: (income: BankDirectIncome) => BankDirectIncome,
): BankDirectIncomesCacheEntry | null {
  const current = directIncomesCache.get(scope)
  if (!current) return null
  const next = current.data.map(income =>
    income.id === incomeId ? updater(income) : income,
  )
  const entry: BankDirectIncomesCacheEntry = {
    data: sortDirectIncomes(next),
    updatedAt: current.updatedAt,
  }
  directIncomesCache.set(scope, entry)
  return entry
}

export function getFreshBankBalances(
  scope: string,
): BankBalancesCacheEntry | null {
  const entry = bankBalancesCache.get(scope)
  if (!entry) return null
  return Date.now() - entry.updatedAt < BANK_BALANCES_TTL_MS ? entry : null
}

export function fetchBankBalancesCached(
  scope: string,
  fetcher: () => Promise<BankBalancesAndMovements>,
  forceRefresh = false,
): Promise<BankBalancesCacheEntry> {
  if (!forceRefresh) {
    const cached = getFreshBankBalances(scope)
    if (cached) return Promise.resolve(cached)
  }
  const existing = bankBalancesInFlight.get(scope)
  if (existing) return existing

  const startGeneration = getBankBalancesGeneration(scope)
  const promise = fetcher()
    .then(data => {
      const entry: BankBalancesCacheEntry = { data, updatedAt: Date.now() }
      if (getBankBalancesGeneration(scope) === startGeneration) {
        bankBalancesCache.set(scope, entry)
      }
      return entry
    })
    .finally(() => {
      if (bankBalancesInFlight.get(scope) === promise) {
        bankBalancesInFlight.delete(scope)
      }
    })

  bankBalancesInFlight.set(scope, promise)
  return promise
}

export function invalidateBankBalancesCache(scope?: string): void {
  if (scope) {
    bankBalancesGenerations.set(scope, getBankBalancesGeneration(scope) + 1)
    bankBalancesCache.delete(scope)
    bankBalancesInFlight.delete(scope)
    return
  }
  for (const key of new Set([
    ...bankBalancesCache.keys(),
    ...bankBalancesInFlight.keys(),
  ])) {
    bankBalancesGenerations.set(key, getBankBalancesGeneration(key) + 1)
  }
  bankBalancesCache.clear()
  bankBalancesInFlight.clear()
}

export function clearBankCashDocumentsCache(scope?: string): void {
  if (scope) {
    documentsCache.delete(scope)
    documentsInFlight.delete(scope)
    documentDepositsCache.delete(scope)
    documentDepositsInFlight.delete(scope)
    destinationAccountsCache.delete(scope)
    destinationAccountsInFlight.delete(scope)
    directIncomesCache.delete(scope)
    directIncomesInFlight.delete(scope)
    bankBalancesGenerations.set(scope, getBankBalancesGeneration(scope) + 1)
    bankBalancesCache.delete(scope)
    bankBalancesInFlight.delete(scope)
    return
  }
  documentsCache.clear()
  documentsInFlight.clear()
  documentDepositsCache.clear()
  documentDepositsInFlight.clear()
  destinationAccountsCache.clear()
  destinationAccountsInFlight.clear()
  directIncomesCache.clear()
  directIncomesInFlight.clear()
  for (const key of new Set([
    ...bankBalancesCache.keys(),
    ...bankBalancesInFlight.keys(),
  ])) {
    bankBalancesGenerations.set(key, getBankBalancesGeneration(key) + 1)
  }
  bankBalancesCache.clear()
  bankBalancesInFlight.clear()
}
