import { AccessDenied } from '@/components/access-denied'
import { getPreparationBoardV2 } from '@/app/actions/logistica/sales-order-preparation-v2'
import { SalesOrderPreparationV2Panel } from '@/modules/logistica/preparacion-pedidos-v2/sales-order-preparation-v2-panel'

export default async function PreparacionV2Page() {
  const result = await getPreparationBoardV2()

  if (result.status === 'UNAUTHORIZED') {
    return <AccessDenied />
  }

  return (
    <SalesOrderPreparationV2Panel
      initialCards={result.data}
      initialError={result.error}
      initialIsOperatorBodega={result.isOperatorBodega}
      initialIsSuperUsuario={result.isSuperUsuario}
      initialCanManagePreparation={result.canManagePreparation}
      initialCanManageExclusions={result.canManageExclusions}
      initialCanViewExclusions={result.canViewExclusions}
      initialViewerUserId={result.viewer_user_id}
    />
  )
}
