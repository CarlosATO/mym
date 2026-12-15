import { Suspense } from 'react'
import { getActiveCompanyId } from '@/app/actions/companies'
import { getSuppliers } from '@/app/actions/adquisiciones/suppliers'
import { getLatestBsaleSyncRun } from '@/app/actions/integraciones/sync'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { ProveedoresWorkspace } from '@/modules/proveedores/components/proveedores-workspace'

export default async function ProveedoresPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const admin = createAdminClient()
  const { data: permissions } = user
    ? await admin.rpc('get_user_permissions', { p_user_id: user.id })
    : { data: [] }
  const permissionCodes = ((permissions ?? []) as { permission_code: string }[]).map((p) => p.permission_code)
  const canViewSales =
    permissionCodes.includes('system.admin') ||
    permissionCodes.includes('module.analisis-comercial.view') ||
    permissionCodes.includes('module.comercial.view')

  const [suppliers, companyId, latestSync] = await Promise.all([
    getSuppliers(),
    user ? getActiveCompanyId(user) : Promise.resolve(null),
    getLatestBsaleSyncRun(),
  ])
  const syncVersion = latestSync?.completed_at ?? latestSync?.id ?? 'none'
  const cacheScope = `${companyId ?? 'none'}|${user?.id ?? 'anon'}|${canViewSales ? 1 : 0}|${syncVersion}`

  return (
    <Suspense fallback={null}>
      <ProveedoresWorkspace initialSuppliers={suppliers} canViewSales={canViewSales} cacheScope={cacheScope} />
    </Suspense>
  )
}
