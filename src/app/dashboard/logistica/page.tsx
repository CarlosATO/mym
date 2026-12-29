import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { AccessDenied } from '@/components/access-denied'
import { getEffectiveRoleForActiveCompany } from '@/app/actions/logistica/authorization'

export default async function LogisticaPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const admin = createAdminClient()
  const { data: permissions } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  const perms: string[] = (permissions ?? []).map((p: { permission_code: string }) => p.permission_code)

  const hasView = perms.includes('module.logistica.view') || perms.includes('system.admin')
  if (!hasView) return <AccessDenied />

  const params = await searchParams
  const tab = typeof params.tab === 'string' ? params.tab : undefined
  const action = typeof params.action === 'string' ? params.action : undefined
  const isRootLanding = !tab && !action
  const isLegacyPreparationQuery = tab === 'preparacion_pedidos' || action === 'preparacion_pedidos'
  if (isRootLanding || isLegacyPreparationQuery) {
    const canAccessPreparation = perms.includes('logistica.preparation.manage')
      || (await getEffectiveRoleForActiveCompany()) === 'OPERADOR_BODEGA'
    if (canAccessPreparation) redirect('/dashboard/logistica/preparacion-v2')
  }

  return <></>
}
