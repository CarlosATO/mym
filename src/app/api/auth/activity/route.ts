import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import {
  APP_LAST_ACTIVITY_COOKIE,
  isActivityCookieExpired,
} from '@/lib/session-idle'

export const dynamic = 'force-dynamic'

const ACTIVITY_COOKIE_OPTIONS = {
  path: '/',
  maxAge: 60 * 60 * 24 * 30,
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
}

export async function POST() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  const cookieStore = await cookies()
  const now = Date.now()
  const currentActivity = cookieStore.get(APP_LAST_ACTIVITY_COOKIE)?.value

  if (isActivityCookieExpired(currentActivity, now)) {
    cookieStore.set(APP_LAST_ACTIVITY_COOKIE, '', {
      ...ACTIVITY_COOKIE_OPTIONS,
      maxAge: 0,
      expires: new Date(0),
    })
    return NextResponse.json(
      { reason: 'idle' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  const lastActivityAt = String(now)
  cookieStore.set(APP_LAST_ACTIVITY_COOKIE, lastActivityAt, ACTIVITY_COOKIE_OPTIONS)

  return NextResponse.json(
    { ok: true, lastActivityAt: now },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
