import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'

test('cliente serializa filtros, rango y conteo de RPC de quiebres', async () => {
  let seen
  const db = createClient('http://localhost.invalid', 'test', { global: { fetch: async (url, options) => {
    seen = { url: new URL(url), options }
    return new Response(JSON.stringify([{ sku: 'ABC', description: 'Producto' }]), { status: 206, headers: { 'content-type': 'application/json', 'content-range': '50-50/63' } })
  } } })
  const res = await db.schema('public').rpc('proveedores_stockout_period_detail_v1', { p_company_id: 'c', p_supplier_id: 's', p_from: '2026-01-01', p_to: '2026-01-31', p_sku: null }, { count: 'exact' })
    .or('sku.ilike."%ABC%",description.ilike."%ABC%"').order('description', { ascending: true }).order('sku', { ascending: true }).range(50, 99)
  assert.equal(res.count, 63)
  assert.equal(res.data[0].sku, 'ABC')
  assert.match(seen.url.pathname, /rpc\/proveedores_stockout_period_detail_v1$/)
  assert.equal(seen.url.searchParams.get('offset'), '50')
  assert.equal(seen.url.searchParams.get('limit'), '50')
  assert.equal(seen.url.searchParams.get('or'), '(sku.ilike."%ABC%",description.ilike."%ABC%")')
  assert.equal(seen.url.searchParams.get('order'), 'description.asc,sku.asc')
  assert.match(seen.options.headers.get('prefer'), /count=exact/)
  assert.equal(JSON.parse(seen.options.body).p_sku, null)
})

test('cliente serializa los parámetros y la respuesta JSON de una página de Total', async () => {
  let body
  const db = createClient('http://localhost.invalid', 'test', { global: { fetch: async (_url, options) => {
    body = JSON.parse(options.body)
    return new Response(JSON.stringify({ period: 'secondSemester', matched: 63, clients: [{ buyerKey: '1', name: 'Ana', net: 1, units: 1, isRecent: false }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  } } })
  const { data, error } = await db.schema('public').rpc('proveedores_growth_total_comparison_v1', { p_period: 'secondSemester', p_page: 1, p_search: 'Ana', p_sort: 'name_asc' })
  assert.equal(error, null)
  assert.deepEqual(body, { p_period: 'secondSemester', p_page: 1, p_search: 'Ana', p_sort: 'name_asc' })
  assert.equal(data.matched, 63)
  assert.equal(data.clients[0].buyerKey, '1')
})
