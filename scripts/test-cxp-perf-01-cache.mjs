import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import {
  buildCxpCacheScope,
  clearAllCxpCaches,
  CXP_CATALOG_TTL_MS,
  CXP_DATA_TTL_MS,
  fetchCxpCatalogCached,
  fetchWarehouseDocsCached,
  getCachedCxpUiState,
  getCachedWarehouseDocs,
  invalidateCxpReceiptDocsCache,
  MAX_INITIAL_PREFETCH_INVOICES,
  MAX_PREFETCH_CONCURRENCY,
  prefetchWarehouseDocsCached,
  runWithConcurrency,
  setCachedCxpUiState,
} from '../src/modules/cuentas-por-pagar/cxp-cache.ts'

test('CXP-PERF-01: segmentación, TTL 60s/5m, deduplicación in-flight y comparación antes/después', async () => {
  clearAllCxpCaches()
  assert.equal(CXP_DATA_TTL_MS, 60_000)
  assert.equal(CXP_CATALOG_TTL_MS, 300_000)
  assert.equal(MAX_PREFETCH_CONCURRENCY, 2)
  assert.equal(MAX_INITIAL_PREFETCH_INVOICES, 4)

  const scopeA = buildCxpCacheScope({ companyId: 'c1', userKey: 'u1@test.cl', permissionScope: 'FINANZAS' })
  const scopeB = buildCxpCacheScope({ companyId: 'c1', userKey: 'u2@test.cl', permissionScope: 'GERENCIA' })
  assert.notEqual(scopeA, scopeB)

  let remoteCalls = 0
  const simulatedLatencyMs = 30
  const fetcher = async () => {
    remoteCalls++
    await new Promise(r => setTimeout(r, simulatedLatencyMs))
    return {
      documents: [
        { id: 'doc-1', document_number: 'GD 147', file_name: 'gd147.pdf', mime_type: 'application/pdf', has_file: true },
      ],
    }
  }

  // 1. Concurrent calls deduplicated into 1 remote request
  const t0 = performance.now()
  const [r1, r2, r3] = await Promise.all([
    fetchWarehouseDocsCached(scopeA, ['rec-000069'], fetcher),
    fetchWarehouseDocsCached(scopeA, ['rec-000069'], fetcher),
    fetchWarehouseDocsCached(scopeA, ['rec-000069'], fetcher),
  ])
  const coldMs = performance.now() - t0
  assert.equal(remoteCalls, 1)
  assert.deepEqual(r1, r2)
  assert.deepEqual(r2, r3)

  // 2. Warm cache hit (< 1ms, 0 remote calls)
  const t1 = performance.now()
  const warm = await fetchWarehouseDocsCached(scopeA, ['rec-000069'], fetcher)
  const warmMs = performance.now() - t1
  assert.equal(remoteCalls, 1)
  assert.equal(warm.documents[0].document_number, 'GD 147')
  assert.ok(warmMs < coldMs, `Expected warm (${warmMs.toFixed(2)}ms) < cold (${coldMs.toFixed(2)}ms)`)

  // 3. Different user scope does NOT share cached entry
  assert.equal(getCachedWarehouseDocs(scopeB, ['rec-000069']), null)

  // 4. Catalog cache uses 5m TTL and deduplicates
  let catCalls = 0
  await Promise.all([
    fetchCxpCatalogCached(scopeA, 'suppliers', async () => { catCalls++; return ['s1'] }),
    fetchCxpCatalogCached(scopeA, 'suppliers', async () => { catCalls++; return ['s1'] }),
  ])
  assert.equal(catCalls, 1)
})

test('CXP-PERF-01: concurrencia máxima = 2, control de generaciones e invalidación selectiva', async () => {
  clearAllCxpCaches()
  const scope = buildCxpCacheScope({ companyId: 'c1', userKey: 'u1@test.cl' })

  let active = 0
  let maxActive = 0
  await runWithConcurrency(['a', 'b', 'c', 'd'], MAX_PREFETCH_CONCURRENCY, async () => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise(r => setTimeout(r, 15))
    active--
  })
  assert.equal(maxActive, 2)

  // Stale response protection via generation bump during in-flight request
  let resolveSlow
  const slowPromise = fetchWarehouseDocsCached(scope, ['rec-slow'], () => new Promise(res => { resolveSlow = res }))
  invalidateCxpReceiptDocsCache(['rec-slow'])
  resolveSlow({ documents: [{ id: 'stale', document_number: 'OLD', file_name: null, mime_type: null, has_file: false }] })
  await slowPromise
  assert.equal(getCachedWarehouseDocs(scope, ['rec-slow']), null)

  // Selective invalidation preserves unrelated receipts
  await prefetchWarehouseDocsCached(scope, ['rec-keep'], async () => ({
    documents: [{ id: 'k1', document_number: 'FA 1605', file_name: 'fa.pdf', mime_type: 'application/pdf', has_file: true }],
  }))
  await prefetchWarehouseDocsCached(scope, ['rec-drop'], async () => ({
    documents: [{ id: 'd1', document_number: 'GD 147', file_name: 'gd.pdf', mime_type: 'application/pdf', has_file: true }],
  }))
  invalidateCxpReceiptDocsCache(['rec-drop'])
  assert.notEqual(getCachedWarehouseDocs(scope, ['rec-keep']), null)
  assert.equal(getCachedWarehouseDocs(scope, ['rec-drop']), null)
})

test('CXP-PERF-01: persistencia de filtros, búsqueda, pestaña y scrollY en caché UI', () => {
  clearAllCxpCaches()
  const scope = buildCxpCacheScope({ companyId: 'c1', userKey: 'u1@test.cl' })
  setCachedCxpUiState(scope, {
    activeTab: 'PAID',
    searchQuery: '1605',
    supplierRut: '771528856',
    folioQuery: '1605',
    dateFrom: '2026-11-01',
    dateTo: '2026-11-30',
    receiptDateFrom: '',
    receiptDateTo: '',
    reconciliationFilter: 'EXACT_MATCH',
    page: 2,
    sortColumn: 'emissionDate',
    sortDirection: 'desc',
    scrollY: 420,
  })
  const restored = getCachedCxpUiState(scope)
  assert.ok(restored)
  assert.equal(restored.activeTab, 'PAID')
  assert.equal(restored.folioQuery, '1605')
  assert.equal(restored.page, 2)
  assert.equal(restored.scrollY, 420)
})
