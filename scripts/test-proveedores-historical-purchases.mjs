import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregatePurchaseDocuments, canViewHistoricalPurchases, purchasePeriodMonths } from '../src/modules/proveedores/lib/historical-purchases.ts'
import { readFile } from 'node:fs/promises'

const doc = (overrides = {}) => ({ code_sii: '33', document_folio: '123', net_amount: 1000, exempt_amount: 0, canceled: 0, sii_status: ['ERM'], ...overrides })

test('meses calendario del período, incluso parciales y cambios de año', () => {
  assert.equal(purchasePeriodMonths('2026-01-01', '2026-11-30'), 11)
  assert.equal(purchasePeriodMonths('2025-12-31', '2026-01-01'), 2)
  assert.equal(purchasePeriodMonths('2026-02-15', '2026-02-20'), 1)
})

test('facturas y exentos menos NC; anulación, rechazo y duplicados no se suman', () => {
  const result = aggregatePurchaseDocuments([
    doc(), doc(),
    doc({ code_sii: '34', document_folio: '2', net_amount: 0, exempt_amount: 200 }),
    doc({ code_sii: '61', document_folio: '3', net_amount: 100 }),
    doc({ document_folio: '4', canceled: 1 }),
    doc({ document_folio: '5', sii_status: ['RCD'] }),
    doc({ code_sii: '56', document_folio: '6' }),
  ], '2026-01-01', '2026-11-30')
  assert.equal(result.net, 1100)
  assert.equal(result.documentCount, 3)
  assert.equal(result.monthlyAverage, 100)
})

test('duplicados inconsistentes o importes inválidos no se presentan como conciliados', () => {
  assert.throws(() => aggregatePurchaseDocuments([doc(), doc({ net_amount: 5 })], '2026-01-01', '2026-01-31'))
  assert.throws(() => aggregatePurchaseDocuments([doc({ net_amount: 'erróneo' })], '2026-01-01', '2026-01-31'))
})

test('RBAC propio de Proveedores, sin dependencia de Cuentas por Pagar ni exposición financiera', async () => {
  const source = await readFile(new URL('../src/app/actions/proveedores/historical-purchases.ts', import.meta.url), 'utf8')
  const policy = await readFile(new URL('../src/modules/proveedores/lib/historical-purchases.ts', import.meta.url), 'utf8')
  assert.match(policy, /adquisiciones\.suppliers\.view/)
  assert.match(policy, /module\.analisis-comercial\.view/)
  assert.match(policy, /module\.comercial\.view/)
  assert.match(source, /canViewHistoricalPurchases\(codes\)/)
  assert.doesNotMatch(source, /schema\(['"]cuentas_por_pagar['"]\)/)
  assert.doesNotMatch(source, /invoices|payment|due_date|bank/i)
  assert.match(source, /select\('code_sii,document_folio,net_amount,exempt_amount,canceled,sii_status'\)/)
  assert.equal(canViewHistoricalPurchases(['system.admin']), true)
  assert.equal(canViewHistoricalPurchases(['adquisiciones.suppliers.view', 'module.comercial.view']), true)
  assert.equal(canViewHistoricalPurchases(['adquisiciones.suppliers.view']), false)
  assert.equal(canViewHistoricalPurchases(['module.comercial.view']), false)
  assert.equal(canViewHistoricalPurchases([]), false)
})
