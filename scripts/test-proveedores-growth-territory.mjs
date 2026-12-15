import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateGrowthCommuneAnalysis, aggregateGrowthCommuneComparison, aggregateGrowthTerritory, aggregateGrowthViews, getGrowthWindows, growthDocumentSign, growthRecentStart, validGrowthDate } from '../src/modules/proveedores/lib/growth-territory.ts'
import { commercialDocumentEffect } from '../src/modules/proveedores/lib/territorial-sales.ts'

const row = (overrides = {}) => ({ date: '2026-10-01', zone: 'NORTE', communeKey: 'CURICO', commune: 'Curicó', buyerKey: 'A', sku: 'S1', net: 100, units: 1, purchase: true, ...overrides })

test('fechas válidas y últimos tres meses calendario limitados al período', () => {
  assert.equal(validGrowthDate('2024-02-29'), true)
  assert.equal(validGrowthDate('2025-02-29'), false)
  assert.equal(growthRecentStart('2026-01-01', '2026-11-30'), '2026-09-01')
  assert.equal(growthRecentStart('2026-10-15', '2026-11-30'), '2026-10-15')
  assert.equal(growthRecentStart('2026-01-01', '2026-01-31'), '2026-01-01')
})

test('tipos comerciales formales y signo de nota de crédito', () => {
  assert.equal(growthDocumentSign(1), 1)
  assert.equal(growthDocumentSign(5), 1)
  assert.equal(growthDocumentSign(2), -1)
  assert.equal(growthDocumentSign(7), null)
  assert.equal(growthDocumentSign(23), null)
})

test('separa importe monetario y unidades comerciales de una nota de crédito', () => {
  assert.deepEqual(commercialDocumentEffect(2, '3'), { amountSign: -1, unitsSign: 0, unitsUncertain: false })
  assert.deepEqual(commercialDocumentEffect(2, '1'), { amountSign: -1, unitsSign: -1, unitsUncertain: false })
  assert.deepEqual(commercialDocumentEffect(2), { amountSign: -1, unitsSign: 0, unitsUncertain: true })
  assert.deepEqual(commercialDocumentEffect(5), { amountSign: 1, unitsSign: 1, unitsUncertain: false })
  assert.equal(commercialDocumentEffect(7), null)
})

test('compradores únicos entre zonas, NC sola no compra, y primera compra histórica', () => {
  const data = [
    row({ date: '2026-01-10' }),
    row({ date: '2026-10-02' }),
    row({ date: '2026-10-03', zone: 'SUR', communeKey: 'TALCA', commune: 'Talca' }),
    row({ buyerKey: 'B', date: '2026-09-05', sku: 'S2' }),
    row({ buyerKey: 'C', purchase: false, net: -30, units: -1 }),
    row({ buyerKey: 'D', date: '2026-10-04', zone: 'SUR', communeKey: 'TALCA', commune: 'Talca' }),
    row({ buyerKey: 'E', zone: 'GERENCIA', communeKey: 'SANTIAGO', commune: 'Santiago', net: 900 }),
  ]
  const both = aggregateGrowthTerritory(data, '2026-09-01', '2026-11-30', 'AMBOS')
  assert.equal(both.buyers, 3)
  assert.equal(both.recent, 2)
  assert.equal(both.net, 370)
  assert.equal(both.units, 3)
  assert.equal(both.skus, 2)
  assert.equal(both.communes.reduce((sum, c) => sum + c.buyers, 0), both.buyers)
  assert.equal(both.communes.reduce((sum, c) => sum + c.recent, 0), both.recent)
  assert.equal(aggregateGrowthTerritory(data, '2026-09-01', '2026-11-30', 'NORTE').buyers, 2)
  assert.equal(aggregateGrowthTerritory(data, '2026-09-01', '2026-11-30', 'SUR').buyers, 2)
})

test('asigna una comuna por comprador y conserva sin comuna en conciliación', () => {
  const result = aggregateGrowthTerritory([
    row({ buyerKey: 'A', communeKey: 'TENO', commune: 'Teno' }),
    row({ buyerKey: 'A', communeKey: 'CURICO', commune: 'Curicó' }),
    row({ buyerKey: 'B', communeKey: 'SIN_COMUNA', commune: 'Sin comuna informada' }),
    row({ buyerKey: null }),
  ], '2026-01-01', '2026-12-31', 'AMBOS')
  assert.equal(result.buyers, 2)
  assert.deepEqual(result.communes.map(c => c.key).sort(), ['CURICO', 'SIN_COMUNA'])
  assert.equal(result.net, 400)
})

test('las tres vistas agrupadas conservan los resultados individuales', () => {
  const rows = [row(), row({ zone: 'SUR', communeKey: 'TALCA', commune: 'Talca' }), row({ buyerKey: 'B', date: '2026-08-01' })]
  const views = aggregateGrowthViews(rows, '2026-01-01', '2026-11-30')
  for (const zone of ['NORTE', 'SUR', 'AMBOS']) {
    assert.deepEqual(views[zone], aggregateGrowthTerritory(rows, '2026-01-01', '2026-11-30', zone))
  }
  assert.equal(views.AMBOS.buyers, 2)
})

test('ventana móvil de 12 meses no solapa semestres y calcula incorporación', () => {
  const windows = getGrowthWindows('2026-12-14')
  assert.deepEqual(windows, {
    firstSemester: { from: '2025-12-15', to: '2026-06-14', days: 182 },
    secondSemester: { from: '2026-06-15', to: '2026-12-14', days: 183 },
    recent: { from: '2026-09-15', to: '2026-12-14', days: 91 },
  })
})

test('comparación por comuna mantiene tercera tarjeta como subconjunto del segundo semestre', () => {
  const windows = getGrowthWindows('2026-12-14')
  const rows = [
    row({ date: '2026-02-01', buyerKey: 'A', clientName: 'Cliente A', communeKey: 'CURICO', commune: 'Curicó', net: 100, units: 2 }),
    row({ date: '2026-07-01', buyerKey: 'A', clientName: 'Cliente A', communeKey: 'CURICO', commune: 'Curicó', net: 50, units: 1 }),
    row({ date: '2026-10-01', buyerKey: 'B', clientName: 'Cliente B', communeKey: 'CURICO', commune: 'Curicó', net: 80, units: 3 }),
    row({ date: '2026-10-02', buyerKey: 'B', clientName: 'Cliente B', communeKey: 'CURICO', commune: 'Curicó', net: -10, units: 0, purchase: false }),
  ]
  const result = aggregateGrowthCommuneComparison(rows, windows, 'CURICO')
  assert.equal(result?.periods[0].net, 100)
  assert.equal(result?.periods[1].net, 120)
  assert.equal(result?.periods[1].buyers, 2)
  assert.equal(result?.periods[2].net, 70)
  assert.equal(result?.periods[2].buyers, 1)
  assert.equal(result?.periods[1].clients.find(client => client.buyerKey === 'B')?.isRecent, true)
})

test('ranking y meses concilian con ventas por zona, incluso NC y meses parciales', () => {
  const rows = [
    row({ date: '2025-12-15', sku: 'S1', net: 100 }),
    row({ date: '2026-01-01', sku: 'S1', net: -100, purchase: false, units: 0, commercialUnitsUncertain: true }),
    row({ date: '2026-01-02', sku: 'S2', net: 50, zone: 'SUR' }),
    row({ date: '2026-12-14', sku: 'S2', net: 25 }),
    row({ date: '2026-03-01', net: 999, zone: 'GERENCIA' }),
    row({ date: '2025-12-14', net: 999 }),
  ]
  for (const zone of ['NORTE', 'SUR', 'AMBOS']) {
    const result = aggregateGrowthTerritory(rows, '2025-12-15', '2026-12-14', zone)
    assert.equal(result.products.reduce((sum, p) => sum + p.net, 0), result.net)
    assert.equal(result.months.reduce((sum, m) => sum + (m.net ?? 0), 0), result.net)
    assert.equal(result.months.length, 13)
    assert.equal(result.months[0].partial, true)
    assert.equal(result.months.at(-1).partial, true)
    assert.equal(result.months.find(m => m.month === '2026-02').net, null)
  }
  const north = aggregateGrowthTerritory(rows, '2025-12-15', '2026-12-14', 'NORTE')
  assert.equal(north.uncertainCreditNoteLines, 1)
  assert.equal(north.net, 25)
  assert.equal(north.months.find(m => m.month === '2026-01').net, -100)
})

test('distingue neto cero observado de ausencia de movimientos', () => {
  const result = aggregateGrowthTerritory([row({ date: '2026-01-05', net: 10 }), row({ date: '2026-01-06', net: -10, purchase: false })], '2026-01-01', '2026-02-28', 'AMBOS')
  assert.equal(result.months[0].net, 0)
  assert.equal(result.months[1].net, null)
  assert.equal(result.months[0].partial, false)
})

test('el análisis por comuna y zona concilia ranking y serie sin incluir otras comunas', () => {
  const windows = getGrowthWindows('2026-12-14')
  const rows = [
    row({ date: '2026-02-01', communeKey: 'CURICO', zone: 'NORTE', sku: 'S1', net: 100 }),
    row({ date: '2026-10-01', communeKey: 'CURICO', zone: 'SUR', sku: 'S2', net: 40 }),
    row({ date: '2026-10-02', communeKey: 'CURICO', zone: 'NORTE', sku: 'S1', net: -20, units: -1, purchase: false }),
    row({ date: '2026-10-03', communeKey: 'TALCA', zone: 'NORTE', net: 500 }),
    row({ date: '2026-10-04', communeKey: 'CURICO', zone: 'GERENCIA', net: 500 }),
    row({ date: '2025-12-14', communeKey: 'CURICO', zone: 'NORTE', net: 500 }),
  ]
  for (const [zone, expected] of [['NORTE', 80], ['SUR', 40], ['AMBOS', 120]]) {
    const result = aggregateGrowthCommuneAnalysis(rows, windows, 'CURICO', zone)
    assert.equal(result.net, expected)
    assert.equal(result.products.reduce((sum, product) => sum + product.net, 0), expected)
    assert.equal(result.months.reduce((sum, month) => sum + (month.net ?? 0), 0), expected)
  }
})
