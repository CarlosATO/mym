import { BarChart3, Users } from 'lucide-react'
import type { BreadcrumbValue, ModuleNavigation } from '@/components/layout/module-shell-types'

const comercialBase = '/dashboard/comercial'

const V2_SECTION_LABELS: Record<string, string> = {
  LINES: 'Vista general',
  DRAFTS: 'Borradores',
  ISSUED: 'Emitidas',
  PLANS: 'Reglas',
  SELLERS: 'Vendedores',
  CUSTOMERS: 'Clientes no comisionables',
}

function normalizeV2Section(value: string | null | undefined) {
  return value && Object.prototype.hasOwnProperty.call(V2_SECTION_LABELS, value) ? value : 'LINES'
}

export function getComercialNavigation(permissions: string[]): ModuleNavigation {
  const hasV2ReadAccess = permissions.includes('comisiones.v2.read') || permissions.includes('system.admin')
  const bonoLandingSection = hasV2ReadAccess ? 'LINES' : 'PLANS'

  return {
    groups: [
      {
        id: 'gestion-comercial',
        label: 'Gestión Comercial',
        items: [
          {
            id: 'clientes',
            label: 'Clientes',
            icon: Users,
            target: { href: `${comercialBase}/clientes` },
            active: { pathname: { prefix: `${comercialBase}/clientes` } },
          },
        ],
      },
      {
        id: 'comisiones',
        label: 'Comisiones',
        items: [
          {
            id: 'comisiones-v2-emision',
            label: 'Bono de producción',
            icon: BarChart3,
            target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: bonoLandingSection } },
            active: ({ pathname }) => pathname === `${comercialBase}/comisiones-v2`,
            visibility: { anyOf: ['comisiones.v2.read', 'comisiones.v2.plans.manage', 'system.admin'] },
            subPanelTitle: 'Bono de producción',
            subItems: [
              {
                id: 'comisiones-v2-vista-general',
                label: 'Vista general',
                target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: 'LINES' } },
                active: ({ pathname, searchParams }) => isV2SectionActive(pathname, searchParams.get('section'), 'LINES'),
                visibility: { anyOf: ['comisiones.v2.read', 'system.admin'] },
              },
              {
                id: 'comisiones-v2-borradores',
                label: 'Borradores',
                target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: 'DRAFTS' } },
                active: ({ pathname, searchParams }) => isV2SectionActive(pathname, searchParams.get('section'), 'DRAFTS'),
                visibility: { anyOf: ['comisiones.v2.read', 'system.admin'] },
              },
              {
                id: 'comisiones-v2-emitidas',
                label: 'Emitidas',
                target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: 'ISSUED' } },
                active: ({ pathname, searchParams }) => isV2SectionActive(pathname, searchParams.get('section'), 'ISSUED'),
                visibility: { anyOf: ['comisiones.v2.read', 'system.admin'] },
              },
              {
                id: 'comisiones-v2-reglas',
                label: 'Reglas',
                target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: 'PLANS' } },
                active: ({ pathname, searchParams }) => isV2SectionActive(pathname, searchParams.get('section'), 'PLANS'),
                visibility: { anyOf: ['comisiones.v2.plans.manage', 'system.admin'] },
              },
              {
                id: 'comisiones-v2-vendedores',
                label: 'Vendedores',
                target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: 'SELLERS' } },
                active: ({ pathname, searchParams }) => isV2SectionActive(pathname, searchParams.get('section'), 'SELLERS'),
                visibility: { anyOf: ['comisiones.v2.read', 'system.admin'] },
              },
              {
                id: 'comisiones-v2-clientes-no-comisionables',
                label: 'Clientes no comisionables',
                target: { pathname: `${comercialBase}/comisiones-v2`, query: { section: 'CUSTOMERS' } },
                active: ({ pathname, searchParams }) => isV2SectionActive(pathname, searchParams.get('section'), 'CUSTOMERS'),
                visibility: { anyOf: ['comisiones.v2.plans.manage', 'system.admin'] },
              },
            ],
          },
        ],
      },
    ],
  }
}

function isV2SectionActive(pathname: string, section: string | null, expected: string) {
  return pathname === `${comercialBase}/comisiones-v2` && normalizeV2Section(section) === expected
}

export const getComercialBreadcrumb: BreadcrumbValue = ({ pathname, searchParams }) => {
  if (pathname.startsWith(`${comercialBase}/clientes`)) return ['Clientes y Ventas', 'Clientes']
  if (pathname.startsWith(`${comercialBase}/comisiones-v2`)) {
    const section = normalizeV2Section(searchParams.get('section'))
    return ['Clientes y Ventas', 'Bono de producción', V2_SECTION_LABELS[section]]
  }
  if (pathname.startsWith(`${comercialBase}/comisiones`)) return ['Clientes y Ventas', 'Comisiones']
  return ['Clientes y Ventas']
}
