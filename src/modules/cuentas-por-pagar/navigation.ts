import { FileText, Landmark } from 'lucide-react'
import type { ModuleNavigation, NavigationLocation } from '@/components/layout/module-shell-types'

const basePath = '/dashboard/cuentas-por-pagar'
const servicesPath = `${basePath}/ingreso-servicios`
const bankPath = `${basePath}/banco`

export const CXP_BANK_ACCESS_PERMISSION = 'cxp.bank.access'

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
            pathname === basePath ||
            pathname === servicesPath ||
            pathname.startsWith(`${servicesPath}/`),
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
        {
          id: 'banco',
          label: 'Banco',
          icon: Landmark,
          target: { href: bankPath },
          visibility: { anyOf: [CXP_BANK_ACCESS_PERMISSION] },
          active: ({ pathname }: NavigationLocation) =>
            pathname === bankPath || pathname.startsWith(`${bankPath}/`),
        },
      ],
    },
  ],
}

export function getCuentasPorPagarBreadcrumb({ pathname }: NavigationLocation) {
  if (pathname === bankPath || pathname.startsWith(`${bankPath}/`)) {
    return ['Cuentas por Pagar', 'Banco']
  }
  if (pathname.startsWith(servicesPath)) {
    return ['Cuentas por Pagar', 'Ingreso de gastos']
  }
  return ['Cuentas por Pagar', 'Bandeja de facturas']
}
