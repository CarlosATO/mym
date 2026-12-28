import { NextRequest, NextResponse } from 'next/server'
import { createHash, timingSafeEqual } from 'node:crypto'
import { syncBsaleSaleConditions } from '@/lib/integraciones/bsale-sale-conditions-sync'

function isAuthorizedCronRequest(req: NextRequest, secret: string): boolean {
  const matches = (left: string, right: string) => {
    const leftHash = createHash('sha256').update(left).digest()
    const rightHash = createHash('sha256').update(right).digest()
    return timingSafeEqual(leftHash, rightHash)
  }
  const authorization = req.headers.get('authorization') ?? ''
  const headerSecret = req.headers.get('x-cron-secret')
  return matches(authorization, `Bearer ${secret}`)
    || (headerSecret !== null && matches(headerSecret, secret))
}

export async function POST(req: NextRequest) {
  return handleSync(req)
}

export async function GET(req: NextRequest) {
  return handleSync(req)
}

async function handleSync(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret) {
    return NextResponse.json({ error: 'CRON_SECRET not configured' }, { status: 500 })
  }
  if (!isAuthorizedCronRequest(req, secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const companyId = 'd1000000-0000-0000-0000-000000000001'

  try {
    const result = await syncBsaleSaleConditions({
      companyId,
      triggerType: 'SCHEDULED',
      isDryRun: false,
      recordDryRun: true
    })

    return NextResponse.json({
      status: result.status,
      message: result.message || 'Sync execution completed',
      stats: result.stats
    })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
