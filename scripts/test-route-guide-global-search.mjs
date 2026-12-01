import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  buildAccentInsensitiveIlikePattern,
  normalizeInvoiceFolio,
  normalizePlateSearch,
  normalizeRutSearch,
  normalizeSearchText,
  rankAndDeduplicateRouteGuideMatches,
} from '../src/modules/logistica/guias-ruta/utils/route-guide-search.ts'

const actionsSource = await readFile(
  new URL('../src/app/actions/logistica/guias-ruta.ts', import.meta.url),
  'utf8'
)
const panelSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/route-guides-panel.tsx', import.meta.url),
  'utf8'
)
const tableSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/components/route-guides-tray-table.tsx', import.meta.url),
  'utf8'
)

// Synthetic fixtures (no production data)
const COMPANY_A = '11111111-1111-4111-8111-111111111111'

const vehiclesById = new Map([
  ['veh-1', { id: 'veh-1', vehicle_name: 'Camión Norte', plate_number: 'AB-CD-12' }],
  ['veh-2', { id: 'veh-2', vehicle_name: 'Furgón Sur', plate_number: 'XYZW-98' }],
])

const clientsByBsaleId = new Map([
  [
    9001,
    {
      bsale_client_id: 9001,
      code: '76.111.222-K',
      code_clean: '76111222K',
      business_name: 'Comercial Los Álamos Ltda.',
      company: 'Comercial Los Álamos Ltda.',
    },
  ],
  [
    9002,
    {
      bsale_client_id: 9002,
      code: '77.333.444-5',
      code_clean: '773334445',
      business_name: 'Distribuidora Peña y Compañía',
      company: 'Distribuidora Peña y Compañía',
    },
  ],
])

const syntheticGuides = [
  {
    id: 'guide-hist-1',
    company_id: COMPANY_A,
    guide_number: 'GR-2025-0010',
    guide_date: '2025-02-10',
    status: 'DISPATCHED',
    vehicle_id: 'veh-1',
    route_name_snapshot: 'Ruta Maipú Poniente',
    vehicle_name_snapshot: 'Camión Norte',
    driver_name_snapshot: 'José Muñoz',
    total_invoices: 3,
    total_amount: 450000,
    error_count: 0,
    duplicate_count: 0,
  },
  {
    id: 'guide-recent-2',
    company_id: COMPANY_A,
    guide_number: 'GR-2026-0155',
    guide_date: '2026-11-28',
    status: 'DRAFT',
    vehicle_id: 'veh-2',
    route_name_snapshot: 'Ruta Centro',
    vehicle_name_snapshot: 'Furgón Sur',
    driver_name_snapshot: 'Carlos Pérez',
    total_invoices: 2,
    total_amount: 180000,
    error_count: 0,
    duplicate_count: 0,
  },
  {
    id: 'guide-recent-3',
    company_id: COMPANY_A,
    guide_number: 'GR-2026-0156',
    guide_date: '2026-11-29',
    status: 'DISPATCHED',
    vehicle_id: 'veh-2',
    route_name_snapshot: 'Ruta Oriente',
    vehicle_name_snapshot: 'Furgón Sur',
    driver_name_snapshot: 'Andrés Silva',
    total_invoices: 1,
    total_amount: 95000,
    error_count: 0,
    duplicate_count: 0,
  },
]

const syntheticItems = [
  {
    route_guide_id: 'guide-hist-1',
    invoice_number: '1234',
    customer_name: 'Comercial Los Álamos Ltda.',
    commune: 'Maipú',
    customer_bsale_id: 9001,
  },
  {
    route_guide_id: 'guide-hist-1',
    invoice_number: '12340',
    customer_name: 'Comercial Los Álamos Ltda.',
    commune: 'Pudahuel',
    customer_bsale_id: 9001,
  },
  {
    route_guide_id: 'guide-recent-2',
    invoice_number: '12345',
    customer_name: 'Distribuidora Peña y Compañía',
    commune: 'Conchalí',
    customer_bsale_id: 9002,
  },
  {
    route_guide_id: 'guide-recent-3',
    invoice_number: '99881',
    customer_name: 'Veterinaria San Joaquín',
    commune: 'Ñuñoa',
    customer_bsale_id: null,
  },
]

test('1. Búsqueda por los 7 campos requeridos', () => {
  // 1) Número de guía
  const byGuide = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'GR-2025-0010',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byGuide.length, 1)
  assert.equal(byGuide[0].id, 'guide-hist-1')

  // 2) Número de factura (con priorización de coincidencia exacta)
  const byInvoice = rankAndDeduplicateRouteGuideMatches({
    rawQuery: '1234',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byInvoice.length, 2)
  assert.equal(byInvoice[0].id, 'guide-hist-1')
  assert.equal(byInvoice[0].search_match.exact_invoice_match, true)
  assert.equal(byInvoice[1].id, 'guide-recent-2')
  assert.equal(byInvoice[1].search_match.exact_invoice_match, false)

  // 3) Nombre o razón social del cliente (sin tildes ni mayúsculas)
  const byCustomer = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'alamos',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byCustomer.length, 1)
  assert.equal(byCustomer[0].id, 'guide-hist-1')

  // 4) RUT del cliente (normalizado con/sin puntos, guión y K)
  const byRut = rankAndDeduplicateRouteGuideMatches({
    rawQuery: '76.111.222-k',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byRut.length, 1)
  assert.equal(byRut[0].id, 'guide-hist-1')
  assert.ok(byRut[0].search_match.matched_fields.includes('customer_rut'))

  const byRutNoDots = rankAndDeduplicateRouteGuideMatches({
    rawQuery: '773334445',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byRutNoDots.length, 1)
  assert.equal(byRutNoDots[0].id, 'guide-recent-2')

  // 5) Ruta o localidad (comuna sin tildes)
  const byCommune = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'conchali',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byCommune.length, 1)
  assert.equal(byCommune[0].id, 'guide-recent-2')
  assert.ok(byCommune[0].search_match.matched_communes.includes('Conchalí'))

  // 6) Conductor (sin tildes)
  const byDriver = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'jose munoz',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byDriver.length, 1)
  assert.equal(byDriver[0].id, 'guide-hist-1')

  // 7) Patente del vehículo (normalizada sin guiones)
  const byPlate = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'abcd12',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(byPlate.length, 1)
  assert.equal(byPlate[0].id, 'guide-hist-1')
  assert.equal(byPlate[0].search_match.matched_plate, 'AB-CD-12')
})

test('2. Ausencia de resultados duplicados cuando múltiples facturas coinciden en la misma guía', () => {
  const results = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'Los Alamos',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(results.length, 1)
  assert.equal(results[0].id, 'guide-hist-1')
  assert.equal(results[0].search_match.matched_invoices.length, 2)
})

test('3. Ausencia de resultados devuelve lista vacía', () => {
  const results = rankAndDeduplicateRouteGuideMatches({
    rawQuery: 'NO-EXISTE-99999',
    guides: syntheticGuides,
    items: syntheticItems,
    vehiclesById,
    clientsByBsaleId,
  })
  assert.deepEqual(results, [])
})

test('4. Helpers de normalización y patrón ILIKE seguro', () => {
  assert.equal(normalizeSearchText('  José   Muñoz  '), 'jose munoz')
  assert.equal(normalizeRutSearch('76.123.456-k'), '76123456K')
  assert.equal(normalizePlateSearch('ab-cd 12'), 'ABCD12')
  assert.equal(normalizeInvoiceFolio('  00123 '), '00123')
  const pattern = buildAccentInsensitiveIlikePattern('José, (Maipú)')
  assert.ok(!pattern.includes(','))
  assert.ok(!pattern.includes('('))
  assert.ok(!pattern.includes(')'))
})

test('5. Contrato servidor: historial completo, aislamiento por empresa, sin N+1 ni llamadas Bsale', () => {
  assert.match(actionsSource, /export async function searchRouteGuides\(/)
  assert.match(actionsSource, /const companyId = await getActiveCompanyId\(\)/)
  // Todas las consultas filtran explícitamente por company_id
  const searchFnStart = actionsSource.indexOf('export async function searchRouteGuides')
  const searchFnEnd = actionsSource.indexOf('export async function getPortalLatestRouteGuides')
  const searchFnBody = actionsSource.slice(searchFnStart, searchFnEnd)
  assert.ok((searchFnBody.match(/\.eq\('company_id', companyId\)/g) || []).length >= 4)
  // Respeta el filtro de estado
  assert.match(searchFnBody, /if \(params\.status && params\.status !== 'ALL'\)/)
  // No consulta detalle individual por guía ni llama a Bsale
  assert.doesNotMatch(searchFnBody, /getRouteGuideById/)
  assert.doesNotMatch(searchFnBody, /syncBsale/)
  assert.doesNotMatch(searchFnBody, /fetch\(/)
  // No está limitado a 50 guías como la bandeja inicial
  assert.doesNotMatch(searchFnBody, /\.limit\(50\)/)
})

test('6. Contrato UI: placeholder exacto, debounce 350ms, botón limpiar, contador y columnas conservadas', () => {
  assert.match(panelSource, /placeholder="Buscar guía, factura, cliente, RUT, ruta\.\.\."/)
  assert.match(panelSource, /setTimeout\([\s\S]*?350\)/)
  assert.match(panelSource, /aria-label="Limpiar búsqueda"/)
  assert.match(panelSource, /handleClearSearch/)
  assert.match(panelSource, /guía encontrada|guías encontradas/)
  assert.match(tableSource, /No se encontraron guías de ruta para/)
  assert.match(tableSource, /guide\.search_match/)
  // Columnas originales conservadas
  for (const col of ['N° Guía', 'Fecha', 'Ruta / Vehículo', 'Conductor', 'Facturas', 'Monto Total', 'Rentabilidad V1', 'Estado']) {
    assert.ok(tableSource.includes(col), `Falta columna ${col}`)
  }
})

test('7. GR-01A: folio exacto histórico, guía exacta y RUT exacto no quedan excluidos por límites ni parciales', () => {
  const searchFnStart = actionsSource.indexOf('export async function searchRouteGuides')
  const searchFnEnd = actionsSource.indexOf('export async function getPortalLatestRouteGuides')
  const searchFnBody = actionsSource.slice(searchFnStart, searchFnEnd)

  // Consultas exactas dedicadas independientes de los límites parciales (200/500)
  assert.match(searchFnBody, /\.eq\('invoice_number', trimmedQuery\)/)
  assert.match(searchFnBody, /\.ilike\('guide_number', escapeExactIlike\(trimmedQuery\)\)/)
  assert.match(searchFnBody, /\.eq\('code_clean', normalizedRutQuery\)/)
  assert.match(searchFnBody, /\.in\('customer_bsale_id', exactClientIds\)/)

  // Priorización de missingGuideIds exactos antes de los parciales
  assert.match(searchFnBody, /exactItemGuideIds[\s\S]*?\[\.\.\.new Set\(\[\.\.\.exactItemGuideIds, \.\.\.partialItemGuideIds\]\)\]/)

  // Simulación sintética con 600 ítems parciales y 1 folio exacto histórico
  const manyPartialGuides = Array.from({ length: 600 }, (_, i) => ({
    id: `guide-partial-${i}`,
    company_id: COMPANY_A,
    guide_number: `GR-2026-${String(i + 1).padStart(4, '0')}`,
    guide_date: '2026-11-30',
    status: 'DISPATCHED',
    vehicle_id: 'veh-1',
    route_name_snapshot: 'Ruta Norte',
    vehicle_name_snapshot: 'Camión Norte',
    driver_name_snapshot: 'Conductor Demo',
    total_invoices: 1,
    total_amount: 10000,
    error_count: 0,
    duplicate_count: 0,
  }))
  const manyPartialItems = manyPartialGuides.map((g, i) => ({
    route_guide_id: g.id,
    invoice_number: `1234${i}`,
    customer_name: 'Cliente Parcial',
    commune: 'Santiago',
    customer_bsale_id: null,
  }))
  const oldExactGuide = {
    id: 'guide-old-exact',
    company_id: COMPANY_A,
    guide_number: 'GR-2024-0001',
    guide_date: '2024-01-05',
    status: 'DISPATCHED',
    vehicle_id: 'veh-1',
    route_name_snapshot: 'Ruta Sur',
    vehicle_name_snapshot: 'Camión Norte',
    driver_name_snapshot: 'Conductor Histórico',
    total_invoices: 1,
    total_amount: 50000,
    error_count: 0,
    duplicate_count: 0,
  }
  const oldExactItem = {
    route_guide_id: 'guide-old-exact',
    invoice_number: '1234',
    customer_name: 'Cliente Histórico',
    commune: 'Maipú',
    customer_bsale_id: 9001,
  }

  const ranked = rankAndDeduplicateRouteGuideMatches({
    rawQuery: '1234',
    guides: [...manyPartialGuides, oldExactGuide],
    items: [...manyPartialItems, oldExactItem],
    vehiclesById,
    clientsByBsaleId,
  })
  assert.equal(ranked[0].id, 'guide-old-exact')
  assert.equal(ranked[0].search_match.exact_invoice_match, true)
})

test('8. GR-01A: búsquedas amplias que alcanzan límites informan isTruncated y respuestas obsoletas se descartan', () => {
  const searchFnStart = actionsSource.indexOf('export async function searchRouteGuides')
  const searchFnEnd = actionsSource.indexOf('export async function getPortalLatestRouteGuides')
  const searchFnBody = actionsSource.slice(searchFnStart, searchFnEnd)

  assert.match(searchFnBody, /isTruncated/)
  assert.match(panelSource, /isSearchTruncated/)
  assert.match(panelSource, /búsqueda amplia con límite de resultados/)

  // Descarte de respuestas obsoletas y limpieza inmediata de estado de búsqueda
  assert.match(panelSource, /const requestId = \+\+searchRequestIdRef\.current/)
  assert.match(panelSource, /if \(requestId !== searchRequestIdRef\.current\) return/)
  assert.match(panelSource, /setIsSearching\(false\);\s*setIsSearchTruncated\(false\);/)
})
