import type { InboxDocument } from './types'

export const CXP_DATA_TTL_MS = 60_000
export const CXP_CATALOG_TTL_MS = 300_000
export const MAX_PREFETCH_CONCURRENCY = 2
export const MAX_INITIAL_PREFETCH_INVOICES = 4

type CacheEntry<T> = {
  data: T
  loadedAt: number
}

export type CxpWarehouseDocsResult = { documents: InboxDocument[] } | { error: string }

export type CxpInboxUiState = {
  activeTab: string
  searchQuery: string
  supplierRut: string
  folioQuery: string
  dateFrom: string
  dateTo: string
  receiptDateFrom: string
  receiptDateTo: string
  reconciliationFilter: string
  page: number
  sortColumn: string
  sortDirection: 'asc' | 'desc'
  scrollY: number
}

const uiStateCache = new Map<string, CxpInboxUiState>()
const warehouseDocsCache = new Map<string, CacheEntry<CxpWarehouseDocsResult>>()
const warehouseDocsInFlight = new Map<string, Promise<CxpWarehouseDocsResult>>()
const catalogCache = new Map<string, CacheEntry<unknown>>()
const catalogInFlight = new Map<string, Promise<unknown>>()
const keyGenerations = new Map<string, number>()

function getGeneration(key: string): number {
  return keyGenerations.get(key) ?? 0
}

function bumpGeneration(key: string): void {
  keyGenerations.set(key, getGeneration(key) + 1)
}

export function buildCxpCacheScope(parts: {
  companyId?: string | null
  userKey?: string | null
  permissionScope?: string | null
}): string {
  const company = (parts.companyId || 'd1000000-0000-0000-0000-000000000001').trim().toLowerCase()
  const user = (parts.userKey || 'anon').trim().toLowerCase()
  const perm = (parts.permissionScope || 'cxp').trim().toLowerCase()
  return `${company}::${user}::${perm}`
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

// ─── UI State Persistence (Filters, Search, Tab, Scroll) ─────────────────────

export function getCachedCxpUiState(scope: string): CxpInboxUiState | null {
  return uiStateCache.get(scope) ?? null
}

export function setCachedCxpUiState(scope: string, state: CxpInboxUiState): void {
  uiStateCache.set(scope, state)
}

// ─── Warehouse Receipt Document Metadata (60s TTL, No Binary Download) ────────

function warehouseDocsKey(scope: string, receiptIds: string[]): string {
  const normalized = Array.from(new Set(receiptIds.filter(Boolean))).sort().join(',')
  return `${scope}::docs:${normalized}`
}

export function getCachedWarehouseDocs(
  scope: string,
  receiptIds: string[],
): CxpWarehouseDocsResult | null {
  if (receiptIds.length === 0) return null
  const entry = warehouseDocsCache.get(warehouseDocsKey(scope, receiptIds))
  return entry && isFresh(entry.loadedAt, CXP_DATA_TTL_MS) ? entry.data : null
}

export function fetchWarehouseDocsCached(
  scope: string,
  receiptIds: string[],
  fetcher: () => Promise<CxpWarehouseDocsResult>,
  forceRefresh = false,
): Promise<CxpWarehouseDocsResult> {
  if (receiptIds.length === 0) {
    return Promise.resolve({ documents: [] })
  }
  return dedupFetch(
    warehouseDocsCache,
    warehouseDocsInFlight,
    warehouseDocsKey(scope, receiptIds),
    CXP_DATA_TTL_MS,
    fetcher,
    forceRefresh,
  )
}

export function prefetchWarehouseDocsCached(
  scope: string,
  receiptIds: string[],
  fetcher: () => Promise<CxpWarehouseDocsResult>,
): Promise<void> {
  if (receiptIds.length === 0) return Promise.resolve()
  if (getCachedWarehouseDocs(scope, receiptIds)) return Promise.resolve()
  return fetchWarehouseDocsCached(scope, receiptIds, fetcher)
    .then(() => undefined)
    .catch(() => undefined)
}

// ─── Catalog Cache (5 min TTL) ───────────────────────────────────────────────

export function fetchCxpCatalogCached<T>(
  scope: string,
  catalogName: string,
  fetcher: () => Promise<T>,
  forceRefresh = false,
): Promise<T> {
  return dedupFetch(
    catalogCache as Map<string, CacheEntry<T>>,
    catalogInFlight as Map<string, Promise<T>>,
    `${scope}::cat:${catalogName}`,
    CXP_CATALOG_TTL_MS,
    fetcher,
    forceRefresh,
  )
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
        // Best-effort prefetch; errors are handled on explicit user open.
      }
    }
  })
  await Promise.all(runners)
}

// ─── Selective Invalidation ──────────────────────────────────────────────────

export function invalidateCxpReceiptDocsCache(receiptIds?: string[]): void {
  if (!receiptIds || receiptIds.length === 0) {
    for (const key of warehouseDocsCache.keys()) bumpGeneration(key)
    for (const key of warehouseDocsInFlight.keys()) bumpGeneration(key)
    warehouseDocsCache.clear()
    warehouseDocsInFlight.clear()
    return
  }

  const targetSet = new Set(receiptIds.filter(Boolean))
  for (const map of [warehouseDocsCache, warehouseDocsInFlight]) {
    for (const key of map.keys()) {
      const idsPart = key.split('::docs:')[1] ?? ''
      if (idsPart.split(',').some(id => targetSet.has(id))) {
        bumpGeneration(key)
        map.delete(key)
      }
    }
  }
}

export function clearAllCxpCaches(): void {
  for (const key of [
    ...warehouseDocsCache.keys(),
    ...warehouseDocsInFlight.keys(),
    ...catalogCache.keys(),
    ...catalogInFlight.keys(),
  ]) {
    bumpGeneration(key)
  }
  uiStateCache.clear()
  warehouseDocsCache.clear()
  warehouseDocsInFlight.clear()
  catalogCache.clear()
  catalogInFlight.clear()
}
