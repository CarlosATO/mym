import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  buildLast12MonthWindows,
  getPreviousMonthEndDate,
  mergeStockoutIntervals,
} from '../src/modules/proveedores/lib/purchases-sales-series.ts'

test('buildLast12MonthWindows genera 12 meses e identifica meses parciales', () => {
  const mid = buildLast12MonthWindows('2026-12-15')
  assert.equal(mid.from, '2026-01-01')
  assert.equal(mid.to, '2026-12-15')
  assert.equal(mid.months.length, 12)
  assert.equal(mid.months[0].monthKey, '2026-01')
  assert.equal(mid.months[10].isPartial, false)
  assert.equal(mid.months[11].monthKey, '2026-12')
  assert.equal(mid.months[11].isPartial, true)
  assert.equal(mid.months[11].to, '2026-12-15')

  const full = buildLast12MonthWindows('2026-11-30')
  assert.equal(full.from, '2025-12-01')
  assert.equal(full.months[11].isPartial, false)
  assert.equal(full.months[11].to, '2026-11-30')

  assert.equal(getPreviousMonthEndDate('2026-12-15'), '2026-11-30')
  assert.equal(getPreviousMonthEndDate('2026-01-10'), '2025-12-31')
})

test('mergeStockoutIntervals fusiona intervalos superpuestos y cuenta SKU únicos afectados', () => {
  const merged = mergeStockoutIntervals(
    [
      { sku: 'SKU-1', startDate: '2026-11-10', endDate: '2026-11-14', isOpen: false },
      { sku: 'SKU-2', startDate: '2026-11-12', endDate: '2026-11-18', isOpen: false },
      { sku: 'SKU-1', startDate: '2026-11-15', endDate: '2026-11-16', isOpen: false },
      { sku: 'SKU-3', startDate: '2026-12-10', endDate: '2026-12-20', isOpen: true },
    ],
    '2026-01-01',
    '2026-12-15',
  )

  assert.equal(merged.length, 2)
  assert.deepEqual(merged[0], {
    startDate: '2026-11-10',
    endDate: '2026-11-18',
    durationDays: 9,
    affectedSkusCount: 2,
    isOpen: false,
  })
  assert.deepEqual(merged[1], {
    startDate: '2026-12-10',
    endDate: '2026-12-15',
    durationDays: 6,
    affectedSkusCount: 1,
    isOpen: true,
  })
})

test('recuenta SKU por trimestre cuando una banda consolidada cruza el límite', () => {
  const [band] = mergeStockoutIntervals([
    { sku: 'A', startDate: '2026-03-29', endDate: '2026-03-31', isOpen: false },
    { sku: 'B', startDate: '2026-03-31', endDate: '2026-04-02', isOpen: false },
    { sku: 'C', startDate: '2026-04-02', endDate: '2026-04-03', isOpen: false },
  ], '2026-01-01', '2026-12-15', true)
  assert.equal(band.affectedSkusCount, 3)
  assert.deepEqual(band.affectedSkusByQuarter, [2, 2, 0, 0])
})

test('contrato de RPC SQL, breadcrumb y política petgroup-performance en Compras y stock', async () => {
  const [sql, action, panel, workspace, nav] = await Promise.all([
    readFile(
      new URL(
        '../supabase/migrations/20261215110000_proveedores_purchases_sales_series_v1.sql',
        import.meta.url,
      ),
      'utf8',
    ),
    readFile(
      new URL(
        '../src/app/actions/proveedores/purchases-sales-series.ts',
        import.meta.url,
      ),
      'utf8',
    ),
    readFile(
      new URL(
        '../src/modules/proveedores/components/purchases-stock-panel.tsx',
        import.meta.url,
      ),
      'utf8',
    ),
    readFile(
      new URL(
        '../src/modules/proveedores/components/proveedores-workspace.tsx',
        import.meta.url,
      ),
      'utf8',
    ),
    readFile(
      new URL('../src/modules/proveedores/lib/navigation.ts', import.meta.url),
      'utf8',
    ),
  ])

  // RPC SQL security & rules
  assert.ok(sql.includes('SECURITY INVOKER'))
  assert.ok(sql.includes("SET search_path = ''"))
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION public.proveedores_purchases_sales_series_v1'))
  assert.ok(sql.includes('TO service_role'))
  assert.ok(sql.includes('company_purchase_coverage'))
  assert.ok(!sql.includes("zone IN ('NORTE', 'SUR')"))

  // Action schema & document_type_id contract
  assert.ok(action.includes("admin.schema('core').from('companies')"))
  assert.equal(action.includes("admin.from('companies')"), false)
  assert.ok(action.includes(".schema('public')"))
  assert.ok(action.includes("'proveedores_purchases_sales_series_v1'"))
  assert.ok(action.includes('document_type_id IN (1, 2, 5)') || action.includes('[1, 2, 5]'))

  // Performance & UI contracts
  assert.ok(panel.includes('createGrowthPrefetchController'))
  assert.ok(panel.includes('fetchWithReuse'))
  assert.ok(panel.includes('enqueuePrefetch'))
  assert.ok(panel.includes('bsale-sync-updated'))
  assert.equal(panel.includes('ILLUSTRATIVE_'), false)
  assert.ok(panel.includes('Quiebre observado'))
  assert.ok(panel.includes('bsale_stock_break_intervals_12m'))
  assert.ok(panel.includes('formatMillionsLabel'))
  assert.ok(workspace.includes('getPurchasesSalesSeries'))
  assert.ok(workspace.includes('purchasesPrefetcher'))

  // Breadcrumb active tab identification
  assert.ok(nav.includes("'Compras y stock'"))
  assert.ok(nav.includes("'Crecimiento comercial'"))
})
