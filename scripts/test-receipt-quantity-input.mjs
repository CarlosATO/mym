import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReceiptQuantityDraft } from '../src/modules/logistica/recepciones/receipt-quantity-input.ts'

test('edición vacía y cero inicial conservan el significado numérico', () => {
  assert.deepEqual(parseReceiptQuantityDraft(''), { draft: '', quantity: 0 })
  assert.deepEqual(parseReceiptQuantityDraft('05'), { draft: '5', quantity: 5 })
  assert.deepEqual(parseReceiptQuantityDraft('0.'), { draft: '0.', quantity: 0 })
})

test('admite decimales y rechaza entradas no numéricas sin aplicar cambios', () => {
  assert.deepEqual(parseReceiptQuantityDraft('1,25'), { draft: '1,25', quantity: 1.25 })
  assert.deepEqual(parseReceiptQuantityDraft('.5'), { draft: '.5', quantity: 0.5 })
  assert.equal(parseReceiptQuantityDraft('-1'), null)
  assert.equal(parseReceiptQuantityDraft('1.2.3'), null)
})
