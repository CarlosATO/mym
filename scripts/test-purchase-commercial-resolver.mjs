import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'

async function load(path, prefix = '') {
  const source = (await readFile(new URL(path, import.meta.url), 'utf8')).replace(/^import .*$/gm, '')
  return import(`data:text/javascript;base64,${Buffer.from(prefix + ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText).toString('base64')}`)
}
const { fetchAllPages } = await load('../src/modules/adquisiciones/unidades-compra/catalog-data.ts')
globalThis.__commercialDeps = { fetchAllPages }
const { loadBsaleBrandSuppliers } = await load('../src/modules/adquisiciones/lib/bsale-brand-suppliers.ts', 'const { fetchAllPages } = globalThis.__commercialDeps;\n')
globalThis.__commercialDeps.loadBsaleBrandSuppliers = loadBsaleBrandSuppliers
const { resolvePurchaseCommercial, resolvePurchaseCommercialBatch, resolvePurchaseCommercialEvidence } = await load('../src/modules/adquisiciones/lib/purchase-commercial-resolver.ts', 'const { fetchAllPages, loadBsaleBrandSuppliers } = globalThis.__commercialDeps;\n')

const real = { id: 'real', business_name: 'Proveedor', supplier_kind: 'REAL', parent_supplier_id: null, is_active: true, status: 'ACTIVE' }
const pseudo = { id: 'pseudo', business_name: 'Operativo', supplier_kind: 'BSALE_OPERATIVE', parent_supplier_id: null, is_active: false, status: 'INACTIVE' }
const base = { product: { id: 'p', source: 'BSALE', bsale_brand_id: 48 }, realSupplier: real, brandSupplierId: 'real', brandLinkCount: 1, suppliers: [pseudo], mappings: [{ id: 'm', supplier_id: 'pseudo', purchase_unit: 'DISPLAY', purchase_unit_factor: 6 }] }

test('configured purchase factor is independent of sales factor and inactive operative supplier', () => {
  assert.deepEqual(resolvePurchaseCommercialEvidence({ ...base, product: { ...base.product, sales_unit_factor: 99 } }), { success: true, real_supplier: { id: 'real', business_name: 'Proveedor' }, bsale_supplier: null, mapping_id: 'm', purchase_unit: 'DISPLAY', purchase_unit_factor: 6, configuration_status: 'CONFIGURED' })
})
test('pending preserves mapping identity and defaults to one; missing mapping also pending', () => {
  const pending = resolvePurchaseCommercialEvidence({ ...base, mappings: [{ ...base.mappings[0], purchase_unit: null, purchase_unit_factor: 1 }] })
  assert.equal(pending.configuration_status, 'PENDING'); assert.equal(pending.purchase_unit_factor, 1); assert.equal(pending.mapping_id, 'm')
  assert.equal(resolvePurchaseCommercialEvidence({ ...base, mappings: [] }).mapping_id, null)
})
test('ambiguous or invalid selected supplier mappings fail explicitly', () => {
  for (const [overrides, code] of [
    [{ mappings: [...base.mappings, { ...base.mappings[0], id: 'm2' }] }, 'AMBIGUOUS_MAPPING'],
    [{ mappings: [{ ...base.mappings[0], purchase_unit: null, purchase_unit_factor: 6 }] }, 'INVALID_MAPPING'],
    [{ suppliers: [] }, 'INVALID_MAPPING'],
    [{ realSupplier: { ...real, is_active: false } }, 'INVALID_SUPPLIER'],
  ]) assert.equal(resolvePurchaseCommercialEvidence({ ...base, ...overrides }).code, code)
})
test('cross supplier never inherits brand mapping, but uses selected supplier mapping', () => {
  const other = { ...real, id: 'other', business_name: 'ANASAC' }
  const input = { ...base, brandSupplierId: 'other', brandSupplierName: 'ANASAC', suppliers: [pseudo, other] }
  const result = resolvePurchaseCommercialEvidence(input)
  assert.equal(result.purchase_unit_factor, 1); assert.equal(result.mapping_id, null)
  assert.deepEqual(result.bsale_supplier, { id: 'other', business_name: 'ANASAC' })
  const selected = { id: 'selected', supplier_id: 'real', purchase_unit: 'CAJA', purchase_unit_factor: 12 }
  const configured = resolvePurchaseCommercialEvidence({ ...input, suppliers: [...input.suppliers, real], mappings: [...input.mappings, selected] })
  assert.equal(configured.mapping_id, 'selected'); assert.equal(configured.purchase_unit_factor, 12)
  assert.equal(resolvePurchaseCommercialEvidence({ ...base, brandLinkCount: 0, brandSupplierId: null }).purchase_unit_factor, 1)
})
test('non-Bsale mappings are scoped to the selected real supplier', () => {
  const local = { ...base, product: { ...base.product, source: 'LOCAL' }, suppliers: [{ ...pseudo, parent_supplier_id: 'real' }, { ...real, id: 'other' }], mappings: [...base.mappings, { ...base.mappings[0], id: 'other-m', supplier_id: 'other' }] }
  assert.equal(resolvePurchaseCommercialEvidence(local).mapping_id, 'm')
})

test('database adapter applies company and active mapping filters and reuses brand lookup', async () => {
  const tables = {
    products: [{ ...base.product, company_id: 'c', is_active: true }],
    suppliers: [{ ...real, company_id: 'c' }, { ...pseudo, company_id: 'c' }],
    product_supplier_mappings: [{ ...base.mappings[0], company_id: 'c', product_id: 'p', is_active: true }, { ...base.mappings[0], id: 'foreign', company_id: 'other', product_id: 'p', is_active: true }, { ...base.mappings[0], id: 'inactive', company_id: 'c', product_id: 'p', is_active: false }],
    bsale_brand_supplier_links: [{ company_id: 'c', bsale_brand_id: 48, supplier_id: 'real' }],
  }
  function from(table) {
    const filters = []; let lo = 0, hi = 999, single = false
    const q = { select() { return q }, eq(k,v) { filters.push(r => r[k] === v); return q }, in(k,v) { filters.push(r => v.includes(r[k])); return q }, order() { return q }, range(a,b) { lo=a; hi=b; return q }, maybeSingle() { single=true; return q }, then(ok,bad) { const rows = tables[table].filter(r => filters.every(f => f(r))); return Promise.resolve({ data: single ? rows[0] ?? null : rows.slice(lo, hi+1), count: rows.length, error: null }).then(ok,bad) } }
    return q
  }
  const db = { from, schema: () => ({ from }) }
  const result = await resolvePurchaseCommercial(db, 'c', 'p', 'real')
  assert.equal(result.mapping_id, 'm', JSON.stringify(result)); assert.equal(result.purchase_unit_factor, 6)
  assert.equal((await resolvePurchaseCommercial(db, 'other', 'p', 'real')).code, 'PRODUCT_NOT_FOUND')
})

test('batch resolver handles configured, pending, cross-supplier and missing products without N+1 queries', async () => {
  const otherReal = { ...real, id: 'other-real', business_name: 'ANASAC' }
  const tables = {
    products: [
      { id: 'p1', source: 'BSALE', bsale_brand_id: 48, company_id: 'c', is_active: true },
      { id: 'p2', source: 'BSALE', bsale_brand_id: 48, company_id: 'c', is_active: true },
      { id: 'p3', source: 'BSALE', bsale_brand_id: 99, company_id: 'c', is_active: true },
      { id: 'p-inactive', source: 'BSALE', bsale_brand_id: 48, company_id: 'c', is_active: false },
    ],
    suppliers: [
      { ...real, company_id: 'c' },
      { ...pseudo, company_id: 'c' },
      { ...otherReal, company_id: 'c' },
    ],
    product_supplier_mappings: [
      { id: 'm1', product_id: 'p1', supplier_id: 'pseudo', purchase_unit: 'DISPLAY', purchase_unit_factor: 6, company_id: 'c', is_active: true },
      { id: 'm3', product_id: 'p3', supplier_id: 'real', purchase_unit: 'CAJA', purchase_unit_factor: 12, company_id: 'c', is_active: true },
    ],
    bsale_brand_supplier_links: [
      { company_id: 'c', bsale_brand_id: 48, supplier_id: 'real' },
      { company_id: 'c', bsale_brand_id: 99, supplier_id: 'other-real' },
    ],
  }
  const queryCounts = {}
  function from(table) {
    queryCounts[table] = (queryCounts[table] ?? 0) + 1
    const filters = []; let lo = 0, hi = 999, single = false
    const q = {
      select() { return q },
      eq(k, v) { filters.push(r => r[k] === v); return q },
      in(k, v) { filters.push(r => v.includes(r[k])); return q },
      order() { return q },
      range(a, b) { lo = a; hi = b; return q },
      maybeSingle() { single = true; return q },
      then(ok, bad) {
        const rows = tables[table].filter(r => filters.every(f => f(r)))
        return Promise.resolve({ data: single ? rows[0] ?? null : rows.slice(lo, hi + 1), count: rows.length, error: null }).then(ok, bad)
      },
    }
    return q
  }
  const db = { from, schema: () => ({ from }) }

  assert.deepEqual(await resolvePurchaseCommercialBatch(db, 'c', [], 'real'), {})

  const results = await resolvePurchaseCommercialBatch(db, 'c', ['p1', 'p1', 'p2', 'p3', 'p-inactive'], 'real')
  assert.deepEqual(results.p1, {
    success: true,
    real_supplier: { id: 'real', business_name: 'Proveedor' },
    bsale_supplier: { id: 'real', business_name: 'Proveedor' },
    mapping_id: 'm1',
    purchase_unit: 'DISPLAY',
    purchase_unit_factor: 6,
    configuration_status: 'CONFIGURED',
  })
  assert.deepEqual(results.p2, {
    success: true,
    real_supplier: { id: 'real', business_name: 'Proveedor' },
    bsale_supplier: { id: 'real', business_name: 'Proveedor' },
    mapping_id: null,
    purchase_unit: null,
    purchase_unit_factor: 1,
    configuration_status: 'PENDING',
  })
  assert.deepEqual(results.p3, {
    success: true,
    real_supplier: { id: 'real', business_name: 'Proveedor' },
    bsale_supplier: { id: 'other-real', business_name: 'ANASAC' },
    mapping_id: 'm3',
    purchase_unit: 'CAJA',
    purchase_unit_factor: 12,
    configuration_status: 'CONFIGURED',
  })
  assert.equal(results['p-inactive'].code, 'PRODUCT_NOT_FOUND')

  assert.equal(queryCounts.products, 1)
  assert.equal(queryCounts.product_supplier_mappings, 1)
  assert.equal(queryCounts.bsale_brand_supplier_links, 2)
  assert.equal(queryCounts.suppliers, 3)
})

test('batch server action preserves authorization, individual resolver and batch contract', async () => {
  const action = await readFile(new URL('../src/app/actions/adquisiciones/purchase-units.ts', import.meta.url), 'utf8')
  assert.match(action, /export async function getPurchaseCommercialForManualOrder\(/)
  assert.match(action, /export async function getPurchaseCommercialBatchForOrder\(/)
  assert.match(action, /authorize\('adquisiciones\.products\.view'\)/)
  assert.match(action, /resolvePurchaseCommercialBatch\(db\(\), authorization\.companyId, productIds, supplierId\)/)
})

test('53-product representative Excel batch resolves configured, pending and cross-supplier without N+1 queries', async () => {
  const productIds = Array.from({ length: 53 }, (_, i) => `prod-${i + 1}`)
  const products = productIds.map((id, i) => ({
    id,
    source: 'BSALE',
    bsale_brand_id: i % 5 === 0 ? 99 : 48,
    company_id: 'c',
    is_active: true,
  }))
  const otherReal = { ...real, id: 'other-real', business_name: 'ANASAC' }
  const mappings = productIds.flatMap((id, i) => {
    if (i % 3 === 0) return [] // pending without mapping
    if (i % 5 === 0) return [{ id: `m-${id}`, product_id: id, supplier_id: 'real', purchase_unit: 'CAJA', purchase_unit_factor: 12, company_id: 'c', is_active: true }]
    return [{ id: `m-${id}`, product_id: id, supplier_id: 'pseudo', purchase_unit: 'DISPLAY', purchase_unit_factor: 6, company_id: 'c', is_active: true }]
  })
  const tables = {
    products,
    suppliers: [{ ...real, company_id: 'c' }, { ...pseudo, company_id: 'c' }, { ...otherReal, company_id: 'c' }],
    product_supplier_mappings: mappings,
    bsale_brand_supplier_links: [
      { company_id: 'c', bsale_brand_id: 48, supplier_id: 'real' },
      { company_id: 'c', bsale_brand_id: 99, supplier_id: 'other-real' },
    ],
  }
  const queryCounts = {}
  function from(table) {
    queryCounts[table] = (queryCounts[table] ?? 0) + 1
    const filters = []; let lo = 0, hi = 999, single = false
    const q = {
      select() { return q },
      eq(k, v) { filters.push(r => r[k] === v); return q },
      in(k, v) { filters.push(r => v.includes(r[k])); return q },
      order() { return q },
      range(a, b) { lo = a; hi = b; return q },
      maybeSingle() { single = true; return q },
      then(ok, bad) {
        const rows = tables[table].filter(r => filters.every(f => f(r)))
        return Promise.resolve({ data: single ? rows[0] ?? null : rows.slice(lo, hi + 1), count: rows.length, error: null }).then(ok, bad)
      },
    }
    return q
  }
  const db = { from, schema: () => ({ from }) }
  const results = await resolvePurchaseCommercialBatch(db, 'c', productIds, 'real')
  assert.equal(Object.keys(results).length, 53)
  assert.equal(results['prod-1'].configuration_status, 'PENDING')
  assert.equal(results['prod-1'].purchase_unit_factor, 1)
  assert.equal(results['prod-2'].configuration_status, 'CONFIGURED')
  assert.equal(results['prod-2'].purchase_unit_factor, 6)
  assert.equal(results['prod-6'].bsale_supplier?.business_name, 'ANASAC')
  assert.equal(results['prod-6'].purchase_unit_factor, 12)
  assert.equal(queryCounts.products, 1)
  assert.equal(queryCounts.product_supplier_mappings, 1)
})
