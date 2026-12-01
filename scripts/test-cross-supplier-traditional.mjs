import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'

async function load(path, prefix = '') {
  const source = (await readFile(new URL(path, import.meta.url), 'utf8')).replace(/^import .*$/gm, '')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(prefix + js).toString('base64')}`)
}
const totals = await load('../src/lib/adquisiciones/purchase-order-totals.ts')
const products = [
  { id: 'cross', sku: '78353602353325', description: 'ADD CALM GEL 15ML', supplier: 'ANASAC' },
  { id: 'usual', sku: 'USUAL', description: 'Producto habitual', supplier: 'HAGEN' },
]
let rpcResult, calls, inserts, header
function dbClient() {
  return {
    rpc: async (name, args) => { calls.push({ name, args }); return rpcResult ?? { data: { success: true, po_id: 'po', item_count: args.p_data.items.length }, error: null } },
    from: table => {
      const q = {
        select() { return q }, eq() { return q }, in() { return q }, neq() { return q },
        limit: async () => ({ data: [], error: null }),
        single: async () => ({ data: { id: 'po', status: 'EMITIDA', source_type: 'REPLENISHMENT' }, error: null }),
        update(value) { header = value; return q }, delete() { return q }, insert(value) { inserts = value; return Promise.resolve({ error: null }) },
        then(resolve, reject) { return Promise.resolve({ data: table === 'products' ? products : [], error: null }).then(resolve, reject) },
      }
      return q
    },
  }
}
globalThis.__traditionalDeps = {
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) } }),
  getActiveCompanyId: async () => 'company', createSupabaseClient: dbClient, calculatePurchaseOrderTotals: totals.calculatePurchaseOrderTotals,
}
const actions = await load('../src/app/actions/adquisiciones/purchase-orders.ts', 'const {createClient,getActiveCompanyId,createSupabaseClient,calculatePurchaseOrderTotals}=globalThis.__traditionalDeps;\n')
const lines = [
  { item_type: 'PRODUCT', product_id: 'cross', product_description: 'ADD CALM GEL 15ML', quantity: 2, unit_price: 100, discount_percent: 10, tax_rate: 19 },
  { item_type: 'PRODUCT', product_id: 'usual', product_description: 'Producto habitual', quantity: 3, unit_price: 50, discount_unit_amount: 5, tax_rate: 19 },
]
const order = { supplier_id: 'HAGEN', source_type: 'REPLENISHMENT', issue_date: '2026-11-27', items: lines }

test('traditional create, update and supplier review accept cross and usual products with unchanged economics', async () => {
  calls = []; rpcResult = null; inserts = null
  assert.equal((await actions.createPurchaseOrder(order)).success, true)
  const creation = calls[0].args.p_data
  assert.equal(creation.supplier_id, 'HAGEN')
  assert.deepEqual(creation.items.map(item => item.product_id), ['cross', 'usual'])
  assert.equal(creation.items[0].discount_percent, 10); assert.equal(creation.items[1].discount_unit_amount, 5)
  assert.equal((await actions.updateDraftPurchaseOrder('po', order)).success, true)
  assert.deepEqual(inserts.map(item => item.product_id), ['cross', 'usual'])
  assert.equal(header.net_total, 315); assert.equal(header.tax_total, 59.85); assert.equal(header.grand_total, 374.85)
  assert.equal(inserts[0].quantity, 2); assert.equal(inserts[1].discount_amount, 15)
  assert.equal((await actions.updateSentPurchaseOrderReview('po', { items: lines })).success, true)
  assert.deepEqual(calls[1].args.p_data.items.map(item => item.product_id), ['cross', 'usual'])
})

test('traditional failures distinguish an identified product from a list of candidates', async () => {
  calls = []
  rpcResult = { data: null, error: { message: 'Error de línea', details: 'product_id=cross' } }
  const identified = await actions.createPurchaseOrder(order)
  assert.match(identified.error, /Producto indicado por el error: 78353602353325 — ADD CALM GEL 15ML/)
  assert.doesNotMatch(identified.error, /USUAL/)
  rpcResult = { data: { success: false, error: 'Error de validación' }, error: null }
  const ambiguous = await actions.updateSentPurchaseOrderReview('po', { items: lines })
  assert.match(ambiguous.error, /no se pudo determinar la línea causante/)
  assert.match(ambiguous.error, /78353602353325 — ADD CALM GEL 15ML/)
  assert.match(ambiguous.error, /USUAL — Producto habitual/)
})
