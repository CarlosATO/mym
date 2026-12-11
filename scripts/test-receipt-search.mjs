import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesReceiptSearch } from '../src/lib/logistica/receipt-search.ts'

const fields = {
  correlative: 'OC-171968',
  supplier_name: 'Proveedor Austral SpA',
  supplier_rut: '76.123.456-7',
  warehouse_name: 'Bodega Central',
  receipt_numbers: ['REC-000151', 'REC-000152'],
  latest_receipt_number: 'REC-000152',
  receipt_documents: [
    { document_type: 'FA', document_number: '171968', receipt_numbers: ['REC-000151'] },
    { document_type: 'GD', document_number: '152', receipt_numbers: ['REC-000152'] },
  ],
}

test('busca folios FA/GD con prefijo y sin sensibilidad a mayusculas', () => {
  for (const query of ['FA 171968', 'fa 171968', 'GD 152', 'gd 152', '171968']) {
    assert.equal(matchesReceiptSearch(fields, query), true, query)
  }
})

test('busca coincidencias parciales en OC, proveedor, RUT, bodega y recepcion', () => {
  for (const query of ['7196', 'austral', '761234', 'central', 'REC-00015']) {
    assert.equal(matchesReceiptSearch(fields, query), true, query)
  }
})

test('los prefijos restringen la coincidencia al tipo documental', () => {
  assert.equal(matchesReceiptSearch(fields, 'FA 152'), false)
  assert.equal(matchesReceiptSearch(fields, 'GD 171968'), false)
})

test('la consulta vacia muestra la bandeja y una consulta inexistente no coincide', () => {
  assert.equal(matchesReceiptSearch(fields, ''), true)
  assert.equal(matchesReceiptSearch(fields, '---'), false)
})
