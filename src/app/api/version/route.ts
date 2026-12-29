import { NextResponse } from 'next/server'
import {
  APP_AUTH_EPOCH,
  APP_BUILD_ID,
  APP_BUILD_TIME,
  APP_VERSION,
} from '@/lib/app-version'

export const dynamic = 'force-dynamic'

export async function GET() {
  return NextResponse.json(
    {
      version: APP_VERSION,
      buildId: APP_BUILD_ID,
      builtAt: APP_BUILD_TIME,
      authEpoch: APP_AUTH_EPOCH,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      },
    }
  )
}
