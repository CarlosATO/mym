'use client'

import { FileText } from 'lucide-react'
import { usePathname } from 'next/navigation'
import { ModuleShell } from '@/components/layout/module-shell'
import {
  cuentasPorPagarNavigation,
  getCuentasPorPagarBreadcrumb,
} from '@/modules/cuentas-por-pagar/navigation'

export const CXP_BREADCRUMB_ACCESSORY_ID = 'cxp-breadcrumb-accessory'

interface CuentasPorPagarLayoutClientProps {
  children: React.ReactNode
  profile: { nombre: string; apellido: string; email: string; roles: { name: string } }
  permissions: string[]
}

export function CuentasPorPagarLayoutClient({
  children,
  profile,
  permissions,
}: CuentasPorPagarLayoutClientProps) {
  const pathname = usePathname()
  const isInboxRoute = pathname === '/dashboard/cuentas-por-pagar'

  return (
    <ModuleShell
      identity={{
        id: 'cuentas-por-pagar',
        label: 'Cuentas por Pagar',
        subtitle: 'Facturas de proveedores',
        icon: FileText,
      }}
      navigation={cuentasPorPagarNavigation}
      profile={profile}
      permissions={permissions}
      pageTitle="Cuentas por Pagar"
      breadcrumb={getCuentasPorPagarBreadcrumb}
      breadcrumbAccessoryId={isInboxRoute ? CXP_BREADCRUMB_ACCESSORY_ID : undefined}
      surfaceMode="none"
      showPortalLink
      topbarVariant="module"
      sidebarVariant="default"
      themeVariant="default"
    >
      {children}
    </ModuleShell>
  )
}
