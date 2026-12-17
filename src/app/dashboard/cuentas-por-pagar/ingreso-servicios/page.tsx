import { AccessDenied } from '@/components/access-denied'
import { getActiveCompanyId } from '@/app/actions/companies'
import { createClient } from '@/lib/supabase/server'
import { DirectExpenseEntryForm } from '@/modules/cuentas-por-pagar/service-invoice-form'

export default async function IngresoServiciosPage() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (
    !user ||
    (await getActiveCompanyId(user)) !== 'd1000000-0000-0000-0000-000000000001'
  ) {
    return <AccessDenied />
  }

  return <DirectExpenseEntryForm variant="page" />
}
