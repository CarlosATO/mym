import { BarChart3, FileText, LayoutDashboard, Route, ShoppingCart, Users, Warehouse, Settings2, type LucideIcon } from 'lucide-react'
import type { ModuleNavigation, NavigationLocation } from '@/components/layout/module-shell-types'

const basePath = '/dashboard/adquisiciones'

const routes = {
  home: basePath,
  suppliers: `${basePath}/catalogos/proveedores`,
  catalog: `${basePath}/catalogos/catalogo`,
  warehouses: `${basePath}/catalogos/bodegas`,
  replenishment: `${basePath}/reposicion`,
  purchaseOrders: `${basePath}/ordenes-compra`,
  routeSettlements: `${basePath}/rendicion-rutas`,
  purchaseUnits: `${basePath}/unidades-compra`,
} as const

const icons: Record<keyof typeof routes, LucideIcon> = {
  home: LayoutDashboard,
  suppliers: Users,
  catalog: FileText,
  warehouses: Warehouse,
  replenishment: BarChart3,
  purchaseOrders: ShoppingCart,
  routeSettlements: Route,
  purchaseUnits: Settings2,
}

function exact(pathname: string) {
  return ({ pathname: currentPath }: NavigationLocation) => currentPath === pathname
}

function prefix(pathname: string) {
  return ({ pathname: currentPath }: NavigationLocation) => currentPath === pathname || currentPath.startsWith(`${pathname}/`)
}

export const adquisicionesNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'compras',
      label: 'Compras',
      items: [
        {
          id: 'ordenes-compra',
          label: 'Orden de compra',
          icon: icons.purchaseOrders,
          target: { href: routes.purchaseOrders },
          active: prefix(routes.purchaseOrders),
          subPanelTitle: 'Orden de compra',
          subItems: [
            {
              id: 'ordenes-compra-vista-general',
              label: 'Vista general',
              target: { href: routes.purchaseOrders },
              active: ({ pathname, searchParams }) =>
                pathname === routes.purchaseOrders && !searchParams.get('action'),
            },
            {
              id: 'ordenes-compra-nueva',
              label: 'Nueva orden de compra',
              target: { pathname: routes.purchaseOrders, query: { action: 'nueva' } },
              active: ({ pathname, searchParams }) =>
                pathname === routes.purchaseOrders && searchParams.get('action') === 'nueva',
            },
            {
              id: 'ordenes-compra-desde-archivo',
              label: 'Crear desde Archivo',
              target: { pathname: routes.purchaseOrders, query: { action: 'desde_archivo' } },
              active: ({ pathname, searchParams }) =>
                pathname === routes.purchaseOrders && searchParams.get('action') === 'desde_archivo',
            },
          ],
        },
        {
          id: 'reposicion',
          label: 'Análisis de reposición',
          icon: icons.replenishment,
          target: { href: routes.replenishment },
          active: prefix(routes.replenishment),
        },
        {
          id: 'unidades-compra',
          label: 'Unidad de compra',
          icon: icons.purchaseUnits,
          target: { href: routes.purchaseUnits },
          active: prefix(routes.purchaseUnits),
          visibility: { anyOf: ['adquisiciones.products.view', 'system.admin'] },
        },
      ],
    },
  ],
}

export function getAdquisicionesBreadcrumb({ pathname }: NavigationLocation) {
  if (pathname === routes.home) return ['Compras']
  if (pathname.startsWith(routes.suppliers)) return ['Compras', 'Catálogos', 'Proveedores']
  if (pathname.startsWith(routes.catalog)) return ['Compras', 'Catálogos', 'Catálogo']
  if (pathname.startsWith(routes.warehouses)) return ['Compras', 'Catálogos', 'Bodegas']
  if (pathname.startsWith(routes.replenishment)) return ['Compras', 'Análisis y Compras', 'Análisis de reposición']
  if (pathname.startsWith(routes.purchaseOrders)) return ['Compras', 'Análisis y Compras', 'Órdenes de compra']
  if (pathname.startsWith(routes.purchaseUnits)) return ['Compras', 'Análisis y Compras', 'Unidades de compra']
  if (pathname.startsWith(routes.routeSettlements)) return ['Compras', 'Operación', 'Rendición de rutas']
  return ['Compras']
}
