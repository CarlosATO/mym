import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { mergeStockoutIntervals } from '../src/modules/proveedores/lib/purchases-sales-series.ts'
import { buildDateChunks } from './backfill-proveedores-stock-break-12m.mjs'

test('PROV-STOCK-08: serie individual y 12M concilian filtros Kardex, estados nulos, devoluciones inválidas y Casa Matriz', async () => {
  const seriesSql = await readFile(
    new URL('../supabase/migrations/20261215160000_proveedores_stock_inventory_series_v1.sql', import.meta.url),
    'utf8',
  )
  const refreshSql = await readFile(
    new URL('../supabase/migrations/20261215170000_proveedores_stock_break_12m_kardex_and_type_v1.sql', import.meta.url),
    'utf8',
  )

  for (const sql of [seriesSql, refreshSql]) {
    assert.ok(sql.includes('COALESCE(e.source_state, 0) = 0'))
    assert.ok(sql.includes('e.update_stock IS NOT FALSE'))
    assert.ok(sql.includes('e.quantity_delta <> 0'))
    assert.ok(sql.includes("COALESCE(NULLIF(btrim(e.raw_json #>> '{header,state}'), ''), '0') = '0'"))
    assert.ok(sql.includes("e.source_type NOT IN ('RETURN', 'RECEPTION') OR e.quantity_delta > 0"))
    assert.ok(sql.includes("e.source_type <> 'RETURN' OR COALESCE(NULLIF(btrim(e.raw_json #>> '{header,credit_note,state}'), ''), '0') = '0'"))
    assert.ok(sql.includes('SECURITY INVOKER'))
    assert.ok(sql.includes("SET search_path = ''"))
    assert.ok(sql.includes('TO service_role;'))
  }

  // Alcance exclusivo Casa Matriz
  assert.ok(seriesSql.includes('AND p_office_id = 1'))
  assert.ok(refreshSql.includes('SELECT 1 AS office_id'))
  assert.ok(refreshSql.includes('AND e.office_id = 1'))
  assert.ok(refreshSql.includes('AND s.office_id = 1'))

  // Protección de ambos extremos, concurrencia, agrupación por day_break_type e intradiario no abierto
  assert.ok(refreshSql.includes('pg_advisory_xact_lock'))
  assert.ok(refreshSql.includes('v_recompute_to'))
  assert.ok(refreshSql.includes('PARTITION BY variant_id, day_status, day_break_type'))
  assert.ok(refreshSql.includes('FILTER (WHERE day_date = v_recompute_to)'))
  assert.ok(refreshSql.includes('kardex_bounds'))
  assert.ok(refreshSql.includes('snapshot_bounds'))
  assert.ok(refreshSql.includes('current_bounds'))
  assert.ok(refreshSql.includes('full_observed_days'))
  assert.equal(/(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE)[\s\S]{0,80}bsale_stock_break_intervals_60d/i.test(refreshSql), false)

  // Propagación de break_type en RPC de detalle y ranking
  assert.ok(refreshSql.includes('proveedores_stockout_period_detail_v1'))
  assert.ok(refreshSql.includes('break_types text[]'))
  assert.ok(refreshSql.includes('proveedores_product_ranking_v1'))
  assert.ok(refreshSql.includes('stockout_break_types text[]'))
})

test('PROV-STOCK-08: InventoryHistoryChart marca intradía sin snapshot como momentáneo y diferencia disponibilidad', async () => {
  const chart = await readFile(
    new URL('../src/modules/proveedores/components/inventory-history-chart.tsx', import.meta.url),
    'utf8',
  )
  assert.ok(chart.includes('!row.snapshot_present && row.intraday_zero_observed'))
  assert.ok(chart.includes('Quiebre físico intradiario (momentáneo, no jornada completa)'))
  assert.ok(chart.includes('Disponibilidad comercial garantizada'))
  assert.ok(chart.includes('Sin evidencia suficiente (no garantiza disponibilidad)'))
})

test('PROV-STOCK-08: mergeStockoutIntervals conserva PHYSICAL y COMMERCIAL sin convertirlos en BOTH', () => {
  const bands = mergeStockoutIntervals(
    [
      { sku: 'ANC001', startDate: '2026-02-18', endDate: '2026-02-18', isOpen: false, breakType: 'PHYSICAL' },
      { sku: 'ANC001', startDate: '2026-02-19', endDate: '2026-02-19', isOpen: false, breakType: 'COMMERCIAL' },
    ],
    '2026-01-01',
    '2026-12-15',
    true,
  )
  assert.equal(bands.length, 1)
  assert.deepEqual(bands[0].breakTypes, ['PHYSICAL', 'COMMERCIAL'])
  assert.equal(bands[0].breakTypes?.includes('BOTH'), false)
})

test('PROV-STOCK-08: backfill incremental es idempotente y genera chunks acotados sin solapamiento', () => {
  const first = buildDateChunks('2026-01-05', '2026-03-10', 30)
  const second = buildDateChunks('2026-01-05', '2026-03-10', 30)
  assert.deepEqual(first, second)
  assert.deepEqual(first, [
    { from: '2026-01-05', to: '2026-02-03' },
    { from: '2026-02-04', to: '2026-03-05' },
    { from: '2026-03-06', to: '2026-03-10' },
  ])
})

test('PROV-STOCK-14: Períodos de quiebre permanente, altura fija, encabezado fijo y scroll interno', async () => {
  const action = await readFile(
    new URL('../src/app/actions/proveedores/inventory-history.ts', import.meta.url),
    'utf8',
  )
  const panel = await readFile(
    new URL('../src/modules/proveedores/components/purchases-stock-panel.tsx', import.meta.url),
    'utf8',
  )
  const table = await readFile(
    new URL('../src/modules/proveedores/components/stockout-period-table.tsx', import.meta.url),
    'utf8',
  )

  assert.ok(action.includes("admin.schema('public').rpc('proveedores_stock_inventory_series_v1'"))
  assert.ok(action.includes('Promise.all(['))
  assert.equal(panel.includes('isStockoutPanelOpen'), false)
  assert.ok(panel.includes('xl:h-[310px]'))
  assert.ok(panel.includes('min-h-0 flex-1 overflow-auto rounded-lg border border-theme-border/60'))
  assert.ok(table.includes('sticky top-0 z-10 bg-theme-surface'))
  assert.ok(panel.includes('prefetcher.getCached<PurchasesSalesSeriesResult>(requestKey)'))
  assert.ok(panel.includes('prefetcher.getCached<InventoryHistoryResult>(inventoryKey)'))
  assert.ok(panel.includes('xl:grid-cols-[minmax(0,60fr)_minmax(0,40fr)]'))
  assert.ok(panel.includes('Actualizando…'))
})
