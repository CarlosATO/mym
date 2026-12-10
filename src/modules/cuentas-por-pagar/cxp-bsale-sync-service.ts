import { createAdminClient } from '@/lib/supabase/admin'
import { composeBsaleProtectedSignal } from '@/lib/integraciones/bsale-sync-coordinator'
import { createSupabaseCxpTributaryReferencePersistence } from '@/lib/integraciones/cxp-tributary-reference-persistence'
import { createBsaleTributaryXmlUrlRecovery, processCxpTributaryDocument } from '@/lib/integraciones/cxp-tributary-reference-sync'
import { runCxpTributaryOperationalJob, type TributaryWork } from '@/lib/integraciones/cxp-tributary-operational-job'
import type {
  BsaleSyncQueueManager,
  BsaleSyncQueuedRequest,
} from '@/lib/integraciones/bsale-sync-queue'
import {
  buildAllBsaleThirdPartyPeriodsSince2026,
  buildRecentBsaleThirdPartyPeriods,
  CAYLO_COMPANY_ID,
  createSupabaseBsaleThirdPartyUpsertBatch,
  formatBsaleThirdPartyPeriodKey,
  selectNextHistoricalPeriodsBlock,
  syncBsaleThirdPartyDocumentsForCaylo,
  type BsaleThirdPartyPeriod,
} from './bsale-third-party-documents-sync'

const AUTO_RECENT_INTERVAL_MS = 60 * 60 * 1000 // 60 minutos
const WEEKLY_HISTORICAL_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000 // 7 días
const STALE_WARNING_THRESHOLD_MS = 2 * 60 * 60 * 1000 // 2 horas
const SCHEDULE_CHECK_THROTTLE_MS = 5 * 60 * 1000 // 5 minutos
const HISTORICAL_BLOCK_SIZE_MONTHS = 2

let lastScheduleCheckAtMs = 0

export interface CxpBsaleSyncStatusSummary {
  lastSuccessfulSyncAt: string | null
  activeStatus: 'RUNNING' | 'PENDING' | null
  lastErrorMessage: string | null
  lastErrorAt: string | null
  isStaleOver2Hours: boolean
}

function parsePeriodsFromPayload(payload: Record<string, unknown> | null | undefined): BsaleThirdPartyPeriod[] | null {
  if (!payload || !Array.isArray(payload.periods)) return null
  const parsed: BsaleThirdPartyPeriod[] = []
  for (const item of payload.periods) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const year = Number(rec.year)
    const month = Number(rec.month)
    if (Number.isInteger(year) && year >= 2026 && Number.isInteger(month) && month >= 1 && month <= 12) {
      parsed.push({ year, month })
    }
  }
  return parsed.length > 0 ? parsed : null
}

export async function getCxpBsaleSyncStatus(
  adminClient?: Pick<ReturnType<typeof createAdminClient>, 'schema'>,
  nowMs: number = Date.now(),
): Promise<CxpBsaleSyncStatusSummary> {
  const admin = adminClient ?? createAdminClient()

  const [{ data: completedRows }, { data: activeRows }, { data: latestFinishedRows }] = await Promise.all([
    admin
      .schema('integraciones')
      .from('bsale_sync_queue')
      .select('completed_at')
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('operation_kind', 'CXP_THIRD_PARTY_DOCUMENTS_SYNC')
      .eq('status', 'COMPLETED')
      .order('completed_at', { ascending: false })
      .limit(1),
    admin
      .schema('integraciones')
      .from('bsale_sync_queue')
      .select('status')
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('operation_kind', 'CXP_THIRD_PARTY_DOCUMENTS_SYNC')
      .in('status', ['RUNNING', 'PENDING'])
      .order('enqueued_at', { ascending: false })
      .limit(1),
    admin
      .schema('integraciones')
      .from('bsale_sync_queue')
      .select('status, last_error_message, completed_at')
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('operation_kind', 'CXP_THIRD_PARTY_DOCUMENTS_SYNC')
      .in('status', ['COMPLETED', 'FAILED'])
      .order('completed_at', { ascending: false })
      .limit(1),
  ])

  const lastSuccessfulSyncAt =
    completedRows && completedRows[0]?.completed_at
      ? String(completedRows[0].completed_at)
      : null

  const rawActiveStatus = activeRows?.[0]?.status
  const activeStatus: 'RUNNING' | 'PENDING' | null =
    rawActiveStatus === 'RUNNING' || rawActiveStatus === 'PENDING'
      ? rawActiveStatus
      : null

  const latestFinished = latestFinishedRows?.[0]
  const lastErrorMessage =
    latestFinished?.status === 'FAILED'
      ? String(latestFinished.last_error_message || 'Error en la última sincronización de Bsale')
      : null
  const lastErrorAt =
    latestFinished?.status === 'FAILED' && latestFinished.completed_at
      ? String(latestFinished.completed_at)
      : null

  const lastSuccessMs = lastSuccessfulSyncAt ? Date.parse(lastSuccessfulSyncAt) : NaN
  const isStaleOver2Hours =
    !Number.isFinite(lastSuccessMs) || nowMs - lastSuccessMs > STALE_WARNING_THRESHOLD_MS

  return {
    lastSuccessfulSyncAt,
    activeStatus,
    lastErrorMessage,
    lastErrorAt,
    isStaleOver2Hours,
  }
}

export async function executeCxpThirdPartyDocumentsSyncJob(
  request: BsaleSyncQueuedRequest,
): Promise<{ syncRunId?: string | null; summary: Record<string, unknown> }> {
  const admin = createAdminClient()
  const periods = parsePeriodsFromPayload(request.payload) ?? buildRecentBsaleThirdPartyPeriods()
  const mode =
    request.payload?.mode === 'HISTORICAL_BLOCK' ? 'HISTORICAL_BLOCK' : 'RECENT'

  const protectedSignal = composeBsaleProtectedSignal({ timeoutMs: 90_000 })
  const summary = await syncBsaleThirdPartyDocumentsForCaylo({
    companyId: request.companyId,
    periods,
    signal: protectedSignal ?? AbortSignal.timeout(90_000),
    upsertBatch: createSupabaseBsaleThirdPartyUpsertBatch(admin),
  })

  if (summary.status !== 'SUCCESS') {
    const firstErr = summary.errors[0]?.message
    throw new Error(
      firstErr ||
        `Sincronización CxP Bsale incompleta (${summary.status}) para períodos ${periods.map(formatBsaleThirdPartyPeriodKey).join(', ')}`,
    )
  }

  // La variable debe habilitarse expresamente; las RPC también comprueban la frontera SQL.
  const tributaryEnabled = process.env.CXP_TRIBUTARY_AUTOMATION_ENABLED === 'true'
  const rpc = async (name: string, parameters: Record<string, unknown>) => {
    const { data, error } = await admin.schema('public').rpc(name, parameters)
    if (error) throw new Error('Error en operación tributaria CxP')
    return data
  }
  const persistence = createSupabaseCxpTributaryReferencePersistence({
    schema: () => ({ rpc: async (name, parameters) => {
      const { data, error } = await admin.schema('public').rpc(name, parameters)
      return { data, error }
    } }),
  })
  const tributary = await runCxpTributaryOperationalJob(request.companyId, tributaryEnabled, {
    claim: async (companyId, limit) => {
      const data = await rpc('cxp_claim_tributary_xml_work', { p_company_id: companyId, p_limit: limit })
      if (!Array.isArray(data)) throw new Error('Respuesta tributaria inválida')
      return data as TributaryWork[]
    },
    process: document => processCxpTributaryDocument(document, {
      enabled: true,
      persistence,
      recoverUrl: createBsaleTributaryXmlUrlRecovery(document.companyId),
      signal: AbortSignal.timeout(20_000),
    }),
    finish: async (work, success, result) => {
      const finished = await rpc('cxp_finish_tributary_xml_work', {
        p_company_id: work.companyId, p_bsale_document_id: work.bsaleDocumentId,
        p_lease_id: work.leaseId, p_success: success, p_result: result,
      })
      if (finished !== true) throw new Error('Reserva tributaria vencida')
    },
    retryPending: async (companyId, limit) => {
      const data = await rpc('cxp_retry_tributary_pending', { p_company_id: companyId, p_limit: limit })
      if (!data || typeof data !== 'object') throw new Error('Respuesta tributaria inválida')
      return data as { attempted: number; failed: number }
    },
  })

  return {
    summary: {
      mode,
      periodsQueried: (summary.periodsQueried ?? periods).map(formatBsaleThirdPartyPeriodKey),
      pagesFetched: summary.pagesFetched,
      eligibleCount: summary.eligibleCount,
      upsertedProcessedCount: summary.upsertedProcessedCount,
      upsertedInsertedCount: summary.upsertedInsertedCount,
      upsertedUpdatedCount: summary.upsertedUpdatedCount,
      companyId: request.companyId,
      requestedBy: request.requestedBy,
      tributary,
    },
  }
}

export async function maybeScheduleCxpThirdPartyDocumentsSync(
  manager: BsaleSyncQueueManager,
  options?: { forceCheck?: boolean; now?: Date },
): Promise<void> {
  const now = options?.now ?? new Date()
  const nowMs = now.getTime()

  if (!options?.forceCheck && nowMs - lastScheduleCheckAtMs < SCHEDULE_CHECK_THROTTLE_MS) {
    return
  }
  lastScheduleCheckAtMs = nowMs

  const admin = createAdminClient()
  const [{ data: recentCompletedRows, error: recentErr }, { data: historicalCompletedRows, error: historicalErr }] = await Promise.all([
    admin
      .schema('integraciones')
      .from('bsale_sync_queue')
      .select('completed_at')
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('operation_kind', 'CXP_THIRD_PARTY_DOCUMENTS_SYNC')
      .eq('resource_key', 'RECENT')
      .eq('status', 'COMPLETED')
      .order('completed_at', { ascending: false })
      .limit(1),
    admin
      .schema('integraciones')
      .from('bsale_sync_queue')
      .select('completed_at, result_summary')
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('operation_kind', 'CXP_THIRD_PARTY_DOCUMENTS_SYNC')
      .eq('resource_key', 'HISTORICAL')
      .eq('status', 'COMPLETED')
      .order('completed_at', { ascending: false })
      .limit(60),
  ])

  if (recentErr || historicalErr) {
    return
  }

  const coveredPeriodKeys = new Set<string>()
  const recentCompletedAt = recentCompletedRows?.[0]?.completed_at
    ? Date.parse(String(recentCompletedRows[0].completed_at))
    : NaN
  const lastRecentCompletedMs: number | null = Number.isFinite(recentCompletedAt)
    ? recentCompletedAt
    : null

  let lastHistoricalCompletedMs: number | null = null
  let lastHistoricalCursor: string | null = null

  for (const row of historicalCompletedRows ?? []) {
    const completedMs = row.completed_at ? Date.parse(String(row.completed_at)) : NaN
    const summary = (row.result_summary ?? {}) as Record<string, unknown>
    const queried = Array.isArray(summary.periodsQueried)
      ? summary.periodsQueried.map(String)
      : []
    for (const k of queried) {
      coveredPeriodKeys.add(k)
    }

    if (Number.isFinite(completedMs)) {
      if (lastHistoricalCompletedMs === null || completedMs > lastHistoricalCompletedMs) {
        lastHistoricalCompletedMs = completedMs
        lastHistoricalCursor = queried.length > 0 ? queried[queried.length - 1] : null
      }
    }
  }

  // 1. Automática cada 60 minutos: mes actual y anterior
  if (
    lastRecentCompletedMs === null ||
    nowMs - lastRecentCompletedMs >= AUTO_RECENT_INTERVAL_MS
  ) {
    await manager.enqueue({
      companyId: CAYLO_COMPANY_ID,
      operationKind: 'CXP_THIRD_PARTY_DOCUMENTS_SYNC',
      resourceKey: 'RECENT',
      priority: 'LOW',
      triggerType: 'SCHEDULED',
      payload: {
        mode: 'RECENT',
        periods: buildRecentBsaleThirdPartyPeriods(now),
      },
    })
  }

  // 2. Recuperación inicial + histórica semanal en bloques acotados (2 meses por corrida)
  const allPeriods = buildAllBsaleThirdPartyPeriodsSince2026(now)
  const historicalPlan = selectNextHistoricalPeriodsBlock({
    allPeriods,
    coveredPeriodKeys,
    blockSize: HISTORICAL_BLOCK_SIZE_MONTHS,
    cursorAfterKey: lastHistoricalCursor,
  })

  if (
    historicalPlan.periods.length > 0 &&
    (historicalPlan.isInitialRecovery ||
      lastHistoricalCompletedMs === null ||
      nowMs - lastHistoricalCompletedMs >= WEEKLY_HISTORICAL_INTERVAL_MS)
  ) {
    await manager.enqueue({
      companyId: CAYLO_COMPANY_ID,
      operationKind: 'CXP_THIRD_PARTY_DOCUMENTS_SYNC',
      resourceKey: 'HISTORICAL',
      priority: 'LOW',
      triggerType: 'SCHEDULED',
      payload: {
        mode: 'HISTORICAL_BLOCK',
        isInitialRecovery: historicalPlan.isInitialRecovery,
        periods: historicalPlan.periods,
      },
    })
  }
}

export async function enqueueManualCxpThirdPartySync(params: {
  manager: BsaleSyncQueueManager
  userId: string
  now?: Date
}) {
  const result = await params.manager.enqueue({
    companyId: CAYLO_COMPANY_ID,
    operationKind: 'CXP_THIRD_PARTY_DOCUMENTS_SYNC',
    resourceKey: 'RECENT',
    priority: 'LOW',
    triggerType: 'MANUAL',
    requestedBy: params.userId,
    payload: {
      mode: 'RECENT',
      periods: buildRecentBsaleThirdPartyPeriods(params.now),
    },
  })
  params.manager.triggerBackgroundDrain()
  return result
}

export function resetCxpScheduleThrottleForTests() {
  lastScheduleCheckAtMs = 0
}
