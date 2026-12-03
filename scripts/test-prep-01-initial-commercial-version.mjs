import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  prepareInitialCommercialVersionForStart,
} from '../src/lib/logistica/preparation-initial-commercial.ts'
import {
  fingerprintCommercialVersion,
} from '../src/lib/logistica/preparation-commercial-version.ts'
import { createBsalePreparationCommercialProvider } from '../src/lib/logistica/preparation-commercial-bsale-provider.ts'

const repoRoot = process.cwd()

function readText(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

function makeCard(overrides = {}) {
  return {
    id: 'card-5706',
    company_id: 'comp-1',
    status: 'PENDING_ROUTE_PREP',
    bsale_nv_id: 94064,
    bsale_nv_folio: '5706',
    canonical_bsale_token: 'tok-5706',
    current_bsale_nv_id: 94064,
    ...overrides,
  }
}

function makeVersion({
  physicalId = 94064,
  historicalBsaleId = 94064,
  folio = '5706',
  canonicalToken = 'tok-5706',
  clientId = 1001,
  lines = [
    { detailId: 10, variantId: 101, sku: 'SKU-1', productName: 'Prod 1', quantity: 2, unitNetValue: 1000, lineNetAmount: 2000, lineTaxAmount: 380, lineGrossAmount: 2380, lineNumber: 1 },
    { detailId: 11, variantId: 102, sku: 'SKU-2', productName: 'Prod 2', quantity: 3, unitNetValue: 500, lineNetAmount: 1500, lineTaxAmount: 285, lineGrossAmount: 1785, lineNumber: 2 },
  ],
} = {}) {
  const netAmount = lines.reduce((sum, l) => sum + (l.lineNetAmount ?? 0), 0)
  const taxAmount = lines.reduce((sum, l) => sum + (l.lineTaxAmount ?? 0), 0)
  const totalAmount = lines.reduce((sum, l) => sum + (l.lineGrossAmount ?? 0), 0)
  return {
    identity: {
      canonicalToken,
      historicalBsaleId,
      currentBsaleId: physicalId,
      folio,
    },
    physicalId,
    generationDate: '2026-12-03T10:00:00.000Z',
    emissionDate: '2026-12-03T00:00:00.000Z',
    lines,
    netAmount,
    taxAmount,
    totalAmount,
    sourceDocument: {
      id: physicalId,
      number: Number(folio),
      state: 0,
      token: canonicalToken,
      client: { id: clientId },
      office: { id: 1 },
      netAmount,
      taxAmount,
      totalAmount,
    },
    sourceDetails: lines.map((l, idx) => ({
      id: l.detailId,
      lineNumber: l.lineNumber ?? idx + 1,
      quantity: l.quantity,
      netUnitValue: l.unitNetValue,
      netAmount: l.lineNetAmount,
      taxAmount: l.lineTaxAmount,
      totalAmount: l.lineGrossAmount,
      variant: { id: l.variantId, code: l.sku, description: l.productName },
    })),
  }
}

/**
 * Simulador en memoria del estado transaccional de Postgres para:
 * - move_sales_order_preparation_card (PENDING_ROUTE_PREP -> IN_PREPARATION e IN_PREPARATION -> IN_AUDIT)
 * - materialize_sales_order_preparation_snapshot (incluyendo contrato KEEP + newRequestedQuantity)
 */
function createInMemoryPrepDb({ card, bsaleMirrorDocs, bsaleMirrorDetails }) {
  const state = {
    card: { ...card },
    lines: [],
    commercialVersions: [],
    movements: [],
    mirrorDocs: new Map(bsaleMirrorDocs.map(d => [d.bsale_id, { ...d }])),
    mirrorDetails: new Map(bsaleMirrorDetails.map(([docId, dets]) => [docId, dets.map(d => ({ ...d }))])),
    inLock: false,
  }

  function materializeSnapshot() {
    const latestVersion = state.commercialVersions.at(-1)
    if (latestVersion) {
      assert.equal(latestVersion.canonical_bsale_token, state.card.canonical_bsale_token)
      assert.equal(latestVersion.current_bsale_nv_id, latestVersion.version_snapshot.physicalId)
      const activeLines = state.lines.filter(l => !l.retired_at)
      assert.equal(activeLines.length, latestVersion.version_snapshot.lines.length)
      for (const action of latestVersion.applied_actions) {
        if (action.kind === 'KEEP' || action.kind === 'UPDATE_QUANTITY') {
          const line = activeLines.find(l => l.id === action.preparationLineId)
          assert.ok(line, `Falta línea persistente para acción ${action.kind}`)
          assert.equal(line.requested_quantity, action.newRequestedQuantity, 'newRequestedQuantity debe coincidir')
        }
      }
      return 0
    }

    if (state.lines.length > 0) {
      return 0
    }

    const initialNvId = state.card.current_bsale_nv_id ?? state.card.bsale_nv_id
    const doc = state.mirrorDocs.get(initialNvId)
    if (!doc || doc.state !== 0 || String(doc.number) !== state.card.bsale_nv_folio || doc.token !== state.card.canonical_bsale_token) {
      throw new Error('La Nota de Venta vigente no coincide con el folio, token y empresa.')
    }
    const details = state.mirrorDetails.get(initialNvId) ?? []
    if (details.length === 0) {
      throw new Error('No se encontraron productos de la Nota de Venta; no se puede iniciar la preparacion.')
    }
    for (const det of details) {
      state.lines.push({
        id: `line-${initialNvId}-${det.bsale_id}`,
        company_id: state.card.company_id,
        card_id: state.card.id,
        bsale_nv_id: initialNvId,
        bsale_detail_id: det.bsale_id,
        bsale_variant_id: det.variant_id,
        sku: det.variant_code,
        product_name: det.product_name ?? det.variant_code,
        requested_quantity: det.quantity,
        prepared_quantity: null,
        line_status: 'PENDING',
        excluded_from_dispatch: false,
        retired_at: null,
      })
    }
    return details.length
  }

  function canonicalCurrentNvId() {
    const candidates = [...state.mirrorDocs.values()]
      .filter(d => d.token === state.card.canonical_bsale_token && d.state === 0)
      .sort((a, b) => (b.generation_ts ?? 0) - (a.generation_ts ?? 0) || b.bsale_id - a.bsale_id)
    return candidates[0]?.bsale_id ?? null
  }

  function moveRpc({ toStatus, userId, userName, initialCommercialVersion = null }) {
    if (state.inLock) {
      throw new Error('Concurrent lock violation')
    }
    state.inLock = true
    try {
      const fromStatus = state.card.status
      if (fromStatus === 'IN_PREPARATION' && toStatus === 'IN_PREPARATION') {
        throw new Error('Esta Nota de Venta ya fue tomada por otro preparador.')
      }

      if (toStatus === 'IN_PREPARATION') {
        const isNewStart = fromStatus === 'PENDING_ROUTE_PREP'
          && initialCommercialVersion != null
          && state.lines.length === 0
          && state.commercialVersions.length === 0

        if (isNewStart) {
          const snap = initialCommercialVersion.versionSnapshot
          const initialNvId = snap.physicalId
          const mirrorDoc = state.mirrorDocs.get(initialNvId)
          if (!mirrorDoc || mirrorDoc.state !== 0 || mirrorDoc.token !== state.card.canonical_bsale_token) {
            throw new Error('La versión vigente verificada en Bsale no coincide con el espejo operativo vigente.')
          }
          state.card.current_bsale_nv_id = initialNvId
          materializeSnapshot()
          const actions = state.lines
            .filter(l => !l.retired_at)
            .map(l => {
              const snapLine = snap.lines.find(sl => sl.detailId === l.bsale_detail_id) ?? null
              return {
                kind: 'KEEP',
                preparationLineId: l.id,
                previous: null,
                current: snapLine,
                previousRequestedQuantity: null,
                newRequestedQuantity: l.requested_quantity,
                preparedQuantity: l.prepared_quantity,
                quantityDelta: 0,
                incidentIds: [],
                conflict: null,
              }
            })
          state.commercialVersions.push({
            id: `ver-${state.commercialVersions.length + 1}`,
            sequence_no: 1,
            canonical_bsale_token: state.card.canonical_bsale_token,
            historical_bsale_nv_id: state.card.bsale_nv_id,
            current_bsale_nv_id: initialNvId,
            fingerprint: initialCommercialVersion.fingerprint,
            version_snapshot: snap,
            applied_actions: actions,
            accepted_by: userId,
          })
        } else {
          materializeSnapshot()
        }
      } else if (toStatus === 'IN_AUDIT') {
        materializeSnapshot()
        const active = state.lines.filter(l => !l.retired_at)
        const pending = active.filter(l => l.line_status === 'PENDING' || l.prepared_quantity == null)
        if (pending.length > 0) throw new Error(`Faltan ${pending.length} productos por confirmar.`)

        const latestAccepted = state.commercialVersions.at(-1)
        const knownNvId = latestAccepted?.current_bsale_nv_id ?? state.card.bsale_nv_id
        const effectiveNvId = canonicalCurrentNvId()
        if (!effectiveNvId) throw new Error('No se encontró la identidad canónica vigente.')

        if (effectiveNvId !== knownNvId) {
          const knownDoc = state.mirrorDocs.get(knownNvId)
          const currentDoc = state.mirrorDocs.get(effectiveNvId)
          const headerDiff = !knownDoc || !currentDoc
            || knownDoc.client_id !== currentDoc.client_id
            || knownDoc.total_amount !== currentDoc.total_amount
            || knownDoc.net_amount !== currentDoc.net_amount
          if (headerDiff) {
            throw new Error('La Nota de Venta fue modificada en Bsale y todavía tiene cambios comerciales sin aceptar.')
          }
        }
      }

      state.movements.push({ from_status: fromStatus, to_status: toStatus, moved_by: userId, moved_by_name: userName })
      state.card.status = toStatus
      state.card.locked_by_user_id = toStatus === 'IN_PREPARATION' ? userId : null
      return {
        card_id: state.card.id,
        from_status: fromStatus,
        to_status: toStatus,
        current_bsale_nv_id: state.card.current_bsale_nv_id ?? state.card.bsale_nv_id,
        locked_by_user_id: state.card.locked_by_user_id,
      }
    } finally {
      state.inLock = false
    }
  }

  return { state, moveRpc, materializeSnapshot }
}

test('1. NV sin modificaciones inicia con versión vigente y registra versión inicial KEEP', async () => {
  const card = makeCard({ bsale_nv_id: 94064, current_bsale_nv_id: 94064 })
  const live = makeVersion({ physicalId: 94064, historicalBsaleId: 94064 })
  let mirrorWrites = 0

  const prep = await prepareInitialCommercialVersionForStart(
    { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
    {
      getCurrentVersion: async () => live,
      ensureMirrorDocumentSynced: async () => { mirrorWrites += 1 },
      fingerprintVersion: v => fingerprintCommercialVersion(v).value,
    },
  )

  assert.equal(prep.shouldRecordInitialVersion, true)
  assert.equal(mirrorWrites, 1)

  const db = createInMemoryPrepDb({
    card,
    bsaleMirrorDocs: [{ bsale_id: 94064, number: 5706, state: 0, token: 'tok-5706', client_id: 1001, net_amount: 3500, total_amount: 4165 }],
    bsaleMirrorDetails: [[94064, live.lines.map(l => ({ bsale_id: l.detailId, variant_id: l.variantId, variant_code: l.sku, quantity: l.quantity }))]],
  })

  const res = db.moveRpc({
    toStatus: 'IN_PREPARATION',
    userId: 'user-1',
    userName: 'Operador 1',
    initialCommercialVersion: prep.initialCommercialVersion,
  })

  assert.equal(res.current_bsale_nv_id, 94064)
  assert.equal(db.state.card.bsale_nv_id, 94064)
  assert.equal(db.state.lines.length, 2)
  assert.equal(db.state.commercialVersions.length, 1)
  assert.equal(db.state.commercialVersions[0].applied_actions.length, 2)
  assert.deepEqual(db.state.commercialVersions[0].applied_actions[0], {
    kind: 'KEEP',
    preparationLineId: 'line-94064-10',
    previous: null,
    current: live.lines[0],
    previousRequestedQuantity: null,
    newRequestedQuantity: 2,
    preparedQuantity: null,
    quantityDelta: 0,
    incidentIds: [],
    conflict: null,
  })
})

test('2 y 9. Caso NV 5706 (cambio de cliente antes de iniciar): usa versión vigente 94067, conserva histórico 94064 y avanza a Auditoría sin bloqueo', async () => {
  const card = makeCard({ bsale_nv_id: 94064, current_bsale_nv_id: 94064 })
  const live94067 = makeVersion({
    physicalId: 94067,
    historicalBsaleId: 94064,
    clientId: 2002,
    lines: [
      { detailId: 201, variantId: 501, sku: 'SKU-A', productName: 'Producto A', quantity: 30, unitNetValue: 100, lineNetAmount: 3000, lineTaxAmount: 570, lineGrossAmount: 3570, lineNumber: 1 },
      { detailId: 202, variantId: 502, sku: 'SKU-B', productName: 'Producto B', quantity: 26, unitNetValue: 200, lineNetAmount: 5200, lineTaxAmount: 988, lineGrossAmount: 6188, lineNumber: 2 },
    ],
  })

  const db = createInMemoryPrepDb({
    card,
    bsaleMirrorDocs: [
      { bsale_id: 94064, number: 5706, state: 2, token: 'tok-5706', client_id: 1001, net_amount: 8200, total_amount: 9758, generation_ts: 100 },
    ],
    bsaleMirrorDetails: [
      [94064, [{ bsale_id: 101, variant_id: 501, variant_code: 'SKU-A', quantity: 30 }, { bsale_id: 102, variant_id: 502, variant_code: 'SKU-B', quantity: 26 }]],
    ],
  })

  const prep = await prepareInitialCommercialVersionForStart(
    { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
    {
      getCurrentVersion: async () => live94067,
      fingerprintVersion: v => fingerprintCommercialVersion(v).value,
      ensureMirrorDocumentSynced: async (_companyId, _card, live) => {
        db.state.mirrorDocs.set(live.physicalId, {
          bsale_id: live.physicalId,
          number: 5706,
          state: 0,
          token: 'tok-5706',
          client_id: 2002,
          net_amount: live.netAmount,
          total_amount: live.totalAmount,
          generation_ts: 200,
        })
        db.state.mirrorDetails.set(
          live.physicalId,
          live.lines.map(l => ({ bsale_id: l.detailId, variant_id: l.variantId, variant_code: l.sku, quantity: l.quantity })),
        )
      },
    },
  )

  const movePrep = db.moveRpc({
    toStatus: 'IN_PREPARATION',
    userId: 'user-1',
    userName: 'Operador 1',
    initialCommercialVersion: prep.initialCommercialVersion,
  })

  assert.equal(movePrep.current_bsale_nv_id, 94067)
  assert.equal(db.state.card.bsale_nv_id, 94064, 'Debe conservar ID histórico 94064')
  assert.equal(db.state.card.current_bsale_nv_id, 94067, 'Debe actualizar current_bsale_nv_id a 94067')
  assert.equal(db.state.commercialVersions[0].historical_bsale_nv_id, 94064)
  assert.equal(db.state.commercialVersions[0].current_bsale_nv_id, 94067)
  assert.equal(db.state.lines.reduce((s, l) => s + l.requested_quantity, 0), 56)

  // Confirmar todas las líneas preparadas (56 unidades) y avanzar a Auditoría
  for (const line of db.state.lines) {
    line.prepared_quantity = line.requested_quantity
    line.line_status = 'CONFIRMED'
  }
  const moveAudit = db.moveRpc({ toStatus: 'IN_AUDIT', userId: 'user-1', userName: 'Operador 1' })
  assert.equal(moveAudit.to_status, 'IN_AUDIT')
})

test('3. NV con cambios de productos o cantidades antes de iniciar materializa la versión vigente', async () => {
  const card = makeCard({ bsale_nv_id: 94064, current_bsale_nv_id: 94064 })
  const live94068 = makeVersion({
    physicalId: 94068,
    historicalBsaleId: 94064,
    lines: [
      { detailId: 301, variantId: 901, sku: 'NEW-SKU', productName: 'Nuevo Producto', quantity: 7, unitNetValue: 1000, lineNetAmount: 7000, lineTaxAmount: 1330, lineGrossAmount: 8330, lineNumber: 1 },
    ],
  })

  const prep = await prepareInitialCommercialVersionForStart(
    { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
    {
      getCurrentVersion: async () => live94068,
      ensureMirrorDocumentSynced: async () => undefined,
      fingerprintVersion: v => fingerprintCommercialVersion(v).value,
    },
  )

  assert.equal(prep.shouldRecordInitialVersion, true)
  assert.equal(prep.initialCommercialVersion.versionSnapshot.physicalId, 94068)
  assert.equal(prep.initialCommercialVersion.versionSnapshot.lines.length, 1)
  assert.equal(prep.initialCommercialVersion.versionSnapshot.lines[0].sku, 'NEW-SKU')
  assert.equal(prep.initialCommercialVersion.versionSnapshot.lines[0].quantity, 7)
})

test('4. NV con nuevo ID físico pero contenido comercial equivalente fija referencia en nuevo ID y avanza a Auditoría', async () => {
  const card = makeCard({ bsale_nv_id: 94064, current_bsale_nv_id: 94064 })
  const lines = [
    { detailId: 401, variantId: 101, sku: 'SKU-1', productName: 'Prod 1', quantity: 4, unitNetValue: 1000, lineNetAmount: 4000, lineTaxAmount: 760, lineGrossAmount: 4760, lineNumber: 1 },
  ]
  const live94069 = makeVersion({ physicalId: 94069, historicalBsaleId: 94064, clientId: 1001, lines })

  const db = createInMemoryPrepDb({
    card,
    bsaleMirrorDocs: [
      { bsale_id: 94064, number: 5706, state: 2, token: 'tok-5706', client_id: 1001, net_amount: 4000, total_amount: 4760, generation_ts: 100 },
      { bsale_id: 94069, number: 5706, state: 0, token: 'tok-5706', client_id: 1001, net_amount: 4000, total_amount: 4760, generation_ts: 200 },
    ],
    bsaleMirrorDetails: [
      [94069, [{ bsale_id: 401, variant_id: 101, variant_code: 'SKU-1', quantity: 4 }]],
    ],
  })

  const prep = await prepareInitialCommercialVersionForStart(
    { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
    {
      getCurrentVersion: async () => live94069,
      ensureMirrorDocumentSynced: async () => undefined,
      fingerprintVersion: v => fingerprintCommercialVersion(v).value,
    },
  )

  db.moveRpc({ toStatus: 'IN_PREPARATION', userId: 'u1', userName: 'Op', initialCommercialVersion: prep.initialCommercialVersion })
  assert.equal(db.state.card.bsale_nv_id, 94064)
  assert.equal(db.state.card.current_bsale_nv_id, 94069)
  assert.equal(db.state.commercialVersions[0].current_bsale_nv_id, 94069)
})

test('5. Bsale no disponible o respuesta incompleta/ambigua bloquea inicio fail-closed', async () => {
  const card = makeCard()

  await assert.rejects(
    () => prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      { getCurrentVersion: async () => { throw new Error('Bsale no disponible (timeout)') } },
    ),
    /Bsale no disponible/,
  )

  await assert.rejects(
    () => prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      {
        getCurrentVersion: async () => makeVersion({ lines: [] }),
        ensureMirrorDocumentSynced: async () => undefined,
      },
    ),
    /no tiene líneas verificables/,
  )

  await assert.rejects(
    () => prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      {
        getCurrentVersion: async () => makeVersion({
          lines: [{ detailId: null, variantId: 1, sku: 'X', productName: 'X', quantity: 2, unitNetValue: 100, lineNetAmount: 200, lineTaxAmount: 38, lineGrossAmount: 238 }],
        }),
        ensureMirrorDocumentSynced: async () => undefined,
      },
    ),
    /sin detailId verificable/,
  )

  await assert.rejects(
    () => prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      {
        getCurrentVersion: async () => {
          const v = makeVersion()
          v.sourceDocument = { ...v.sourceDocument, client: null }
          return v
        },
        ensureMirrorDocumentSynced: async () => undefined,
      },
    ),
    /no tiene cliente verificable/,
  )

  await assert.rejects(
    () => prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      {
        getCurrentVersion: async () => {
          const v = makeVersion()
          v.netAmount = null
          return v
        },
        ensureMirrorDocumentSynced: async () => undefined,
      },
    ),
    /totales comerciales completos/,
  )

  await assert.rejects(
    () => prepareInitialCommercialVersionForStart(
      {
        companyId: 'comp-1',
        card: makeCard({ canonical_bsale_token: null }),
        hasExistingLines: false,
        hasExistingCommercialVersions: false,
      },
    ),
    /identidad canónica verificable/,
  )
})

test('6. Inicio concurrente por dos usuarios: uno gana el lock, el otro falla sin duplicar líneas ni versiones', async () => {
  const card = makeCard({ bsale_nv_id: 94064, current_bsale_nv_id: 94064 })
  const live = makeVersion({ physicalId: 94067, historicalBsaleId: 94064 })
  const db = createInMemoryPrepDb({
    card,
    bsaleMirrorDocs: [{ bsale_id: 94067, number: 5706, state: 0, token: 'tok-5706', client_id: 1001, net_amount: 3500, total_amount: 4165 }],
    bsaleMirrorDetails: [[94067, live.lines.map(l => ({ bsale_id: l.detailId, variant_id: l.variantId, variant_code: l.sku, quantity: l.quantity }))]],
  })

  const [prepA, prepB] = await Promise.all([
    prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      { getCurrentVersion: async () => live, ensureMirrorDocumentSynced: async () => undefined, fingerprintVersion: v => fingerprintCommercialVersion(v).value },
    ),
    prepareInitialCommercialVersionForStart(
      { companyId: 'comp-1', card, hasExistingLines: false, hasExistingCommercialVersions: false },
      { getCurrentVersion: async () => live, ensureMirrorDocumentSynced: async () => undefined, fingerprintVersion: v => fingerprintCommercialVersion(v).value },
    ),
  ])

  const resA = db.moveRpc({ toStatus: 'IN_PREPARATION', userId: 'user-A', userName: 'User A', initialCommercialVersion: prepA.initialCommercialVersion })
  assert.equal(resA.locked_by_user_id, 'user-A')

  assert.throws(
    () => db.moveRpc({ toStatus: 'IN_PREPARATION', userId: 'user-B', userName: 'User B', initialCommercialVersion: prepB.initialCommercialVersion }),
    /ya fue tomada por otro preparador/,
  )

  assert.equal(db.state.lines.length, 2)
  assert.equal(db.state.commercialVersions.length, 1)
  assert.equal(db.state.card.locked_by_user_id, 'user-A')
})

test('7. NV devuelta previamente a Pendientes no llama a Bsale ni sobrescribe trabajo físico o versiones aceptadas', async () => {
  const card = makeCard({ bsale_nv_id: 94064, current_bsale_nv_id: 94067 })
  let bsaleCalled = false

  const prep = await prepareInitialCommercialVersionForStart(
    { companyId: 'comp-1', card, hasExistingLines: true, hasExistingCommercialVersions: true },
    {
      getCurrentVersion: async () => {
        bsaleCalled = true
        return makeVersion({ physicalId: 94067 })
      },
    },
  )

  assert.equal(bsaleCalled, false)
  assert.equal(prep.shouldRecordInitialVersion, false)
  assert.equal(prep.initialCommercialVersion, null)
})

test('8. Contrato UI inicio masivo e impresión y drawer: mueven primero y luego imprimen la versión verificada', () => {
  const panel = readText('src/modules/logistica/preparacion-pedidos/sales-order-preparation-panel.tsx')
  const drawer = readText('src/modules/logistica/preparacion-pedidos/sales-order-drawer.tsx')

  const bulkStart = panel.indexOf('const handleBulkPrint = async')
  const bulkEnd = panel.indexOf('const handleDragStart', bulkStart)
  const bulkBlock = panel.slice(bulkStart, bulkEnd)
  assert.ok(bulkBlock.indexOf('moveCardsToPreparation(targets)') < bulkBlock.indexOf('getSalesOrderPreparationPrintData('))
  assert.ok(bulkBlock.indexOf('getSalesOrderPreparationPrintData(') < bulkBlock.indexOf('generatePreparationOrdersPdf(entries)'))
  assert.match(panel, /current_bsale_nv_id[\s\S]*patch\.nv_bsale_id/)

  const drawerStart = drawer.indexOf('const handlePrintAndPrepare')
  const drawerEnd = drawer.indexOf('return (', drawerStart)
  const drawerBlock = drawer.slice(drawerStart, drawerEnd)
  assert.ok(drawerBlock.indexOf("onTransition(card, 'IN_PREPARATION')") < drawerBlock.indexOf('getSalesOrderPreparationPrintData('))
  assert.ok(drawerBlock.indexOf('getSalesOrderPreparationPrintData(') < drawerBlock.indexOf('generatePreparationOrdersPdf('))
})

test('9. Contrato migración SQL PREP-01 y proveedor Bsale con fallback de catálogo', async () => {
  const migration = readText('supabase/migrations/20261203120000_logistica_prep01_initial_commercial_version.sql')
  assert.match(migration, /DROP FUNCTION IF EXISTS logistica\.move_sales_order_preparation_card\(uuid, uuid, text, text, uuid, text\)/)
  assert.match(migration, /p_initial_commercial_version jsonb DEFAULT NULL/)
  assert.match(migration, /IF v_is_new_start THEN[\s\S]*IF p_initial_commercial_version IS NULL THEN[\s\S]*RAISE EXCEPTION/)
  assert.match(migration, /vw_bsale_sales_order_documents_canonical[\s\S]*v_canonical_current_nv_id IS DISTINCT FROM v_initial_nv_id/)
  assert.match(migration, /d\.client_id = v_initial_client_id/)
  assert.match(migration, /d\.net_amount = \(v_initial_snapshot->>'netAmount'\)::numeric/)
  assert.match(migration, /unit_net_value, line_net_amount, line_tax_amount, line_gross_amount/)
  assert.match(migration, /CREATE OR REPLACE FUNCTION logistica\.accept_sales_order_preparation_commercial_changes/)
  assert.match(migration, /current_bsale_nv_id = \(v_request\.version_snapshot->>'physicalId'\)::bigint/)
  assert.match(migration, /v_latest_fingerprint IS NOT DISTINCT FROM p_expected_fingerprint/)
  const prepInitSrc = readText('src/lib/logistica/preparation-initial-commercial.ts')
  assert.match(prepInitSrc, /runWithBsaleSyncCoordinator/)
  assert.match(prepInitSrc, /lease\.assertActive\(\)/)
  assert.match(migration, /INSERT INTO logistica\.sales_order_preparation_commercial_versions/)
  assert.match(migration, /'kind', 'KEEP'/)
  assert.match(migration, /'preparationLineId', pl\.id::text/)
  assert.match(migration, /'previousRequestedQuantity', NULL/)
  assert.match(migration, /'newRequestedQuantity', pl\.requested_quantity/)
  assert.match(migration, /'preparedQuantity', pl\.prepared_quantity/)
  assert.match(migration, /'quantityDelta', 0/)
  assert.match(migration, /'incidentIds', '\[\]'::jsonb/)
  assert.match(migration, /'conflict', NULL/)
  assert.match(migration, /'current_bsale_nv_id', COALESCE\(v_card\.current_bsale_nv_id, v_card\.bsale_nv_id\)/)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION logistica\.move_sales_order_preparation_card\(uuid, uuid, text, text, uuid, text, jsonb\) TO service_role/)

  const provider = createBsalePreparationCommercialProvider({
    fetchPage: async ({ path: apiPath }) => {
      if (apiPath === '/documents.json') {
        return {
          count: 1,
          items: [{
            id: 94067,
            number: 5706,
            documentTypeId: 23,
            state: 0,
            token: 'tok-5706',
            generationDate: 1700000000,
            netAmount: 1000,
            taxAmount: 190,
            totalAmount: 1190,
          }],
        }
      }
      return {
        count: 1,
        items: [{ id: 201, variantId: 501, variantCode: 'SKU-A', quantity: 2, netUnitValue: 500, netAmount: 1000, taxAmount: 190, totalAmount: 1190 }],
      }
    },
    resolveProductNames: async () => ({ 501: 'Producto Normalizado' }),
  })
  const fetched = await provider.getCurrentVersion(
    { companyId: 'comp-1', cardId: 'card-5706', status: 'PENDING_ROUTE_PREP', canonicalToken: 'tok-5706', historicalBsaleId: 94064, currentBsaleId: 94064, folio: '5706' },
    AbortSignal.timeout(5000),
  )
  assert.equal(fetched.physicalId, 94067)
  assert.equal(fetched.lines[0].productName, 'Producto Normalizado')
  assert.ok(fingerprintCommercialVersion(fetched).value.length > 10)
})
