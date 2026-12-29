'use server'

import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { APP_AUTH_EPOCH } from '@/lib/app-version'
import { APP_LAST_ACTIVITY_COOKIE } from '@/lib/session-idle'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

export async function login(formData: FormData) {
  const supabase = await createClient()

  const email = formData.get('email') as string
  const password = formData.get('password') as string

  const { error, data } = await supabase.auth.signInWithPassword({ email, password })

  if (error) {
    const admin = createAdminClient()
    await admin.rpc('log_security_event', {
      p_event_type: 'LOGIN_FAILED',
      p_success: false,
      p_email: email,
    })
    return { error: 'Credenciales inválidas' }
  }

  const admin = createAdminClient()
  await admin.rpc('log_security_event', {
    p_event_type: 'LOGIN_SUCCESS',
    p_success: true,
    p_user_id: data.user.id,
    p_email: email,
  })

  const cookieStore = await cookies()
  cookieStore.set('app_auth_epoch', APP_AUTH_EPOCH, {
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  })
  cookieStore.set(APP_LAST_ACTIVITY_COOKIE, String(Date.now()), {
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  })

  const { data: profile } = await supabase
    .from('users')
    .select('must_change_password')
    .eq('id', data.user.id)
    .maybeSingle()

  if (profile?.must_change_password) {
    redirect('/change-password')
  }

  // Check user's company access
  const coreAdmin = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { db: { schema: 'core' }, auth: { autoRefreshToken: false, persistSession: false } }
  )

  const { data: companies } = await coreAdmin
    .from('user_company_access')
    .select('company_id, is_default')
    .eq('user_id', data.user.id)
    .eq('is_active', true)

  if (!companies || companies.length === 0) {
    redirect('/sin-empresa')
  }

  if (companies.length === 1) {
    // Auto-set active company cookie
    cookieStore.set('active_company_id', companies[0].company_id, {
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
    })
  }

  // If 2+ companies, no cookie set yet — dashboard layout will show CompanySwitcher

  redirect('/dashboard')
}

export async function changePassword(formData: FormData) {
  const supabase = await createClient()

  const password = formData.get('password') as string
  const confirmPassword = formData.get('confirmPassword') as string

  if (password !== confirmPassword) {
    return { error: 'Las contraseñas no coinciden' }
  }

  if (password.length < 6) {
    return { error: 'La contraseña debe tener al menos 6 caracteres' }
  }

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Sesión no encontrada' }

  const { error } = await supabase.auth.updateUser({ password })

  if (error) return { error: error.message }

  const admin = createAdminClient()
  await admin.rpc('log_security_event', {
    p_event_type: 'PASSWORD_CHANGE_FORCED',
    p_success: true,
    p_user_id: user.id,
  })

  const { error: profileError } = await admin.rpc('complete_forced_password_change', {
    p_user_id: user.id,
  })
  if (profileError) return { error: 'No se pudo completar el cambio de contraseña' }

  redirect('/dashboard')
}

export async function changeOwnPassword(formData: FormData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Sesión no encontrada' }

  const readPassword = (name: string) => {
    const value = formData.get(name)
    return typeof value === 'string' ? value : ''
  }

  const currentPassword = readPassword('currentPassword')
  const newPassword = readPassword('newPassword')
  const confirmPassword = readPassword('confirmPassword')

  if (!currentPassword || !newPassword || !confirmPassword) {
    return { error: 'Todos los campos de contraseña son obligatorios' }
  }

  if (newPassword !== confirmPassword) {
    return { error: 'Las contraseñas nuevas no coinciden' }
  }

  if (newPassword.length < 6) {
    return { error: 'La contraseña debe tener al menos 6 caracteres' }
  }

  if (newPassword === currentPassword) {
    return { error: 'La nueva contraseña debe ser diferente a la actual' }
  }

  if (!user.email) return { error: 'No se pudo verificar la identidad de la sesión' }

  const { data: reauthenticated, error: reauthenticationError } = await supabase.auth.signInWithPassword({
    email: user.email,
    password: currentPassword,
  })

  if (reauthenticationError || reauthenticated.user?.id !== user.id) {
    const admin = createAdminClient()
    await admin.rpc('log_security_event', {
      p_event_type: 'PASSWORD_CHANGE_VOLUNTARY_FAILED',
      p_success: false,
      p_user_id: user.id,
      p_email: user.email,
    })
    return { error: 'La contraseña actual no es válida' }
  }

  const { error: updateError } = await supabase.auth.updateUser({ password: newPassword })
  if (updateError) {
    const admin = createAdminClient()
    await admin.rpc('log_security_event', {
      p_event_type: 'PASSWORD_CHANGE_VOLUNTARY_FAILED',
      p_success: false,
      p_user_id: user.id,
      p_email: user.email,
    })
    return { error: 'No se pudo cambiar la contraseña' }
  }

  const admin = createAdminClient()
  await admin.rpc('log_security_event', {
    p_event_type: 'PASSWORD_CHANGE_VOLUNTARY',
    p_success: true,
    p_user_id: user.id,
    p_email: user.email,
  })

  return { success: true }
}

export async function logout(formData?: FormData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (user) {
    const admin = createAdminClient()
    await admin.rpc('log_security_event', {
      p_event_type: 'LOGOUT',
      p_success: true,
      p_user_id: user.id,
    })
  }

  await supabase.auth.signOut()
  const cookieStore = await cookies()
  cookieStore.set(APP_LAST_ACTIVITY_COOKIE, '', {
    path: '/',
    maxAge: 0,
    expires: new Date(0),
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  })

  if (formData) {
    redirect('/login')
  }
}
