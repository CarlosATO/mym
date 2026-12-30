import { AccessDenied } from '@/components/access-denied'
import { getActiveCompanyId } from '@/app/actions/companies'
import { canAccessBank } from '@/app/actions/cuentas-por-pagar/banco'
import { createClient } from '@/lib/supabase/server'
import { BancoWorkspace } from '@/modules/cuentas-por-pagar/banco/banco-workspace'

export default async function BancoPage() {
  const allowed = await canAccessBank()
  if (!allowed) {
    return <AccessDenied />
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  const companyId = user ? await getActiveCompanyId(user) : null
  const cacheScope = `${companyId ?? 'no-company'}::${user?.id ?? 'anon'}`

  return <BancoWorkspace cacheScope={cacheScope} />
}
