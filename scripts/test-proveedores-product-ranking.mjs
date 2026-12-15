import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { filterAndSortProductRanking } from '../src/modules/proveedores/lib/product-ranking.ts'
import {
  createGrowthPrefetchController,
  selectAdaptiveTopProducts,
} from '../src/modules/proveedores/lib/growth-prefetch.ts'

const SAMPLE = [
  {
    sku: 'ANC001',
    description: 'Alimento Perro Adulto 15kg',
    variantId: 6462,
    unitsSold: 120,
    unitsUncertain: false,
    salesNet: 3_500_000,
    cogsNet: 2_800_000,
    profitNet: 700_000,
    marginPct: 20,
    stockAvailable: 14,
    stockoutDays: 8,
  },
  {
    sku: 'ANC003',
    description: 'Snack Gato Salmón',
    variantId: 6464,
    unitsSold: 40,
    unitsUncertain: true,
    salesNet: 900_000,
    cogsNet: null,
    profitNet: null,
    marginPct: null,
    stockAvailable: 0,
    stockoutDays: 5,
  },
  {
    sku: 'ANC009',
    description: 'Producto Sin Cobertura',
    variantId: 9999,
    unitsSold: null,
    unitsUncertain: false,
    salesNet: null,
    cogsNet: null,
    profitNet: null,
    marginPct: null,
    stockAvailable: null,
    stockoutDays: null,
  },
]

test('filterAndSortProductRanking ordena por ventas netas desc y filtra por SKU o descripción', () => {
  const bySales = filterAndSortProductRanking(SAMPLE, '', 'salesNet', 'desc')
  assert.deepEqual(
    bySales.map((i) => i.sku),
    ['ANC001', 'ANC003', 'ANC009'],
  )

  const byBreaksAsc = filterAndSortProductRanking(SAMPLE, '', 'stockoutDays', 'asc')
  assert.deepEqual(
    byBreaksAsc.map((i) => i.sku),
    ['ANC003', 'ANC001', 'ANC009'],
  )

  const filtered = filterAndSortProductRanking(SAMPLE, 'salmón', 'salesNet', 'desc')
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].sku, 'ANC003')
})

test('selectAdaptiveTopProducts cubre 70% con máximo 3 SKU y excluye ventas nulas o cero', () => {
  const concentrated = [
    { sku: 'A', salesNet: 600 },
    { sku: 'B', salesNet: 200 },
    { sku: 'C', salesNet: 100 },
    { sku: 'D', salesNet: 100 },
    { sku: 'E', salesNet: null },
  ]
  // A + B = 800 / 1000 = 80% >= 70% -> se detiene en 2
  assert.deepEqual(
    selectAdaptiveTopProducts(concentrated, 3).map((x) => x.sku),
    ['A', 'B'],
  )

  const distributed = [
    { sku: 'A', salesNet: 300 },
    { sku: 'B', salesNet: 250 },
    { sku: 'C', salesNet: 200 },
    { sku: 'D', salesNet: 250 },
  ]
  // Top 3 = A(300), B(250), D(250) (empate desempatado alfabéticamente)
  assert.deepEqual(
    selectAdaptiveTopProducts(distributed, 3).map((x) => x.sku),
    ['A', 'B', 'D'],
  )
})

test('orquestación de precarga maestra comparte in-flight al cambiar de pestaña y reutiliza caché', async () => {
  const ctrl = createGrowthPrefetchController()
  let networkCalls = 0
  let bytesTransferred = 0

  const seriesPayload = { months: new Array(12).fill({ salesNet: 1000 }), bytes: 2400 }
  const slowSeriesFetcher = () =>
    new Promise((resolve) => {
      networkCalls += 1
      bytesTransferred += 2400
      setTimeout(() => resolve(seriesPayload), 25)
    })

  const key = 'caylo|purchases-sales|sup1|2026-12-15|ALL'
  // 1. Precarga en segundo plano desde el selector maestro
  ctrl.enqueuePrefetch(key, 1, slowSeriesFetcher)
  // 2. Usuario cambia a Compras y stock mientras está en curso -> se une a la promesa in-flight sin duplicar
  const tabSwitchRes = await ctrl.fetchWithReuse(key, slowSeriesFetcher, 'direct')
  assert.equal(tabSwitchRes.source, 'inFlight')
  assert.equal(networkCalls, 1)

  // 3. Usuario regresa a consolidado -> hit de caché (0 consultas, 0 bytes)
  const returnRes = await ctrl.fetchWithReuse(key, slowSeriesFetcher, 'direct')
  assert.equal(returnRes.source, 'cache')
  assert.equal(networkCalls, 1)

  const metrics = ctrl.getMetrics()
  console.log('[master-prefetch-metrics]', {
    networkCalls,
    bytesTransferred,
    bytesSavedByReuse: bytesTransferred * (metrics.cacheHits + metrics.inFlightHits),
    cacheHits: metrics.cacheHits,
    inFlightHits: metrics.inFlightHits,
    effectiveReuseRate: metrics.effectiveReuseRate,
  })
  assert.ok(metrics.cacheHits >= 1 && metrics.inFlightHits >= 1)
})

test('contrato de RPC SQL, ranking consolidado, no prorrateo de compras y petgroup-performance', async () => {
  const [sql, action, seriesAction, panel, card] = await Promise.all([
    readFile(
      new URL('../supabase/migrations/20261215130000_proveedores_product_ranking_v1.sql', import.meta.url),
      'utf8',
    ),
    readFile(new URL('../src/app/actions/proveedores/product-ranking.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/app/actions/proveedores/purchases-sales-series.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/proveedores/components/purchases-stock-panel.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/proveedores/components/product-ranking-card.tsx', import.meta.url), 'utf8'),
  ])

  // RPC SQL security & rules
  assert.ok(sql.includes('SECURITY INVOKER'))
  assert.ok(sql.includes("SET search_path = ''"))
  assert.ok(sql.includes('TO service_role'))
  assert.ok(sql.includes('bsale_stock_break_intervals_12m'))
  assert.ok(sql.includes('bsale_stock_break_coverage_12m'))

  // Ranking action & no purchase proration per SKU
  assert.ok(action.includes('proveedores_product_ranking_v1'))
  assert.ok(seriesAction.includes('Compras no disponibles por SKU'))
  assert.ok(seriesAction.includes('selectedSku || !isCaylo'))

  // UI 60/40, ranking card & hover prefetch
  assert.ok(panel.includes('xl:grid-cols-[minmax(0,60fr)_minmax(0,40fr)]'))
  assert.ok(panel.includes('Ver consolidado'))
  assert.ok(panel.includes('No disp. por SKU'))
  assert.ok(panel.includes('clearSkuHoverTimer'))
  assert.ok(panel.includes('selectAdaptiveTopProducts'))
  assert.ok(card.includes('Desempeño por producto'))
  assert.ok(card.includes('sticky top-0'))
})
