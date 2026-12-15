import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  aggregateZonedSupplierSales,
  classifyCommercialTerritory,
  classifyZoneByCommune,
  normalizeCommune,
} from '../src/modules/proveedores/lib/territorial-sales.ts'

test('1. Clasificación territorial: Norte, Sur, Gerencia, Sin clasificar y alias de comunas', () => {
  assert.equal(classifyZoneByCommune('Talca').zone, 'SUR')
  assert.equal(classifyZoneByCommune('Chillán').zone, 'SUR')
  assert.equal(classifyZoneByCommune('Los Anegeles').zone, 'SUR')
  assert.equal(normalizeCommune('Los Anegeles').key, 'LOS ANGELES')

  assert.equal(classifyZoneByCommune('Curicó').zone, 'NORTE')
  assert.equal(classifyZoneByCommune('San Fernado').zone, 'NORTE')
  assert.equal(normalizeCommune('San Fernado').key, 'SAN FERNANDO')

  assert.equal(classifyZoneByCommune('Santiago').zone, 'GERENCIA')
  assert.equal(classifyZoneByCommune('Puente Alto').zone, 'GERENCIA')

  assert.equal(classifyZoneByCommune('Comuna Desconocida').zone, 'SIN_CLASIFICAR')
  assert.equal(classifyZoneByCommune(null).zone, 'SIN_CLASIFICAR')

  const exceptionMatch = classifyCommercialTerritory(
    { commune: 'Talca', clientRut: '76.123.456-7', sku: 'SKU-1' },
    {
      exceptions: [
        { clientRut: '76123456-7', group: 'GERENCIA', reason: 'Cuenta estratégica Gerencia' },
      ],
    }
  )
  assert.equal(exceptionMatch.zone, 'GERENCIA')
  assert.equal(exceptionMatch.exceptionApplied, 'Cuenta estratégica Gerencia')
})

test('2. Ventas netas con Facturas, NC válidas, exclusión de NC referenciadas y documentos anulados', () => {
  const result = aggregateZonedSupplierSales({
    products: [{ sku: 'SKU-A', description: 'Alimento Perro 15kg', bsale_variant_id: 101 }],
    documents: [
      { bsale_id: 1, document_type_id: 5, state: 0, client_id: 10, client_rut: '11.111.111-1', commune: 'Curicó' },
      { bsale_id: 2, document_type_id: 2, state: 0, client_id: 10, client_rut: '11.111.111-1', commune: 'Curicó' },
      { bsale_id: 3, document_type_id: 2, state: 0, client_id: 11, client_rut: '22.222.222-2', commune: 'Talca' },
      { bsale_id: 4, document_type_id: 5, state: 1, client_id: 12, client_rut: '33.333.333-3', commune: 'Santiago' },
    ],
    excludedNcIds: new Set([3]),
    details: [
      { bsale_document_id: 1, variant_code: 'SKU-A', quantity: 10, net_amount: 100000 },
      { bsale_document_id: 2, variant_code: 'SKU-A', quantity: 2, net_amount: 20000 },
      { bsale_document_id: 3, variant_code: 'SKU-A', quantity: 5, net_amount: 50000 },
      { bsale_document_id: 4, variant_code: 'SKU-A', quantity: 4, net_amount: 40000 },
    ],
  })

  assert.equal(result.totalNetSales, 80000)
   assert.equal(result.totalUnits, 10)
  assert.equal(result.totalUniqueClients, 1)

  const norte = result.zones.find((z) => z.zone === 'NORTE')
  assert.equal(norte?.netSales, 80000)
   assert.equal(norte?.units, 10)
  assert.equal(norte?.sharePct, 100)
  assert.equal(norte?.uniqueClients, 1)
  assert.equal(result.reconciliation.zonesMatchTotal, true)
  assert.equal(result.reconciliation.skusMatchTotal, true)
})

test('3. Sin duplicidad por relaciones multiproveedor', () => {
  const result = aggregateZonedSupplierSales({
    products: [
      { sku: 'SKU-DUP', description: 'Snack Mascota', bsale_variant_id: 500 },
      { sku: 'SKU-DUP', description: 'Snack Mascota (Operativo)', bsale_variant_id: 500 },
    ],
    documents: [
      { bsale_id: 10, document_type_id: 5, state: 0, client_id: 20, client_rut: '44.444.444-4', commune: 'Talca' },
    ],
    details: [
      { bsale_document_id: 10, variant_code: 'SKU-DUP', variant_id: 500, quantity: 3, net_amount: 15000 },
    ],
  })

  assert.equal(result.skus.length, 1)
  assert.equal(result.totalNetSales, 15000)
  assert.equal(result.totalUnits, 3)
  assert.equal(result.skus[0]?.byZone.SUR.netSales, 15000)
})

test('3b. Corrección monetaria no descuenta unidades y devolución referenciada sí', () => {
  const result = aggregateZonedSupplierSales({
    products: [{ sku: 'SKU-NC', description: 'Producto NC' }],
    documents: [
      { bsale_id: 20, document_type_id: 5, state: 0, client_id: 1, client_rut: '11111111-1', commune: 'Curicó' },
      { bsale_id: 21, document_type_id: 2, state: 0, client_id: 1, client_rut: '11111111-1', commune: 'Curicó', credit_note_reference_code: '3' },
      { bsale_id: 22, document_type_id: 2, state: 0, client_id: 1, client_rut: '11111111-1', commune: 'Curicó', credit_note_reference_code: '1' },
      { bsale_id: 23, document_type_id: 2, state: 0, client_id: 1, client_rut: '11111111-1', commune: 'Curicó' },
    ],
    details: [
      { bsale_document_id: 20, variant_code: 'SKU-NC', quantity: 10, net_amount: 100000 },
      { bsale_document_id: 21, variant_code: 'SKU-NC', quantity: 2, net_amount: 20000 },
      { bsale_document_id: 22, variant_code: 'SKU-NC', quantity: 3, net_amount: 30000 },
      { bsale_document_id: 23, variant_code: 'SKU-NC', quantity: 4, net_amount: 40000 },
    ],
  })

  assert.equal(result.totalNetSales, 10000)
  assert.equal(result.totalUnits, 7)
  assert.equal(result.uncertainCreditNoteLines, 1)
})

test('4. Conserva ventas Sin clasificar y concilia totales por zona y por SKU', () => {
  const result = aggregateZonedSupplierSales({
    products: [
      { sku: 'SKU-1', description: 'Producto 1' },
      { sku: 'SKU-2', description: 'Producto 2' },
    ],
    documents: [
      { bsale_id: 101, document_type_id: 5, state: 0, client_id: 1, client_rut: '11111111-1', commune: 'Curicó' },
      { bsale_id: 102, document_type_id: 5, state: 0, client_id: 2, client_rut: '22222222-2', commune: 'Talca' },
      { bsale_id: 103, document_type_id: 5, state: 0, client_id: 3, client_rut: '33333333-3', commune: 'Santiago' },
      { bsale_id: 104, document_type_id: 5, state: 0, client_id: 4, client_rut: '44444444-4', commune: 'Antofagasta' },
      { bsale_id: 105, document_type_id: 5, state: 0, client_id: 5, client_rut: null, commune: null },
    ],
    details: [
      { bsale_document_id: 101, variant_code: 'SKU-1', quantity: 2, net_amount: 20000 },
      { bsale_document_id: 102, variant_code: 'SKU-1', quantity: 3, net_amount: 30000 },
      { bsale_document_id: 103, variant_code: 'SKU-2', quantity: 1, net_amount: 10000 },
      { bsale_document_id: 104, variant_code: 'SKU-2', quantity: 4, net_amount: 40000 },
      { bsale_document_id: 105, variant_code: 'SKU-2', quantity: 1, net_amount: 5000 },
    ],
  })

  assert.equal(result.totalNetSales, 105000)
  assert.equal(result.totalUnits, 11)
  assert.equal(result.totalUniqueClients, 5)
  assert.deepEqual(result.unclassifiedCommunes, ['Antofagasta', 'Sin comuna informada'])

  const sinClasificar = result.zones.find((z) => z.zone === 'SIN_CLASIFICAR')
  assert.equal(sinClasificar?.netSales, 45000)
  assert.equal(sinClasificar?.units, 5)
  assert.equal(sinClasificar?.uniqueClients, 2)

  assert.equal(result.reconciliation.zonesMatchTotal, true)
  assert.equal(result.reconciliation.skusMatchTotal, true)
})

test('5. Control RBAC: la acción de ventas zonificadas exige permisos comerciales además del permiso de proveedores', async () => {
  const source = await readFile(new URL('../src/app/actions/proveedores/zoned-sales.ts', import.meta.url), 'utf8')
  assert.match(source, /adquisiciones\.suppliers\.view/)
  assert.match(source, /module\.analisis-comercial\.view/)
  assert.match(source, /module\.comercial\.view/)
  assert.match(source, /if \(!canViewSuppliers \|\| !canViewSales\)/)
})
