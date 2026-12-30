import { KNOWN_COMPANY_IDS } from '@/lib/bsale/company-config'
import { createAdminClient } from '@/lib/supabase/admin'
import type { BsaleSyncQueueManager } from '@/lib/integraciones/bsale-sync-queue'

const AUTO_REPLENISHMENT_INTERVAL_MS = 60 * 60 * 1000 // 60 minutos
const SCHEDULE_CHECK_THROTTLE_MS = 5 * 60 * 1000 // 5 minutos

let lastScheduleCheckAtMs = 0

/**
 * Auto-encola REPLENISHMENT_SYNC cada 60 minutos usando el mismo patrón que
 * CXP_THIRD_PARTY_DOCUMENTS_SYNC:
 * - no encola si ya existe un job PENDING o RUNNING;
 * - evita duplicar si la última ejecución COMPLETED fue hace menos de 60 minutos;
 * - manager.enqueue conserva la deduplicación atómica de la cola (PENDING,
 *   RUNNING, lock vigente y dedupe_key), por lo que una corrida del workflow
 *   como respaldo no genera una segunda ejecución.
 */
export async function maybeScheduleReplenishmentBsaleSync(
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
  const { data: activeRows, error: activeError } = await admin
    .schema('integraciones')
    .from('bsale_sync_queue')
    .select('status')
    .eq('company_id', KNOWN_COMPANY_IDS.CAYLO)
    .eq('operation_kind', 'REPLENISHMENT_SYNC')
    .in('status', ['PENDING', 'RUNNING'])
    .limit(1)

  if (activeError || (activeRows?.length ?? 0) > 0) {
    return
  }

  const { data: completedRows, error } = await admin
    .schema('integraciones')
    .from('bsale_sync_queue')
    .select('completed_at')
    .eq('company_id', KNOWN_COMPANY_IDS.CAYLO)
    .eq('operation_kind', 'REPLENISHMENT_SYNC')
    .eq('status', 'COMPLETED')
    .order('completed_at', { ascending: false })
    .limit(1)

  if (error) {
    return
  }

  const lastCompletedAt = completedRows?.[0]?.completed_at
    ? Date.parse(String(completedRows[0].completed_at))
    : NaN
  const lastCompletedMs = Number.isFinite(lastCompletedAt) ? lastCompletedAt : null

  if (
    lastCompletedMs !== null &&
    nowMs - lastCompletedMs < AUTO_REPLENISHMENT_INTERVAL_MS
  ) {
    return
  }

  await manager.enqueue({
    companyId: KNOWN_COMPANY_IDS.CAYLO,
    operationKind: 'REPLENISHMENT_SYNC',
    lockName: 'bsale_replenishment_sync',
    priority: 'LOW',
    triggerType: 'SCHEDULED',
    ttlSeconds: 60 * 60,
    payload: {},
  })
}

export function resetReplenishmentScheduleThrottleForTests() {
  lastScheduleCheckAtMs = 0
}
