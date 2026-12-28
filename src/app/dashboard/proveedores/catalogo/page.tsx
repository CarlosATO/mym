import { AccessDenied } from '@/components/access-denied'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { CatalogPanel } from '@/modules/adquisiciones/catalogo/catalog-panel'

export default async function ProveedoresCatalogoPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return <AccessDenied />

  const admin = createAdminClient()
  const { data: permissions } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  const permissionCodes: string[] = (permissions ?? []).map(
    (permission: { permission_code: string }) => permission.permission_code,
  )
  if (!permissionCodes.includes('adquisiciones.products.view') && !permissionCodes.includes('system.admin')) {
    return <AccessDenied />
  }

  return <CatalogPanel />
}
