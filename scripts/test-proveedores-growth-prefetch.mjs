import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  createGrowthPrefetchController,
  selectAdaptiveTopCommunes,
} from '../src/modules/proveedores/lib/growth-prefetch.ts'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('concurrencia 1, priorización y reutilización de solicitud en curso sin duplicados', async () => {
  const ctrl = createGrowthPrefetchController()
  let active = 0
  let maxConcurrent = 0
  let networkCalls = 0

  const makeFetcher = (name, ms) => async () => {
    networkCalls++
    active++
    maxConcurrent = Math.max(maxConcurrent, active)
    await delay(ms)
    active--
    return { name }
  }

  // Encolar 3 comunas en segundo plano (prioridad 2) y 1 seleccionada (prioridad 1)
  ctrl.enqueuePrefetch('scopeA|comparison|S1|C1', 2, makeFetcher('C1', 25))
  ctrl.enqueuePrefetch('scopeA|comparison|S1|C2', 2, makeFetcher('C2', 25))
  ctrl.enqueuePrefetch('scopeA|comparison|S1|SELECTED', 1, makeFetcher('SELECTED', 25))

  // Mientras C1 está en curso, abrir modal de C1 reutiliza la solicitud en curso
  const t0 = performance.now()
  const resInFlight = await ctrl.fetchWithReuse('scopeA|comparison|S1|C1', makeFetcher('C1', 25), 'direct')
  ctrl.recordModalOpen(performance.now() - t0)
  assert.equal(resInFlight.source, 'inFlight')
  assert.deepEqual(resInFlight.value, { name: 'C1' })

  // Esperar que termine la cola (SELECTED debe haberse ejecutado antes que C2)
  await delay(80)
  assert.equal(maxConcurrent, 1)
  assert.equal(networkCalls, 3)

  // Segunda apertura de SELECTED reutiliza caché síncrona (~0 ms)
  const t1 = performance.now()
  const cached = ctrl.getCached('scopeA|comparison|S1|SELECTED', true)
  ctrl.recordModalOpen(performance.now() - t1)
  assert.deepEqual(cached, { name: 'SELECTED' })

  const m = ctrl.getMetrics()
  assert.equal(m.inFlightHits, 1)
  assert.equal(m.cacheHits, 1)
  assert.equal(m.directFetches, 0)
  assert.ok(m.lastModalOpenMs < 5)
  console.info('[prefetch-benchmark]', JSON.stringify(m))
})

test('cancelación al cambiar proveedor o fecha de corte e invalidación de contexto', async () => {
  const ctrl = createGrowthPrefetchController({ ttlMs: 5000 })
  ctrl.enqueuePrefetch('s1|comparison|A', 2, async () => { await delay(30); return 'A' })
  ctrl.enqueuePrefetch('s1|comparison|B', 2, async () => { await delay(30); return 'B' })
  ctrl.enqueuePrefetch('s1|comparison|C', 2, async () => { await delay(30); return 'C' })

  const prevEpoch = ctrl.getEpoch()
  ctrl.cancelPending()
  assert.ok(ctrl.getEpoch() > prevEpoch)
  assert.ok(ctrl.getMetrics().prefetchCancelled >= 2)

  ctrl.setCached('scope1|comparison|X', { ok: true })
  assert.deepEqual(ctrl.getCached('scope1|comparison|X'), { ok: true })
  ctrl.invalidateAll()
  assert.equal(ctrl.getCached('scope1|comparison|X'), undefined)
})

test('desactivación automática de precarga si excede umbral de lentitud', async () => {
  const ctrl = createGrowthPrefetchController({ slowThresholdMs: 15 })
  ctrl.enqueuePrefetch('slow', 2, async () => { await delay(30); return 1 })
  await delay(50)
  assert.equal(ctrl.getMetrics().prefetchDisabled, true)
  const enqueuedAfter = ctrl.enqueuePrefetch('next', 2, async () => 2)
  assert.equal(enqueuedAfter, false)
})

test('medición 8 comunas vs límite adaptativo y ajuste dinámico ante bajo aprovechamiento', async () => {
  // Comparación de solicitudes: 8 comunas (16 RPCs) vs límite adaptativo (máx 3 comunas / 70% cobertura = 4-6 RPCs)
  const atompetLikeCommunes = [
    { key: 'TALCA', name: 'Talca', buyers: 24 },
    { key: 'CHILLAN', name: 'Chillán', buyers: 12 },
    { key: 'CONSTITUCION', name: 'Constitución', buyers: 8 },
    { key: 'LINARES', name: 'Linares', buyers: 5 },
    { key: 'LOS ANGELES', name: 'Los Ángeles', buyers: 4 },
    { key: 'SAN JAVIER', name: 'San Javier', buyers: 4 },
    { key: 'RANCAGUA', name: 'Rancagua', buyers: 3 },
    { key: 'CURICO', name: 'Curicó', buyers: 2 },
  ]
  const fixed8Requests = 8 * 2
  const adaptiveCommunes = selectAdaptiveTopCommunes(atompetLikeCommunes, 3)
  const adaptiveRequests = adaptiveCommunes.length * 2
  assert.ok(adaptiveCommunes.length <= 3)
  assert.ok(adaptiveRequests < fixed8Requests)
  console.info('[prefetch-limit-eval]', JSON.stringify({
    fixed8Requests,
    adaptiveCommunes: adaptiveCommunes.map((c) => c.key),
    adaptiveRequests,
    reductionPct: Math.round(((fixed8Requests - adaptiveRequests) / fixed8Requests) * 100),
  }))

  // Ajuste dinámico: si se precargaron >= 4 consultas sin aprovechamiento (0 hits), reduce límite a 1
  const ctrl = createGrowthPrefetchController()
  ctrl.enqueuePrefetch('s1|a1', 2, async () => 1)
  ctrl.enqueuePrefetch('s1|a2', 2, async () => 2)
  ctrl.enqueuePrefetch('s1|a3', 2, async () => 3)
  ctrl.enqueuePrefetch('s1|a4', 2, async () => 4)
  await delay(30)
  assert.equal(ctrl.getMetrics().prefetchCompleted, 4)
  ctrl.cancelPending()
  assert.equal(ctrl.getDynamicCommuneLimit(), 1)
})

test('contrato de integración en GrowthPanel, invalidación Bsale y política en AGENTS.md/Skill', async () => {
  const panel = await readFile(
    new URL('../src/modules/proveedores/components/growth-panel.tsx', import.meta.url),
    'utf8',
  )
  const page = await readFile(
    new URL('../src/app/dashboard/proveedores/page.tsx', import.meta.url),
    'utf8',
  )
  const agents = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')
  const skill = await readFile(
    new URL('../.gemini/skills/petgroup-performance/SKILL.md', import.meta.url),
    'utf8',
  )

  assert.ok(page.includes('getActiveCompanyId(user)'))
  assert.ok(page.includes('getLatestBsaleSyncRun()'))
  assert.ok(page.includes('cacheScope={cacheScope}'))

  // Límite adaptativo en lugar de 8 fijas
  assert.ok(panel.includes('selectAdaptiveTopCommunes'))
  assert.ok(panel.includes('prefetcher.getDynamicCommuneLimit?.()'))
  // Caché de resumen general y cliente (solo bajo demanda, nunca precarga)
  assert.ok(panel.includes('cacheKey("overview", "AMBOS")'))
  assert.ok(panel.includes('cacheKey("customer", view, buyerKey)'))
  // Permanencia en hover (120ms) y limpieza en mouseLeave
  assert.ok(panel.includes('onMouseEnter'))
  assert.ok(panel.includes('onMouseLeave={clearHoverTimer}'))
  // Invalidación ante cambios de contexto y eventos de sincronización
  assert.ok(panel.includes('prefetcher.invalidateAll()'))
  assert.ok(panel.includes('bsale-sync-updated'))
  // Sin precarga de detalle individual de clientes
  assert.equal(panel.includes('enqueuePrefetch(cacheKey("customer"'), false)
  // Documentación vigente
  assert.ok(agents.includes('Política permanente de rendimiento y consumo'))
  assert.ok(agents.includes('<!-- BEGIN:nextjs-agent-rules -->'))
  assert.ok(skill.includes('petgroup-performance'))
})
