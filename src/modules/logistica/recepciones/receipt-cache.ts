import type {
  PurchaseOrderPending,
  ReceiptInvoiceSummary,
  ReceiptWarehouseOption,
} from '@/app/actions/logistica/recepciones'
import type {
  LinkableGuideCandidate,
  LinkableInvoiceCandidate,
} from '@/lib/logistica/receipt-document-links'
import type { Location } from '@/app/actions/logistica/locations'

export const RECEIPT_DATA_TTL_MS = 60_000
export const RECEIPT_CATALOG_TTL_MS = 300_000
export const MAX_PREFETCH_CONCURRENCY = 2
export const MAX_INITIAL_PREFETCH_POS = 4

type CacheEntry<T> = {
  data: T
  loadedAt: number
}

export type TrayUiState = {
  search: string
  filterTab: 'ALL' | 'PENDING' | 'PARTIAL' | 'RECEIVED'
  scrollY: number
}

const trayDataCache = new Map<string, CacheEntry<PurchaseOrderPending[]>>()
const trayUiStateCache = new Map<string, TrayUiState>()
const trayInFlight = new Map<string, Promise<PurchaseOrderPending[]>>()

const locationsCache = new Map<string, CacheEntry<Location[]>>()
const locationsInFlight = new Map<string, Promise<Location[]>>()

const warehousesCache = new Map<string, CacheEntry<ReceiptWarehouseOption[]>>()
const warehousesInFlight = new Map<string, Promise<ReceiptWarehouseOption[]>>()

const worksheetCache = new Map<string, CacheEntry<unknown>>()
const worksheetInFlight = new Map<string, Promise<unknown>>()

const detailCache = new Map<string, CacheEntry<unknown>>()
const detailInFlight = new Map<string, Promise<unknown>>()

const invoicesCache = new Map<string, CacheEntry<ReceiptInvoiceSummary[]>>()
const invoicesInFlight = new Map<string, Promise<ReceiptInvoiceSummary[]>>()

export interface LinkCandidateQueryResult<T> {
  candidates: T[]
  migrationPending?: boolean
  error?: string
}

const linkableInvoicesCache = new Map<string, CacheEntry<LinkCandidateQueryResult<LinkableInvoiceCandidate>>>()
const linkableInvoicesInFlight = new Map<string, Promise<LinkCandidateQueryResult<LinkableInvoiceCandidate>>>()

const linkableGuidesCache = new Map<string, CacheEntry<LinkCandidateQueryResult<LinkableGuideCandidate>>>()
const linkableGuidesInFlight = new Map<string, Promise<LinkCandidateQueryResult<LinkableGuideCandidate>>>()

const keyGenerations = new Map<string, number>()

function getGeneration(key: string): number {
  return keyGenerations.get(key) ?? 0
}

function bumpGeneration(key: string): void {
  keyGenerations.set(key, getGeneration(key) + 1)
}

export function buildReceiptCacheScope(parts: {
  companyId?: string | null
  userKey?: string | null
  canViewEconomics?: boolean
  canViewReceiptAmounts?: boolean
}): string {
  const company = (parts.companyId || 'no-company').trim().toLowerCase()
  const user = (parts.userKey || 'anon').trim().toLowerCase()
  const econ = parts.canViewEconomics ? '1' : '0'
  const amounts = parts.canViewReceiptAmounts ?? parts.canViewEconomics ? '1' : '0'
  return `${company}::${user}:e${econ}:a${amounts}`
}

function poScopedKey(scope: string, poId: string): string {
  return `${scope}::${poId}`
}

export function isFresh(loadedAt: number, ttlMs: number, now = Date.now()): boolean {
  return now - loadedAt < ttlMs
}

function dedupFetch<T>(
  cache: Map<string, CacheEntry<T>>,
  inFlight: Map<string, Promise<T>>,
  key: string,
  ttlMs: number,
  fetcher: () => Promise<T>,
  forceRefresh = false,
): Promise<T> {
  if (!forceRefresh) {
    const cached = cache.get(key)
    if (cached && isFresh(cached.loadedAt, ttlMs)) {
      return Promise.resolve(cached.data)
    }
  }
  const existing = inFlight.get(key)
  if (existing) return existing

  const startGeneration = getGeneration(key)
  const promise = fetcher()
    .then(data => {
      if (data != null && getGeneration(key) === startGeneration) {
        cache.set(key, { data, loadedAt: Date.now() })
      }
      return data
    })
    .finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key)
      }
    })

  inFlight.set(key, promise)
  return promise
}

// ─── Tray List & UI State ─────────────────────────────────────────────────────

export function getCachedTrayPOs(scope: string): PurchaseOrderPending[] | null {
  const entry = trayDataCache.get(scope)
  return entry ? entry.data : null
}

export function fetchTrayPOsCached(
  scope: string,
  fetcher: () => Promise<PurchaseOrderPending[]>,
  forceRefresh = false,
): Promise<PurchaseOrderPending[]> {
  return dedupFetch(trayDataCache, trayInFlight, scope, RECEIPT_DATA_TTL_MS, fetcher, forceRefresh)
}

export function getSavedTrayUiState(scope: string): TrayUiState | null {
  return trayUiStateCache.get(scope) ?? null
}

export function saveTrayUiState(scope: string, state: TrayUiState): void {
  trayUiStateCache.set(scope, state)
}

// ─── Company Catalogs (Locations & Warehouses) ────────────────────────────────

export function getCachedLocations(scope: string): Location[] | null {
  const entry = locationsCache.get(scope)
  return entry && isFresh(entry.loadedAt, RECEIPT_CATALOG_TTL_MS) ? entry.data : null
}

export function fetchLocationsCached(
  scope: string,
  fetcher: () => Promise<Location[]>,
): Promise<Location[]> {
  return dedupFetch(locationsCache, locationsInFlight, scope, RECEIPT_CATALOG_TTL_MS, fetcher)
}

export function getCachedWarehouses(scope: string): ReceiptWarehouseOption[] | null {
  const entry = warehousesCache.get(scope)
  return entry && isFresh(entry.loadedAt, RECEIPT_CATALOG_TTL_MS) ? entry.data : null
}

export function fetchWarehousesCached(
  scope: string,
  fetcher: () => Promise<ReceiptWarehouseOption[]>,
): Promise<ReceiptWarehouseOption[]> {
  return dedupFetch(warehousesCache, warehousesInFlight, scope, RECEIPT_CATALOG_TTL_MS, fetcher)
}

// ─── PO Worksheet (Pending / Partial Edit) ────────────────────────────────────

export function getCachedWorksheetPo<T>(scope: string, poId: string): T | null {
  const entry = worksheetCache.get(poScopedKey(scope, poId))
  return entry ? (entry.data as T) : null
}

export function fetchWorksheetPoCached<T>(
  scope: string,
  poId: string,
  fetcher: () => Promise<T>,
  forceRefresh = false,
): Promise<T> {
  return dedupFetch(
    worksheetCache as Map<string, CacheEntry<T>>,
    worksheetInFlight as Map<string, Promise<T>>,
    poScopedKey(scope, poId),
    RECEIPT_DATA_TTL_MS,
    fetcher,
    forceRefresh,
  )
}

// ─── PO Consultation Detail (Completed / Partial Detail) ──────────────────────

export function getCachedReceiptDetail<T>(scope: string, poId: string): T | null {
  const entry = detailCache.get(poScopedKey(scope, poId))
  return entry ? (entry.data as T) : null
}

export function setCachedReceiptDetail<T>(scope: string, poId: string, data: T): void {
  detailCache.set(poScopedKey(scope, poId), { data, loadedAt: Date.now() })
}

export function fetchReceiptDetailCached<T>(
  scope: string,
  poId: string,
  fetcher: () => Promise<T>,
  forceRefresh = false,
): Promise<T> {
  return dedupFetch(
    detailCache as Map<string, CacheEntry<T>>,
    detailInFlight as Map<string, Promise<T>>,
    poScopedKey(scope, poId),
    RECEIPT_DATA_TTL_MS,
    fetcher,
    forceRefresh,
  )
}

// ─── PO Registered Invoices Metadata ──────────────────────────────────────────

export function getCachedReceiptInvoices(scope: string, poId: string): ReceiptInvoiceSummary[] | null {
  const entry = invoicesCache.get(poScopedKey(scope, poId))
  return entry ? entry.data : null
}

export function fetchReceiptInvoicesCached(
  scope: string,
  poId: string,
  fetcher: () => Promise<ReceiptInvoiceSummary[]>,
  forceRefresh = false,
): Promise<ReceiptInvoiceSummary[]> {
  return dedupFetch(
    invoicesCache,
    invoicesInFlight,
    poScopedKey(scope, poId),
    RECEIPT_DATA_TTL_MS,
    fetcher,
    forceRefresh,
  )
}

// ─── Linkable Document Candidates (Supplier-scoped, 60s TTL) ─────────────────

function linkCandidateKey(scope: string, supplierId: string, poId?: string | null): string {
  return `${scope}::sup:${supplierId}::po:${poId || 'none'}`
}

export function getCachedLinkableInvoiceCandidates(
  scope: string,
  supplierId: string,
  poId?: string | null,
): LinkCandidateQueryResult<LinkableInvoiceCandidate> | null {
  const entry = linkableInvoicesCache.get(linkCandidateKey(scope, supplierId, poId))
  return entry && isFresh(entry.loadedAt, RECEIPT_DATA_TTL_MS) ? entry.data : null
}

export function fetchLinkableInvoiceCandidatesCached(
  scope: string,
  supplierId: string,
  poId: string | null | undefined,
  fetcher: () => Promise<LinkCandidateQueryResult<LinkableInvoiceCandidate>>,
  forceRefresh = false,
): Promise<LinkCandidateQueryResult<LinkableInvoiceCandidate>> {
  return dedupFetch(
    linkableInvoicesCache,
    linkableInvoicesInFlight,
    linkCandidateKey(scope, supplierId, poId),
    RECEIPT_DATA_TTL_MS,
    fetcher,
    forceRefresh,
  )
}

export function prefetchLinkableInvoiceCandidatesCached(
  scope: string,
  supplierId: string,
  poId: string | null | undefined,
  fetcher: () => Promise<LinkCandidateQueryResult<LinkableInvoiceCandidate>>,
): void {
  if (!supplierId) return
  if (getCachedLinkableInvoiceCandidates(scope, supplierId, poId)) return
  void fetchLinkableInvoiceCandidatesCached(scope, supplierId, poId, fetcher).catch(() => {})
}

export function getCachedLinkableGuideCandidates(
  scope: string,
  supplierId: string,
  poId?: string | null,
): LinkCandidateQueryResult<LinkableGuideCandidate> | null {
  const entry = linkableGuidesCache.get(linkCandidateKey(scope, supplierId, poId))
  return entry && isFresh(entry.loadedAt, RECEIPT_DATA_TTL_MS) ? entry.data : null
}

export function fetchLinkableGuideCandidatesCached(
  scope: string,
  supplierId: string,
  poId: string | null | undefined,
  fetcher: () => Promise<LinkCandidateQueryResult<LinkableGuideCandidate>>,
  forceRefresh = false,
): Promise<LinkCandidateQueryResult<LinkableGuideCandidate>> {
  return dedupFetch(
    linkableGuidesCache,
    linkableGuidesInFlight,
    linkCandidateKey(scope, supplierId, poId),
    RECEIPT_DATA_TTL_MS,
    fetcher,
    forceRefresh,
  )
}

export function prefetchLinkableGuideCandidatesCached(
  scope: string,
  supplierId: string,
  poId: string | null | undefined,
  fetcher: () => Promise<LinkCandidateQueryResult<LinkableGuideCandidate>>,
): void {
  if (!supplierId) return
  if (getCachedLinkableGuideCandidates(scope, supplierId, poId)) return
  void fetchLinkableGuideCandidatesCached(scope, supplierId, poId, fetcher).catch(() => {})
}

// ─── Bounded Background Prefetch Queue ────────────────────────────────────────

export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  const safeLimit = Math.max(1, limit)
  let index = 0
  const runners = Array.from({ length: Math.min(safeLimit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]
      try {
        await worker(current)
      } catch {
        // Best-effort prefetch; errors are handled on explicit open.
      }
    }
  })
  await Promise.all(runners)
}

// ─── Invalidation ─────────────────────────────────────────────────────────────

export function invalidateReceiptPoCache(poId: string): void {
  const suffix = `::${poId}`
  for (const map of [worksheetCache, detailCache, invoicesCache]) {
    for (const key of map.keys()) {
      if (key.endsWith(suffix)) {
        bumpGeneration(key)
        map.delete(key)
      }
    }
  }
  for (const inFlightMap of [worksheetInFlight, detailInFlight, invoicesInFlight]) {
    for (const key of inFlightMap.keys()) {
      if (key.endsWith(suffix)) {
        bumpGeneration(key)
        inFlightMap.delete(key)
      }
    }
  }
  for (const key of trayDataCache.keys()) {
    bumpGeneration(key)
  }
  for (const key of trayInFlight.keys()) {
    bumpGeneration(key)
    trayInFlight.delete(key)
  }
  trayDataCache.clear()
}

export function invalidateReceiptDocumentLinkCaches(poIds: string[], supplierId?: string | null): void {
  const uniquePoIds = Array.from(new Set(poIds.filter(Boolean)))
  for (const poId of uniquePoIds) {
    const suffix = `::${poId}`
    for (const map of [worksheetCache, detailCache, invoicesCache]) {
      for (const key of map.keys()) {
        if (key.endsWith(suffix)) {
          bumpGeneration(key)
          map.delete(key)
        }
      }
    }
    for (const inFlightMap of [worksheetInFlight, detailInFlight, invoicesInFlight]) {
      for (const key of inFlightMap.keys()) {
        if (key.endsWith(suffix)) {
          bumpGeneration(key)
          inFlightMap.delete(key)
        }
      }
    }
  }

  const supplierFragment = supplierId ? `::sup:${supplierId}::` : null
  for (const map of [linkableInvoicesCache, linkableGuidesCache]) {
    for (const key of map.keys()) {
      if (!supplierFragment || key.includes(supplierFragment)) {
        bumpGeneration(key)
        map.delete(key)
      }
    }
  }
  for (const inFlightMap of [linkableInvoicesInFlight, linkableGuidesInFlight]) {
    for (const key of inFlightMap.keys()) {
      if (!supplierFragment || key.includes(supplierFragment)) {
        bumpGeneration(key)
        inFlightMap.delete(key)
      }
    }
  }
}

export function clearAllReceiptCaches(): void {
  for (const key of [
    ...trayDataCache.keys(),
    ...trayInFlight.keys(),
    ...locationsCache.keys(),
    ...locationsInFlight.keys(),
    ...warehousesCache.keys(),
    ...warehousesInFlight.keys(),
    ...worksheetCache.keys(),
    ...worksheetInFlight.keys(),
    ...detailCache.keys(),
    ...detailInFlight.keys(),
    ...invoicesCache.keys(),
    ...invoicesInFlight.keys(),
    ...linkableInvoicesCache.keys(),
    ...linkableInvoicesInFlight.keys(),
    ...linkableGuidesCache.keys(),
    ...linkableGuidesInFlight.keys(),
  ]) {
    bumpGeneration(key)
  }
  trayDataCache.clear()
  trayUiStateCache.clear()
  locationsCache.clear()
  warehousesCache.clear()
  worksheetCache.clear()
  detailCache.clear()
  invoicesCache.clear()
  linkableInvoicesCache.clear()
  linkableGuidesCache.clear()
  trayInFlight.clear()
  locationsInFlight.clear()
  warehousesInFlight.clear()
  worksheetInFlight.clear()
  detailInFlight.clear()
  invoicesInFlight.clear()
  linkableInvoicesInFlight.clear()
  linkableGuidesInFlight.clear()
}
