import { FileText } from 'lucide-react'
import type { ModuleNavigation, NavigationLocation } from '@/components/layout/module-shell-types'

const basePath = '/dashboard/cuentas-por-pagar'
const servicesPath = `${basePath}/ingreso-servicios`

export const cuentasPorPagarNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'operacion',
      label: 'Operación',
      items: [
        {
          id: 'bandeja-facturas',
          label: 'Bandeja de facturas',
          icon: FileText,
          target: { href: basePath },
          active: ({ pathname }: NavigationLocation) =>
            pathname === basePath || pathname.startsWith(`${basePath}/`),
          subPanelTitle: 'Bandeja de facturas',
          subItems: [
            {
              id: 'bandeja-facturas-inbox',
              label: 'Bandeja de facturas',
              target: { href: basePath },
              active: ({ pathname }: NavigationLocation) => pathname === basePath,
            },
            {
              id: 'ingreso-gastos',
              label: 'Ingreso de gastos',
              target: { href: servicesPath },
              active: ({ pathname }: NavigationLocation) =>
                pathname === servicesPath || pathname.startsWith(`${servicesPath}/`),
            },
          ],
        },
      ],
    },
  ],
}

export function getCuentasPorPagarBreadcrumb({ pathname }: NavigationLocation) {
  if (pathname.startsWith(servicesPath)) {
    return ['Cuentas por Pagar', 'Ingreso de gastos']
  }
  return ['Cuentas por Pagar', 'Bandeja de facturas']
}
