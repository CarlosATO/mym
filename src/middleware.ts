import { type NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { APP_AUTH_EPOCH } from '@/lib/app-version'
import { APP_LAST_ACTIVITY_COOKIE, isActivityCookieExpired } from '@/lib/session-idle'

const publicRoutes = ['/login', '/change-password']

function isDashboardHtmlRequest(request: NextRequest, path: string) {
  if (request.method !== 'GET') return false
  if (path !== '/dashboard' && !path.startsWith('/dashboard/')) return false
  if (request.headers.get('next-action')) return false
  if (request.headers.get('rsc')) return false
  if (request.headers.get('next-router-prefetch')) return false
  return true
}

const cronRoutes = [
  '/api/integraciones/bsale/clients/sync',
  '/api/integraciones/bsale/product-types/sync',
  '/api/integraciones/bsale/products/sync',
  '/api/cron/sync-replenishment',
  '/api/cron/bsale-receptions',
  '/api/cron/warehouse-incremental',
  '/api/cron/warehouse-operational',
  '/api/cron/receivables-snapshot',
  '/api/cron/collection-payment-worker',
  '/api/cron/bsale-sync-worker'
]

export async function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname

  if (path === '/dev/logistica/invoice-flow-preview' || path === '/api/version') {
    return NextResponse.next()
  }

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      db: { schema: 'portal' },
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) => supabaseResponse.cookies.set(name, value, options))
        },
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    if (publicRoutes.includes(path) || path === '/' || cronRoutes.includes(path)) {
      return supabaseResponse
    }
    if (path.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    return NextResponse.redirect(new URL('/login', request.url))
  }

  const isDashboardHtml = isDashboardHtmlRequest(request, path)

  if (
    isDashboardHtml &&
    request.cookies.get('app_auth_epoch')?.value !== APP_AUTH_EPOCH
  ) {
    const redirectResponse = NextResponse.redirect(new URL('/login?reason=updated', request.url))
    for (const cookie of request.cookies.getAll()) {
      if (!cookie.name.startsWith('sb-')) continue
      redirectResponse.cookies.set(cookie.name, '', {
        path: '/',
        maxAge: 0,
        expires: new Date(0),
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
      })
    }
    return redirectResponse
  }

  if (
    isDashboardHtml &&
    isActivityCookieExpired(
      request.cookies.get(APP_LAST_ACTIVITY_COOKIE)?.value,
      Date.now()
    )
  ) {
    const redirectResponse = NextResponse.redirect(new URL('/login?reason=idle', request.url))
    const cookiesToClear = new Set<string>([APP_LAST_ACTIVITY_COOKIE])
    for (const cookie of request.cookies.getAll()) {
      if (cookie.name.startsWith('sb-')) cookiesToClear.add(cookie.name)
    }
    for (const cookieName of cookiesToClear) {
      redirectResponse.cookies.set(cookieName, '', {
        path: '/',
        maxAge: 0,
        expires: new Date(0),
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
      })
    }
    return redirectResponse
  }

  if (path === '/' || path === '/login') {
    return NextResponse.redirect(new URL('/dashboard', request.url))
  }

  if (publicRoutes.includes(path)) {
    return supabaseResponse
  }

  const { data: profile } = await supabase
    .from('users')
    .select('must_change_password')
    .eq('id', user.id)
    .maybeSingle()

  if (profile?.must_change_password) {
    return NextResponse.redirect(new URL('/change-password', request.url))
  }

  return supabaseResponse
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
}
