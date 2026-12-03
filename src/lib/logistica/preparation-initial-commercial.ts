import type { PreparationDetectionCardIdentity } from './preparation-commercial-detector'
import type { PreparationCommercialVersion } from './preparation-commercial-version'
import type { BsaleDocumentPayload } from '../integraciones/bsale-document-hydration'

export type InitialPreparationCardRecord = {
  id: string
  company_id: string
  status: string
  bsale_nv_id: number
  bsale_nv_folio: string | null
  canonical_bsale_token: string | null
  current_bsale_nv_id: number | null
}

export type InitialCommercialVersionPayload = {
  fingerprint: string
  clientId: number | null
  versionSnapshot: PreparationCommercialVersion
}

export type PrepareInitialCommercialVersionResult =
  | { shouldRecordInitialVersion: false; initialCommercialVersion: null }
  | { shouldRecordInitialVersion: true; initialCommercialVersion: InitialCommercialVersionPayload }

export type PrepareInitialCommercialVersionDeps = {
  getCurrentVersion?: (
    identity: PreparationDetectionCardIdentity,
    signal: AbortSignal,
  ) => Promise<PreparationCommercialVersion>
  ensureMirrorDocumentSynced?: (
    companyId: string,
    card: InitialPreparationCardRecord,
    liveVersion: PreparationCommercialVersion,
  ) => Promise<void>
  fingerprintVersion?: (version: PreparationCommercialVersion) => string
}

function finiteNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function sanitizeVersionSnapshot(version: PreparationCommercialVersion): PreparationCommercialVersion {
  return {
    identity: {
      canonicalToken: version.identity.canonicalToken,
      historicalBsaleId: version.identity.historicalBsaleId,
      currentBsaleId: version.identity.currentBsaleId,
      folio: version.identity.folio ?? null,
    },
    physicalId: version.physicalId,
    generationDate: version.generationDate ?? null,
    emissionDate: version.emissionDate ?? null,
    lines: version.lines,
    netAmount: version.netAmount ?? null,
    taxAmount: version.taxAmount ?? null,
    totalAmount: version.totalAmount ?? null,
    ...(version.currency ? { currency: version.currency } : {}),
  }
}

function extractClientId(live: PreparationCommercialVersion): number | null {
  const srcDoc = live.sourceDocument as BsaleDocumentPayload | undefined
  if (!srcDoc) return null
  return finiteNumber(srcDoc.client?.id ?? srcDoc.clientId)
}

function validateLiveVersionForStart(
  card: InitialPreparationCardRecord,
  live: PreparationCommercialVersion,
): number {
  const canonicalToken = card.canonical_bsale_token?.trim() || ''
  const folio = card.bsale_nv_folio?.trim() || ''

  if (!Number.isSafeInteger(live.physicalId) || live.physicalId <= 0) {
    throw new Error('La Nota de Venta vigente en Bsale tiene un identificador físico inválido.')
  }
  if (live.identity.canonicalToken !== canonicalToken) {
    throw new Error('La identidad canónica de Bsale no coincide con la Nota de Venta.')
  }
  if (live.identity.currentBsaleId !== live.physicalId) {
    throw new Error('La versión vigente de Bsale tiene una identidad física inconsistente.')
  }
  if (live.identity.folio != null && String(live.identity.folio).trim() !== folio) {
    throw new Error('El folio devuelto por Bsale no coincide con la Nota de Venta.')
  }
  const clientId = extractClientId(live)
  if (clientId == null || !Number.isSafeInteger(clientId) || clientId <= 0) {
    throw new Error('La Nota de Venta vigente en Bsale no tiene cliente verificable.')
  }
  if (
    finiteNumber(live.netAmount) == null
    || finiteNumber(live.taxAmount) == null
    || finiteNumber(live.totalAmount) == null
  ) {
    throw new Error('La Nota de Venta vigente en Bsale no tiene totales comerciales completos.')
  }
  if (!Array.isArray(live.lines) || live.lines.length === 0) {
    throw new Error('La Nota de Venta vigente en Bsale no tiene líneas verificables para iniciar preparación.')
  }

  for (const line of live.lines) {
    if (!Number.isSafeInteger(line.detailId) || (line.detailId ?? 0) <= 0) {
      throw new Error('La Nota de Venta vigente en Bsale contiene líneas sin detailId verificable.')
    }
    if (!Number.isFinite(line.quantity) || line.quantity <= 0) {
      throw new Error('La Nota de Venta vigente en Bsale contiene líneas con cantidad inválida.')
    }
    if (
      finiteNumber(line.unitNetValue) == null
      || finiteNumber(line.lineNetAmount) == null
      || finiteNumber(line.lineTaxAmount) == null
      || finiteNumber(line.lineGrossAmount) == null
    ) {
      throw new Error('La Nota de Venta vigente en Bsale contiene líneas sin valores o impuestos verificables.')
    }
  }

  return clientId
}

function mirrorDocumentMatchesLive(
  card: InitialPreparationCardRecord,
  live: PreparationCommercialVersion,
  mirrorDoc: {
    bsale_id: number
    number: number | null
    state: number | null
    client_id: number | null
    office_id: number | null
    net_amount: number | null
    tax_amount: number | null
    total_amount: number | null
    exempt_amount: number | null
    raw_json: Record<string, unknown> | null
  } | null,
  mirrorDetails: Array<{
    bsale_id: number
    variant_id: number | null
    variant_code: string | null
    quantity: number | null
    net_unit_value: number | null
    net_amount: number | null
    tax_amount: number | null
    total_amount: number | null
  }>,
): boolean {
  if (!mirrorDoc) return false
  if (Number(mirrorDoc.bsale_id) !== live.physicalId) return false
  if (Number(mirrorDoc.state) !== 0) return false
  if (String(mirrorDoc.number ?? '').trim() !== String(card.bsale_nv_folio ?? '').trim()) return false

  const mirrorToken = String(mirrorDoc.raw_json?.token ?? '').trim()
  if (mirrorToken !== String(card.canonical_bsale_token ?? '').trim()) return false

  const liveClientId = extractClientId(live)
  if (liveClientId == null || finiteNumber(mirrorDoc.client_id) !== liveClientId) return false

  const srcDoc = live.sourceDocument as BsaleDocumentPayload | undefined
  if (srcDoc) {
    const liveOfficeId = finiteNumber(srcDoc.office?.id ?? srcDoc.officeId)
    const liveExemptAmount = finiteNumber(srcDoc.exemptAmount)
    if (liveOfficeId != null && finiteNumber(mirrorDoc.office_id) !== liveOfficeId) return false
    if (liveExemptAmount != null && finiteNumber(mirrorDoc.exempt_amount) !== liveExemptAmount) return false
  }
  if (finiteNumber(mirrorDoc.net_amount) !== finiteNumber(live.netAmount)) return false
  if (finiteNumber(mirrorDoc.tax_amount) !== finiteNumber(live.taxAmount)) return false
  if (finiteNumber(mirrorDoc.total_amount) !== finiteNumber(live.totalAmount)) return false

  if (mirrorDetails.length !== live.lines.length) return false
  const byDetailId = new Map(mirrorDetails.map(d => [Number(d.bsale_id), d]))
  for (const line of live.lines) {
    const mirrorDetail = byDetailId.get(Number(line.detailId))
    if (!mirrorDetail) return false
    if ((line.variantId ?? null) !== (mirrorDetail.variant_id == null ? null : Number(mirrorDetail.variant_id))) {
      return false
    }
    const lineSku = (line.sku ?? '').trim().toUpperCase() || null
    const mirrorSku = (mirrorDetail.variant_code ?? '').trim().toUpperCase() || null
    if (lineSku !== mirrorSku) return false
    if (Number(mirrorDetail.quantity) !== line.quantity) return false
    if (finiteNumber(mirrorDetail.net_unit_value) !== finiteNumber(line.unitNetValue)) return false
    if (finiteNumber(mirrorDetail.net_amount) !== finiteNumber(line.lineNetAmount)) return false
    if (finiteNumber(mirrorDetail.tax_amount) !== finiteNumber(line.lineTaxAmount)) return false
    if (finiteNumber(mirrorDetail.total_amount) !== finiteNumber(line.lineGrossAmount)) return false
  }

  return true
}

function hasCompleteSourceDocument(live: PreparationCommercialVersion): boolean {
  const srcDoc = live.sourceDocument as BsaleDocumentPayload | undefined
  if (!srcDoc || !Array.isArray(live.sourceDetails)) return false
  if (Number(srcDoc.id) !== live.physicalId) return false
  if (finiteNumber(srcDoc.number) == null || finiteNumber(srcDoc.state) == null) return false
  if (finiteNumber(srcDoc.client?.id ?? srcDoc.clientId) == null) return false
  if (live.sourceDetails.length !== live.lines.length) return false
  return true
}

export async function defaultEnsureMirrorDocumentSynced(
  companyId: string,
  card: InitialPreparationCardRecord,
  live: PreparationCommercialVersion,
): Promise<void> {
  const [
    { createAdminClient },
    { hydrateBsaleDocumentsById, mapBsaleDocument, mapBsaleDocumentDetails },
    { runWithBsaleSyncCoordinator },
  ] = await Promise.all([
    import('../supabase/admin'),
    import('../integraciones/bsale-document-hydration'),
    import('../integraciones/bsale-sync-coordinator'),
  ])
  const admin = createAdminClient()

  const readMirror = async () => {
    const [{ data: mirrorDoc, error: docErr }, { data: mirrorDetails, error: detErr }] = await Promise.all([
      admin.schema('integraciones')
        .from('bsale_documents')
        .select('bsale_id, number, state, client_id, office_id, net_amount, tax_amount, total_amount, exempt_amount, raw_json')
        .eq('company_id', companyId)
        .eq('bsale_id', live.physicalId)
        .maybeSingle(),
      admin.schema('integraciones')
        .from('bsale_document_details')
        .select('bsale_id, variant_id, variant_code, quantity, net_unit_value, net_amount, tax_amount, total_amount')
        .eq('company_id', companyId)
        .eq('bsale_document_id', live.physicalId),
    ])

    if (docErr) {
      throw new Error(`No se pudo consultar el espejo local de Bsale: ${docErr.message}`)
    }
    if (detErr) {
      throw new Error(`No se pudo consultar los detalles del espejo local de Bsale: ${detErr.message}`)
    }

    return {
      mirrorDoc: mirrorDoc as Parameters<typeof mirrorDocumentMatchesLive>[2],
      mirrorDetails: (mirrorDetails ?? []) as Parameters<typeof mirrorDocumentMatchesLive>[3],
    }
  }

  const initialMirror = await readMirror()
  if (mirrorDocumentMatchesLive(card, live, initialMirror.mirrorDoc, initialMirror.mirrorDetails)) {
    return
  }

  const coordResult = await runWithBsaleSyncCoordinator({
    companyId,
    operationKind: 'CARD_SYNC',
    lockName: 'bsale_operational_prep_sync',
    resourceKey: card.id,
    triggerType: 'MANUAL',
    waitPolicy: 'FAIL_FAST',
    metadata: { source: 'PREP_01_INITIAL_START', cardId: card.id, nvBsaleId: live.physicalId },
    execute: async (lease) => {
      lease.assertActive()
      const currentMirror = await readMirror()
      if (mirrorDocumentMatchesLive(card, live, currentMirror.mirrorDoc, currentMirror.mirrorDetails)) {
        return
      }

      const { data: runData, error: runError } = await admin.schema('integraciones')
        .from('bsale_sync_runs')
        .insert({
          company_id: companyId,
          status: 'STARTED',
          trigger: 'MANUAL',
        })
        .select('id')
        .single()

      if (runError || !runData) {
        throw new Error(runError?.message ?? 'No se pudo iniciar la actualización del espejo local de Bsale.')
      }
      const runId = String(runData.id)

      try {
        lease.assertActive()
        let documentPayload: BsaleDocumentPayload
        let detailPayloads: Array<Record<string, unknown>>

        if (hasCompleteSourceDocument(live)) {
          documentPayload = live.sourceDocument as BsaleDocumentPayload
          detailPayloads = live.sourceDetails as Array<Record<string, unknown>>
        } else {
          const hydrated = await hydrateBsaleDocumentsById(admin, companyId, [live.physicalId], null, undefined, false)
          const first = hydrated[0]
          if (!first || Number(first.document.id) !== live.physicalId || first.details.length !== live.lines.length) {
            throw new Error('La lectura de la Nota de Venta vigente desde Bsale quedó incompleta.')
          }
          documentPayload = first.document
          detailPayloads = first.details
        }

        lease.assertActive()
        const documentSnapshot = mapBsaleDocument(companyId, runId, documentPayload) as Record<string, unknown>
        const detailSnapshots = mapBsaleDocumentDetails(companyId, runId, live.physicalId, detailPayloads) as Array<Record<string, unknown>>

        const { data: replacement, error: replaceError } = await admin.schema('integraciones').rpc('replace_bsale_document_snapshot_v1', {
          p_company_id: companyId,
          p_run_id: runId,
          p_document: documentSnapshot,
          p_details: detailSnapshots,
        })

        if (replaceError) {
          throw new Error(`No se pudo actualizar el espejo local de Bsale: ${replaceError.message}`)
        }
        const repObj = (replacement ?? {}) as Record<string, unknown>
        if (Number(repObj.document_id) !== live.physicalId) {
          throw new Error('La actualización del espejo local de Bsale no quedó consistente.')
        }

        await admin.schema('integraciones')
          .from('bsale_sync_runs')
          .update({
            status: 'COMPLETED',
            completed_at: new Date().toISOString(),
            documents_count: 1,
            document_details_count: detailSnapshots.length,
          })
          .eq('id', runId)
      } catch (error) {
        await admin.schema('integraciones')
          .from('bsale_sync_runs')
          .update({
            status: 'FAILED',
            completed_at: new Date().toISOString(),
            error_message: error instanceof Error ? error.message : String(error),
          })
          .eq('id', runId)
        throw error
      }
    },
  })

  if (!coordResult.ok) {
    throw new Error(coordResult.error || 'Sincronización Bsale en curso; reintenta iniciar la preparación en unos segundos.')
  }
}

export async function prepareInitialCommercialVersionForStart(
  params: {
    companyId: string
    card: InitialPreparationCardRecord
    hasExistingLines: boolean
    hasExistingCommercialVersions: boolean
  },
  deps: PrepareInitialCommercialVersionDeps = {},
): Promise<PrepareInitialCommercialVersionResult> {
  const { companyId, card, hasExistingLines, hasExistingCommercialVersions } = params

  // Solo un inicio nuevo desde Pendientes sin líneas ni versiones previas
  // verifica Bsale y fija la versión comercial inicial. Si la tarjeta fue
  // devuelta previamente a Pendientes, se preserva su trabajo físico y su historial.
  if (card.status !== 'PENDING_ROUTE_PREP' || hasExistingLines || hasExistingCommercialVersions) {
    return { shouldRecordInitialVersion: false, initialCommercialVersion: null }
  }

  const canonicalToken = card.canonical_bsale_token?.trim() || ''
  const folio = card.bsale_nv_folio?.trim() || ''
  if (!canonicalToken || !folio) {
    throw new Error('No se puede iniciar la preparación: la Nota de Venta no tiene identidad canónica verificable en Bsale.')
  }

  const getCurrentVersion = deps.getCurrentVersion
    ?? (async (identity, signal) => {
      const { createBsalePreparationCommercialProvider } = await import('./preparation-commercial-bsale-provider')
      return createBsalePreparationCommercialProvider().getCurrentVersion(identity, signal)
    })
  const ensureMirrorDocumentSynced = deps.ensureMirrorDocumentSynced ?? defaultEnsureMirrorDocumentSynced
  const fingerprintVersion = deps.fingerprintVersion
    ?? (async (version: PreparationCommercialVersion) => {
      const { fingerprintCommercialVersion } = await import('./preparation-commercial-version')
      return fingerprintCommercialVersion(version).value
    })

  const live = await getCurrentVersion(
    {
      companyId,
      cardId: card.id,
      status: card.status,
      canonicalToken,
      historicalBsaleId: card.bsale_nv_id,
      currentBsaleId: card.current_bsale_nv_id,
      folio,
    },
    AbortSignal.timeout(30_000),
  )

  const clientId = validateLiveVersionForStart(card, live)
  await ensureMirrorDocumentSynced(companyId, card, live)

  const versionSnapshot = sanitizeVersionSnapshot(live)
  const fingerprint = await fingerprintVersion(versionSnapshot)

  return {
    shouldRecordInitialVersion: true,
    initialCommercialVersion: {
      fingerprint,
      clientId,
      versionSnapshot,
    },
  }
}
