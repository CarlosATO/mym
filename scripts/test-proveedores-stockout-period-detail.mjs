import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createGrowthPrefetchController } from '../src/modules/proveedores/lib/growth-prefetch.ts'

test('detalle sintético se deduplica en vuelo, reutiliza caché y aísla período y empresa', async () => {
  const cache = createGrowthPrefetchController()
  const fixture = [{ sku: 'A', observed_days: 5, stock_available: 0 }, { sku: 'B', observed_days: 1, stock_available: null }]
  let calls = 0
  const fetcher = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 5)); return fixture }
  const key = JSON.stringify(['empresa-1|usuario-1|permisos|sync-1', 'stockout-period', 0, 'proveedor', '2026-01-06', null, '2026-01-02', '2026-01-06'])
  const [first, second] = await Promise.all([cache.fetchWithReuse(key, fetcher), cache.fetchWithReuse(key, fetcher)])
  assert.equal(calls, 1)
  assert.equal(second.source, 'inFlight')
  assert.deepEqual(first.value, fixture)
  assert.equal((await cache.fetchWithReuse(key, fetcher)).source, 'cache')
  await cache.fetchWithReuse(key.replace('empresa-1', 'empresa-2'), fetcher)
  await cache.fetchWithReuse(key.replace('2026-01-02', '2026-01-03'), fetcher)
  assert.equal(calls, 3)
  cache.invalidateAll()
  await cache.fetchWithReuse(key, fetcher)
  assert.equal(calls, 4)
})

test('RPC acota intervalos, unifica rangos observados y restringe ejecución', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261215140000_proveedores_stockout_period_detail_v1.sql', import.meta.url), 'utf8')
  assert.match(sql, /range_agg\(daterange\(i\.starts, i\.ends, '\[\]'\)\) FILTER \(WHERE i\.evidence_level = 'OBSERVED'\)/)
  assert.match(sql, /p_to - p_from <= 365/)
  assert.match(sql, /SECURITY INVOKER SET search_path = ''/)
  assert.match(sql, /FROM PUBLIC, anon, authenticated/)
  assert.match(sql, /TO service_role/)
})

test('el detalle solicita páginas de 50 y separa búsqueda y orden en caché', async () => {
  const action = await readFile(new URL('../src/app/actions/proveedores/stockout-period-detail.ts', import.meta.url), 'utf8')
  const panel = await readFile(new URL('../src/modules/proveedores/components/stockout-period-table.tsx', import.meta.url), 'utf8')
  assert.match(action, /count: 'exact'/)
  assert.match(action, /\.range\(page \* 50, page \* 50 \+ 49\)/)
  assert.match(action, /query\.or\(/)
  assert.match(panel, /band\.endDate, page, search, sort, direction/)
  assert.match(panel, /\(page \+ 1\) \* 50 >= detail\.data\.total/)
})
