'use client'

import { Suspense } from 'react'
import { ShoppingCart } from 'lucide-react'
import { ModuleShell } from '@/components/layout/module-shell'
import type { Company } from '@/app/actions/companies'
import { getAdquisicionesBreadcrumb, adquisicionesNavigation } from '@/modules/adquisiciones/lib/navigation'

interface AdquisicionesLayoutClientProps {
  children: React.ReactNode
  profile: { nombre: string; apellido: string; email: string; roles: { name: string } }
  permissions: string[]
  activeCompany: Company | null
}

export function AdquisicionesLayoutClient({ children, profile, permissions, activeCompany }: AdquisicionesLayoutClientProps) {
  return (
    <Suspense fallback={null}>
      <ModuleShell
        identity={{ id: 'adquisiciones', label: 'Adquisiciones', subtitle: 'Compras y Abastecimiento', icon: ShoppingCart }}
        navigation={adquisicionesNavigation}
        profile={profile}
        activeCompany={activeCompany}
        permissions={permissions}
        pageTitle="Adquisiciones"
        breadcrumb={getAdquisicionesBreadcrumb}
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
