import { PurchaseOrdersPanel } from '@/modules/adquisiciones/ordenes-compra/purchase-orders-panel'

interface PageProps {
  searchParams: Promise<{ poId?: string | string[] | undefined; prepare?: string | string[] | undefined; action?: string | string[] | undefined }>
}

export default async function OrdenesCompraPage({ searchParams }: PageProps) {
  const params = await searchParams
  const poId = typeof params.poId === 'string' ? params.poId : undefined
  const prepareReplenishment = params.prepare === 'replenishment'
  const rawAction = typeof params.action === 'string' ? params.action : null
  const initialAction = rawAction === 'nueva' || rawAction === 'desde_archivo' ? rawAction : null

  return <PurchaseOrdersPanel initialOpenPoId={poId} prepareReplenishment={prepareReplenishment} initialAction={initialAction} />
}
