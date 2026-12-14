import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  buildReceiptCacheScope,
  clearAllReceiptCaches,
  fetchLocationsCached,
  fetchReceiptDetailCached,
  fetchTrayPOsCached,
  fetchWorksheetPoCached,
  getCachedTrayPOs,
  getCachedWorksheetPo,
  getSavedTrayUiState,
  invalidateReceiptPoCache,
  MAX_INITIAL_PREFETCH_POS,
  MAX_PREFETCH_CONCURRENCY,
  runWithConcurrency,
  saveTrayUiState,
} from '../src/modules/logistica/recepciones/receipt-cache.ts'

test('1. deduplica solicitudes simultáneas y reutiliza caché en aperturas con precarga y reapertura', async () => {
  clearAllReceiptCaches()
  const scope = buildReceiptCacheScope({ userKey: 'carlos@mym.cl', canViewEconomics: true, canViewReceiptAmounts: true })
  let calls = 0
  const simulatedLatencyMs = 60

  const fetcher = async () => {
    calls += 1
    await new Promise(resolve => setTimeout(resolve, simulatedLatencyMs))
    return { po: { id: 'po-1', correlative: 'OC-001' }, items: [] }
  }

  // Apertura inicial en frío + llamada simultánea duplicada
  const t0 = performance.now()
  const [r1, r2] = await Promise.all([
    fetchWorksheetPoCached(scope, 'po-1', fetcher),
    fetchWorksheetPoCached(scope, 'po-1', fetcher),
  ])
  const coldMs = performance.now() - t0
  assert.equal(calls, 1, 'las solicitudes simultáneas deben deduplicarse en 1 sola llamada')
  assert.equal(r1.po.correlative, 'OC-001')
  assert.equal(r2.po.correlative, 'OC-001')

  // Reapertura / apertura con precarga: inmediata desde caché (sin nueva solicitud)
  const t1 = performance.now()
  const cached = getCachedWorksheetPo(scope, 'po-1')
  const r3 = await fetchWorksheetPoCached(scope, 'po-1', fetcher)
  const warmMs = performance.now() - t1
  assert.ok(cached, 'el detalle debe estar disponible inmediatamente en caché')
  assert.equal(r3.po.correlative, 'OC-001')
  assert.equal(calls, 1, 'la reapertura dentro del TTL no debe disparar otra solicitud')
  assert.ok(warmMs < coldMs, `apertura con caché (${warmMs.toFixed(2)}ms) debe ser menor que apertura en frío (${coldMs.toFixed(2)}ms)`)
})

test('2. aislamiento estricto de caché por empresa activa, usuario y permisos', async () => {
  clearAllReceiptCaches()
  const scopeAdmin = buildReceiptCacheScope({ companyId: 'comp-1', userKey: 'admin@mym.cl', canViewEconomics: true, canViewReceiptAmounts: true })
  const scopeOtherCompany = buildReceiptCacheScope({ companyId: 'comp-2', userKey: 'admin@mym.cl', canViewEconomics: true, canViewReceiptAmounts: true })
  const scopeBodega = buildReceiptCacheScope({ companyId: 'comp-1', userKey: 'bodega@mym.cl', canViewEconomics: false, canViewReceiptAmounts: false })
  const scopeOtherUser = buildReceiptCacheScope({ companyId: 'comp-1', userKey: 'otro@mym.cl', canViewEconomics: true, canViewReceiptAmounts: true })

  let calls = 0
  await fetchWorksheetPoCached(scopeAdmin, 'po-9', async () => {
    calls += 1
    return { po: { id: 'po-9' }, items: [{ unit_price: 1000 }] }
  })

  assert.equal(getCachedWorksheetPo(scopeOtherCompany, 'po-9'), null, 'Otra empresa no debe leer caché de comp-1')
  assert.equal(getCachedWorksheetPo(scopeBodega, 'po-9'), null, 'Bodega no debe leer caché de Admin')
  assert.equal(getCachedWorksheetPo(scopeOtherUser, 'po-9'), null, 'Otro usuario no debe leer caché ajena')

  await fetchWorksheetPoCached(scopeBodega, 'po-9', async () => {
    calls += 1
    return { po: { id: 'po-9' }, items: [{}] }
  })
  assert.equal(calls, 2)
})

test('3. concurrencia acotada para precarga selectiva e invalidación tras operaciones', async () => {
  clearAllReceiptCaches()
  const scope = buildReceiptCacheScope({ userKey: 'carlos@mym.cl', canViewEconomics: true })
  assert.equal(MAX_PREFETCH_CONCURRENCY, 2)
  assert.equal(MAX_INITIAL_PREFETCH_POS, 4)

  let active = 0
  let maxActive = 0
  const items = ['po-1', 'po-2', 'po-3', 'po-4']
  await runWithConcurrency(items, MAX_PREFETCH_CONCURRENCY, async id => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise(resolve => setTimeout(resolve, 15))
    await fetchReceiptDetailCached(scope, id, async () => ({ po: { id } }))
    active -= 1
  })
  assert.ok(maxActive <= MAX_PREFETCH_CONCURRENCY, `concurrencia máxima (${maxActive}) debe respetar límite (${MAX_PREFETCH_CONCURRENCY})`)

  // Guardar estado de bandeja y lista
  await fetchTrayPOsCached(scope, async () => [{ id: 'po-1' }])
  saveTrayUiState(scope, { search: 'HAGEN', filterTab: 'PENDING', scrollY: 320 })
  assert.equal(getCachedTrayPOs(scope)?.length, 1)
  assert.deepEqual(getSavedTrayUiState(scope), { search: 'HAGEN', filterTab: 'PENDING', scrollY: 320 })

  // Invalidar po-1 limpia detalle y bandeja pero conserva catálogos y estado UI
  await fetchLocationsCached(scope, async () => [{ id: 'loc-1', code: 'A1' }])
  invalidateReceiptPoCache('po-1')
  assert.equal(getCachedTrayPOs(scope), null, 'la bandeja debe invalidarse tras registrar/adjuntar')
  assert.deepEqual(getSavedTrayUiState(scope), { search: 'HAGEN', filterTab: 'PENDING', scrollY: 320 }, 'el filtro y scroll del usuario se conservan')
})

test('4. contrato de worksheet: refresco en segundo plano no sobrescribe itemInputs del usuario', async () => {
  const worksheet = await readFile(new URL('../src/modules/logistica/recepciones/receipt-worksheet.tsx', import.meta.url), 'utf8')
  assert.match(worksheet, /if \(initializedPoRef\.current !== poId\) \{[\s\S]*?setItemInputs\(initialInputs\)/)
  assert.match(worksheet, /invalidateReceiptPoCache\(poDetail\.po\.id\)/)
})

test('5. una solicitud pendiente previa a la invalidación no reintroduce datos obsoletos en caché', async () => {
  clearAllReceiptCaches()
  const scope = buildReceiptCacheScope({ companyId: 'comp-1', userKey: 'carlos@mym.cl', canViewEconomics: true })

  let resolveStalePo
  const stalePoPromise = fetchWorksheetPoCached(scope, 'po-stale', () => new Promise(resolve => {
    resolveStalePo = resolve
  }))

  let resolveStaleTray
  const staleTrayPromise = fetchTrayPOsCached(scope, () => new Promise(resolve => {
    resolveStaleTray = resolve
  }))

  // Invalidar mientras ambas solicitudes siguen en vuelo
  invalidateReceiptPoCache('po-stale')

  resolveStalePo({ po: { id: 'po-stale', status: 'CONFIRMADA' }, items: [] })
  resolveStaleTray([{ id: 'po-stale', status: 'CONFIRMADA' }])
  await Promise.all([stalePoPromise, staleTrayPromise])

  assert.equal(getCachedWorksheetPo(scope, 'po-stale'), null, 'el detalle obsoleto no debe reinsertarse tras invalidación')
  assert.equal(getCachedTrayPOs(scope), null, 'la bandeja obsoleta no debe reinsertarse tras invalidación')
})
