'use client'

import { Suspense } from 'react'
import { ModuleShell } from '@/components/layout/module-shell'
import type { Company } from '@/app/actions/companies'
import {
  getProveedoresBreadcrumb,
  proveedoresIdentity,
  proveedoresNavigation,
} from '@/modules/proveedores/lib/navigation'

interface ProveedoresLayoutClientProps {
  children: React.ReactNode
  profile: { nombre: string; apellido: string; email: string; roles: { name: string } }
  permissions: string[]
  activeCompany: Company | null
}

export function ProveedoresLayoutClient({
  children,
  profile,
  permissions,
  activeCompany,
}: ProveedoresLayoutClientProps) {
  return (
    <Suspense fallback={null}>
      <ModuleShell
        identity={proveedoresIdentity}
        navigation={proveedoresNavigation}
        profile={profile}
        activeCompany={activeCompany}
        permissions={permissions}
        pageTitle="Proveedores"
        breadcrumb={getProveedoresBreadcrumb}
        surfaceMode="none"
        showPortalLink
        topbarVariant="module"
        sidebarVariant="financial"
        themeVariant="financial"
      >
        {children}
      </ModuleShell>
    </Suspense>
  )
}
