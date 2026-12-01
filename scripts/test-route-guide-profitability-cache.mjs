import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  PROFITABILITY_CACHE_MAX_ENTRIES,
  PROFITABILITY_CACHE_TTL_MS,
  RouteGuideProfitabilityCache,
} from '../src/modules/logistica/guias-ruta/utils/route-guide-profitability-cache.ts'

const panelSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/route-guides-panel.tsx', import.meta.url),
  'utf8'
)
const tableSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/components/route-guides-tray-table.tsx', import.meta.url),
  'utf8'
)

function makeSummary(guideId, grossProfit = 50000) {
  return {
    route_guide_id: guideId,
    guide_number: `GR-${guideId}`,
    sales_net_total: 100000,
    covered_sales_net: 100000,
    uncovered_sales_net: 0,
    last_purchase_cost_total: 50000,
    estimated_gross_profit: grossProfit,
    estimated_margin_pct: 50,
    cost_coverage_pct: 100,
    total_lines: 2,
    covered_lines: 2,
    uncovered_lines: 0,
    cost_status: 'COMPLETE',
  }
}

test('1. Reutilización de caché: sólo solicita guías sin entrada válida', () => {
  const cache = new RouteGuideProfitabilityCache({ ttlMs: 60_000, maxEntries: 10 })
  const t0 = 1_000_000
  cache.set('comp-a', 'g-1', makeSummary('g-1', 12000), t0)

  const { cachedByGuideId, guidesToFetch } = cache.partitionGuides(
    [
      { id: 'g-1', company_id: 'comp-a' },
      { id: 'g-2', company_id: 'comp-a' },
    ],
    t0 + 5_000
  )

  assert.equal(cachedByGuideId['g-1'].estimated_gross_profit, 12000)
  assert.equal(cachedByGuideId['g-2'], undefined)
  assert.deepEqual(guidesToFetch, [{ id: 'g-2', companyId: 'comp-a' }])
})

test('2. Expiración por TTL y límite máximo (evicción LRU)', () => {
  const cache = new RouteGuideProfitabilityCache({ ttlMs: 1_000, maxEntries: 2 })
  const t0 = 500_000

  cache.set('comp-a', 'g-1', makeSummary('g-1'), t0)
  cache.set('comp-a', 'g-2', makeSummary('g-2'), t0)
  // Acceder g-1 lo refresca; luego g-3 debe evictar a g-2
  assert.ok(cache.get('comp-a', 'g-1', t0 + 200))
  cache.set('comp-a', 'g-3', makeSummary('g-3'), t0 + 200)
  assert.equal(cache.size, 2)
  assert.equal(cache.get('comp-a', 'g-2', t0 + 200), undefined)
  assert.ok(cache.get('comp-a', 'g-1', t0 + 200))

  // Expiración TTL
  assert.equal(cache.get('comp-a', 'g-1', t0 + 1_201), undefined)
})

test('3. Aislamiento empresarial estricto por company_id', () => {
  const cache = new RouteGuideProfitabilityCache()
  const t0 = 1_000_000
  cache.set('comp-a', 'same-guide-id', makeSummary('same-guide-id', 11111), t0)
  cache.set('comp-b', 'same-guide-id', makeSummary('same-guide-id', 22222), t0)

  assert.equal(cache.get('comp-a', 'same-guide-id', t0).estimated_gross_profit, 11111)
  assert.equal(cache.get('comp-b', 'same-guide-id', t0).estimated_gross_profit, 22222)

  cache.invalidateCompany('comp-a')
  assert.equal(cache.get('comp-a', 'same-guide-id', t0), undefined)
  assert.equal(cache.get('comp-b', 'same-guide-id', t0).estimated_gross_profit, 22222)
})

test('4. Ausencia de solicitudes duplicadas mientras una guía está in-flight', () => {
  const cache = new RouteGuideProfitabilityCache()
  cache.markInFlight([{ id: 'g-1', companyId: 'comp-a' }])

  const { guidesToFetch } = cache.partitionGuides([
    { id: 'g-1', company_id: 'comp-a' },
    { id: 'g-2', company_id: 'comp-a' },
  ])

  assert.deepEqual(guidesToFetch, [{ id: 'g-2', companyId: 'comp-a' }])

  cache.clearInFlight([{ id: 'g-1', companyId: 'comp-a' }])
  const afterClear = cache.partitionGuides([{ id: 'g-1', company_id: 'comp-a' }])
  assert.deepEqual(afterClear.guidesToFetch, [{ id: 'g-1', companyId: 'comp-a' }])
})

test('5. No almacena resultados fallidos ni nulos como válidos', () => {
  const cache = new RouteGuideProfitabilityCache()
  cache.set('comp-a', 'g-null', null)
  cache.set('comp-a', 'g-undef', undefined)
  assert.equal(cache.size, 0)
  assert.equal(cache.get('comp-a', 'g-null'), undefined)
})

test('6. Invalidación por guía ante edición, guardado, despacho o eliminación', () => {
  const cache = new RouteGuideProfitabilityCache()
  cache.set('comp-a', 'g-1', makeSummary('g-1'))
  cache.invalidateGuide('g-1')
  assert.equal(cache.get('comp-a', 'g-1'), undefined)

  // Contrato en panel: invalidaciones en mutaciones
  assert.match(panelSource, /handleGuideEdited[\s\S]*?invalidateGuide\(guideId\)/)
  assert.match(panelSource, /handleSaveDraft[\s\S]*?invalidateGuide\(res\.id\)/)
  assert.match(panelSource, /handleDispatch[\s\S]*?invalidateGuide\(guideId\)/)
  assert.match(panelSource, /handleDeleteDraft[\s\S]*?invalidateGuide\(guideId\)/)
})

test('7. Contrato de carga no bloqueante, concurrencia y estado Cargando / No disponible (nunca 0)', () => {
  assert.ok(PROFITABILITY_CACHE_TTL_MS > 0 && PROFITABILITY_CACHE_TTL_MS <= 300_000)
  assert.ok(PROFITABILITY_CACHE_MAX_ENTRIES >= 100)

  // setGuides ocurre antes de la IIFE asíncrona de rentabilidad
  const setGuidesIdx = panelSource.indexOf('setGuides(visibleGuides);')
  const profFetchIdx = panelSource.indexOf('getRouteGuidesProfitabilitySummaryV1(')
  assert.ok(setGuidesIdx > 0 && profFetchIdx > setGuidesIdx)
  assert.match(panelSource, /void \(async \(\) => \{[\s\S]*?getRouteGuidesProfitabilitySummaryV1/)

  // Descarte de respuestas obsoletas dentro de la rentabilidad asíncrona
  assert.match(panelSource, /void \(async \(\) => \{[\s\S]*?if \(requestId !== searchRequestIdRef\.current\) return;/)

  // La tabla distingue pendiente ('Cargando…') y fallido/nulo ('No disponible'), nunca cero
  assert.match(tableSource, /if \(!hasProfitability\)[\s\S]*?Cargando…/)
  assert.match(tableSource, /if \(!profitability\) return[\s\S]*?No disponible/)
})
