import test from 'node:test'
import assert from 'node:assert/strict'
import { applyPurchaseUnitToNewLine } from '../src/modules/adquisiciones/ordenes-compra/purchase-order-unit-apply.ts'

const convert = (value, factor) => String(Number(value.replace(',', '.')) / factor)
const config = { unit: 'DISPLAY', factor: 6, mappingId: 'mapping' }

test('aplica la presentación a una línea nueva preservando cantidad, precio comercial y datos ajenos', () => {
  const original = { quantity: 12, commercial_price_raw: '600', unit_price: 600, discount_percent: 10, notes: 'nota', tax_rate: 19 }
  const result = applyPurchaseUnitToNewLine(original, config, convert)
  assert.deepEqual(result, { ...original, commercial_unit: 'DISPLAY', commercial_factor: 6, commercial_mapping_id: 'mapping', commercial_quantity_raw: '2', unit_price: 100, raw_unit_price: '100', commercial_resolution_error: undefined })
  assert.equal(original.unit_price, 600)
})

test('una línea persistida conserva todos sus datos y equivalencia', () => {
  const original = { persistedId: 'saved', quantity: 12, commercial_price_raw: '600', commercial_factor: 3 }
  assert.equal(applyPurchaseUnitToNewLine(original, config, convert), original)
})
