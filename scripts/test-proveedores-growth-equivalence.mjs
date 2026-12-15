import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  aggregateGrowthCommuneAnalysis,
  aggregateGrowthCommuneComparison,
  aggregateGrowthViews,
  getGrowthWindows,
} from '../src/modules/proveedores/lib/growth-territory.ts'

function extractJson(output, prefix) {
  const line = output.split('\n').find((l) => l.startsWith(prefix))
  assert.ok(line, `Falta línea ${prefix}`)
  return JSON.parse(line.slice(prefix.length))
}

function buildCustomerDetail(movements, windows, customerKey) {
  const customerRows = movements.filter(
    (row) =>
      row.buyerKey === customerKey &&
      row.date >= windows.firstSemester.from &&
      row.date <= windows.secondSemester.to,
  )
  if (!customerRows.length) return null
  const firstPurchase =
    movements
      .filter((row) => row.buyerKey === customerKey && row.purchase)
      .sort((a, b) => a.date.localeCompare(b.date))[0]?.date ?? ''
  const productMap = new Map()
  for (const row of customerRows) {
    const product = productMap.get(row.sku) ?? {
      sku: row.sku,
      name: row.productName ?? row.sku,
      periods: [
        { units: 0, net: 0 },
        { units: 0, net: 0 },
        { units: 0, net: 0 },
      ],
      units: 0,
      net: 0,
    }
    if (row.date < windows.secondSemester.from) {
      product.periods[0].units += row.units
      product.periods[0].net += row.net
    } else {
      product.periods[1].units += row.units
      product.periods[1].net += row.net
      if (row.date >= windows.recent.from) {
        product.periods[2].units += row.units
        product.periods[2].net += row.net
      }
    }
    product.units += row.units
    product.net += row.net
    productMap.set(row.sku, product)
  }
  return {
    buyerKey: customerKey,
    name: customerRows[0].clientName,
    commune: customerRows[0].commune,
    recent: firstPurchase >= windows.recent.from,
    units: customerRows.reduce((sum, row) => sum + row.units, 0),
    net: customerRows.reduce((sum, row) => sum + row.net, 0),
    skuCount: productMap.size,
    products: [...productMap.values()].sort(
      (a, b) => b.net - a.net || a.sku.localeCompare(b.sku, 'es'),
    ),
  }
}

test('equivalencia completa entre ruta JS anterior y las 4 RPCs PostgreSQL', () => {
  const raw = readFileSync('/tmp/pg_prov_out.txt', 'utf8')
  const windows = getGrowthWindows('2026-12-14')

  // Mismo dataset que scripts/test-proveedores-growth-specialized-rpc.sql (tras filtrar internos y NC tipo 7)
  const movements = [
    {
      date: '2025-01-10',
      zone: 'SUR',
      communeKey: 'TALCA',
      commune: 'Talca',
      buyerKey: '11111111-1',
      clientName: 'Veterinaria Curicó Sucursal',
      sku: 'SKU-1',
      productName: 'Alimento Perro',
      net: 200,
      units: 2,
      commercialUnitsUncertain: false,
      purchase: true,
    },
    {
      date: '2026-02-10',
      zone: 'NORTE',
      communeKey: 'CURICO',
      commune: 'Curicó',
      buyerKey: '11111111-1',
      clientName: 'Veterinaria Curicó',
      sku: 'SKU-1',
      productName: 'Alimento Perro',
      net: 300,
      units: 3,
      commercialUnitsUncertain: false,
      purchase: true,
    },
    {
      date: '2026-10-05',
      zone: 'NORTE',
      communeKey: 'SAN FERNANDO',
      commune: 'San Fernando',
      buyerKey: 'client:3',
      clientName: 'Juan Pérez',
      sku: 'SKU-2',
      productName: 'Alimento Gato',
      net: 500,
      units: 5,
      commercialUnitsUncertain: false,
      purchase: true,
    },
    {
      date: '2026-10-06',
      zone: 'NORTE',
      communeKey: 'SAN FERNANDO',
      commune: 'San Fernando',
      buyerKey: 'client:3',
      clientName: 'Juan Pérez',
      sku: 'SKU-2',
      productName: 'Alimento Gato',
      net: -50,
      units: 0,
      commercialUnitsUncertain: false,
      purchase: false,
    },
    {
      date: '2026-11-01',
      zone: 'SUR',
      communeKey: 'TALCA',
      commune: 'Talca',
      buyerKey: '22222222-2',
      clientName: 'Pet Talca',
      sku: 'SKU-1',
      productName: 'Alimento Perro',
      net: 400,
      units: 4,
      commercialUnitsUncertain: false,
      purchase: true,
    },
  ]

  // 1. Overview
  const jsOverview = aggregateGrowthViews(
    movements,
    windows.firstSemester.from,
    '2026-12-14',
    windows.recent.from,
  )
  const sqlOverview = extractJson(raw, 'JSON_OVERVIEW:')
  assert.deepEqual(sqlOverview, jsOverview)

  // 2. Commune analysis (CURICO, NORTE) — preserva clasificación global (11111111-1 compró en Talca en 2025-01-10 -> recent=0)
  const jsCommune = aggregateGrowthCommuneAnalysis(movements, windows, 'CURICO', 'NORTE')
  const sqlCommune = extractJson(raw, 'JSON_COMMUNE:')
  assert.deepEqual(sqlCommune, jsCommune)

  // 3. Comparison (SAN FERNANDO)
  const jsComparison = aggregateGrowthCommuneComparison(movements, windows, 'SAN FERNANDO')
  const sqlComparison = extractJson(raw, 'JSON_COMPARISON:')
  assert.deepEqual(sqlComparison, jsComparison)

  // 4. Customer detail (11111111-1 y client:3)
  const jsCust1 = buildCustomerDetail(movements, windows, '11111111-1')
  const sqlCust1 = extractJson(raw, 'JSON_CUSTOMER_11111111:')
  assert.deepEqual(sqlCust1, jsCust1)

  const jsCust3 = buildCustomerDetail(movements, windows, 'client:3')
  const sqlCust3 = extractJson(raw, 'JSON_CUSTOMER_CLIENT3:')
  assert.deepEqual(sqlCust3, jsCust3)
})
