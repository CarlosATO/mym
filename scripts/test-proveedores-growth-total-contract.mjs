import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createGrowthPrefetchController } from '../src/modules/proveedores/lib/growth-prefetch.ts'

test('total consolida en SQL por comprador canónico y mantiene el alcance comercial', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261215150000_proveedores_growth_total_comparison_v1.sql', import.meta.url), 'utf8')
  assert.match(sql, /cls\.zone IN \('NORTE', 'SUR'\)/)
  assert.match(sql, /proveedores_canonical_rut/)
  assert.match(sql, /GROUP BY pm\.key, pm\.days, pm\.only_recent, m\.buyer_key/)
  assert.match(sql, /HAVING bool_or\(m\.purchase\)/)
  assert.match(sql, /SECURITY INVOKER SET search_path = ''/)
  assert.match(sql, /FROM PUBLIC, anon, authenticated/)
  assert.match(sql, /TO service_role/)
  assert.doesNotMatch(sql, /proveedores_growth_comparison_v1\s*\(/)
})

test('solicitudes simultáneas del total comparten una consulta y reutilizan caché', async () => {
  const controller = createGrowthPrefetchController()
  let calls = 0
  const fetcher = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 5)); return { periods: [{ buyers: 1, clients: [{ buyerKey: '123' }] }] } }
  const key = 'empresa|usuario|permisos|sync|total-comparison|proveedor|desde|hasta'
  const [a, b] = await Promise.all([controller.fetchWithReuse(key, fetcher), controller.fetchWithReuse(key, fetcher)])
  assert.equal(calls, 1)
  assert.deepEqual(a.value, b.value)
  assert.equal(b.source, 'inFlight')
  assert.equal((await controller.fetchWithReuse(key, fetcher)).source, 'cache')
})

test('consulta histórica se limita a compradores recientes y los totales incluyen todos los movimientos', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261215150000_proveedores_growth_total_comparison_v1.sql', import.meta.url), 'utf8')
  assert.match(sql, /period_docs AS \([\s\S]*?doc\.emission_date BETWEEN p_first_from AND p_second_to/)
  assert.match(sql, /relevant_buyers AS \([\s\S]*?purchase AND buyer_key IS NOT NULL AND day >= p_recent_from/)
  assert.match(sql, /doc\.emission_date < p_recent_from[\s\S]*?JOIN integraciones\.bsale_document_details md ON md\.company_id = p_company_id/)
  assert.doesNotMatch(sql, /matched_details AS/)
  assert.match(sql, /jsonb_object_agg\(buyer_key, NOT has_prior\)/)
  assert.match(sql, /period_totals AS (?:MATERIALIZED )?\([\s\S]*?sum\(m\.net\)[\s\S]*?sum\(m\.units\)/)
  assert.match(sql, /WHEN pm\.only_recent THEN COALESCE\(sum\(fc\.net\), 0\)::float8 ELSE COALESCE\(max\(pt\.net\), 0\)/)
  assert.match(sql, /sin comprador identificable/)
})

test('total se solicita únicamente desde su acción y aprovecha caché de sesión', async () => {
  const source = await readFile(new URL('../src/modules/proveedores/components/growth-panel.tsx', import.meta.url), 'utf8')
  assert.equal((source.match(/totalComparison: true/g) ?? []).length, 1)
  assert.match(source, /onClick=\{openTotalComparison\}/)
  assert.match(source, /fetchWithReuse\(totalCacheKey/)
  assert.match(source, /\$\{cacheScope\}\|total-comparison\|\$\{supplierId\}\|\$\{period\.from\}\|\$\{period\.to\}/)
})
