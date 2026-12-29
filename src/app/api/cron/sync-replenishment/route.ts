import { NextResponse } from 'next/server'
import { ensureBsaleSyncQueueRuntimeRegistered } from '@/lib/integraciones/bsale-sync-queue-runtime'

const CRON_SECRET = process.env.CRON_SECRET

export async function POST(request: Request) {
  // Fail closed if no secret is configured
  if (!CRON_SECRET) {
    return NextResponse.json({ success: false, error: 'CRON_SECRET is not configured on the server' }, { status: 500 })
  }

  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
  }

  // Fixed company_id for MYM (whitelist approach, not accepting arbitrary IDs from body)
  const companyId = 'd1000000-0000-0000-0000-000000000001'

  try {
    const manager = ensureBsaleSyncQueueRuntimeRegistered()
    const queued = await manager.enqueue({
      companyId,
      operationKind: 'REPLENISHMENT_SYNC',
      lockName: 'bsale_replenishment_sync',
      triggerType: 'SCHEDULED',
      ttlSeconds: 60 * 60,
      payload: {},
    })
    return NextResponse.json({
      success: true,
      accepted: true,
      queued: queued.enqueued,
      jobId: queued.requestId,
      requestId: queued.requestId,
      status: queued.status,
      deduplicated: queued.deduplicated,
      alreadyRunning: queued.alreadyRunning ?? false,
      availableAt: queued.availableAt,
    }, { status: 202 })
  } catch (error: unknown) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }, { status: 500 })
  }
}
