import { isVisible, type ActiveMatcher, type ModuleNavigation, type NavigationLocation, type ModuleNavItem } from '@/components/layout/module-shell-types'
import { ClipboardList, FileBarChart, History, Layers3, Map, PackageOpen, SlidersHorizontal, Warehouse, WalletCards } from 'lucide-react'

const logisticaPath = '/dashboard/logistica'
const mermasPath = '/dashboard/logistica/mermas'
const mermasChildPath = `${mermasPath}/`
const mermasStaticSegments = new Set(['nueva', 'salidas', 'venta-trabajadores', 'cuenta-corriente', 'revision-pagos', 'informes'])

// Marca de rol (no es un permiso RBAC de BD) inyectada por WmsShell cuando el usuario
// autenticado tiene rol SUPER_USUARIO, el mismo criterio de portal.is_super_usuario.
export const MERMAS_SUPER_USUARIO_TOKEN = 'SUPER_USUARIO'

function actionTarget(tab: string, action: string) {
  return { pathname: logisticaPath, query: { tab, action } }
}

function actionMatcher(action: string): ActiveMatcher {
  return ({ searchParams }: NavigationLocation) => searchParams.get('action') === action
}

function isMermasView(location: NavigationLocation, view: string): boolean {
  return location.pathname === mermasPath && (location.searchParams.get('view') ?? 'requests') === view
}

function isMermasPath(location: NavigationLocation, pathname: string): boolean {
  return location.pathname === pathname || location.pathname.startsWith(`${pathname}/`)
}

function isMermasDetailLocation(location: NavigationLocation): boolean {
  if (!location.pathname.startsWith(mermasChildPath)) return false
  const remainder = location.pathname.slice(mermasChildPath.length).replace(/\/$/, '')
  return remainder.length > 0 && !remainder.includes('/') && !mermasStaticSegments.has(remainder)
}

const mermasSolicitudListActive: ActiveMatcher = (location) =>
  isMermasView(location, 'requests') || isMermasDetailLocation(location)

const mermasSolicitudesBranchActive: ActiveMatcher = (location) =>
  isMermasView(location, 'requests')
  || isMermasDetailLocation(location)
  || isMermasView(location, 'authorization')
  || isMermasView(location, 'archived')
  || isMermasPath(location, `${mermasPath}/nueva`)

const mermasBodegaBranchActive: ActiveMatcher = (location) =>
  isMermasView(location, 'warehouse') || isMermasPath(location, `${mermasPath}/salidas`)

const mermasTrabajadoresBranchActive: ActiveMatcher = (location) =>
  ['venta-trabajadores', 'cuenta-corriente', 'revision-pagos'].some((segment) =>
    isMermasPath(location, `${mermasPath}/${segment}`),
  )

function isMermasReportDebt(location: NavigationLocation): boolean {
  const tab = location.searchParams.get('tab') ?? location.searchParams.get('view')
  return tab === 'debt'
}

export const wmsNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'parametros',
      label: 'Parámetros',
      items: [
        {
          id: 'bodegas',
          label: 'Bodegas',
          icon: Warehouse,
          target: actionTarget('catalogos', 'bodegas'),
          active: actionMatcher('bodegas'),
          visibility: { allOf: ['adquisiciones.warehouses.view'] },
          subPanelTitle: 'Bodegas',
          subItems: [
            {
              id: 'bodegas-listado',
              label: 'Bodegas',
              target: { pathname: logisticaPath, query: { tab: 'catalogos', action: 'bodegas' } },
              active: ({ pathname, searchParams }: NavigationLocation) =>
                pathname === logisticaPath
                && searchParams.get('action') === 'bodegas'
                && searchParams.get('modal') !== 'nueva',
            },
            {
              id: 'bodegas-nueva',
              label: 'Nueva bodega',
              target: { pathname: logisticaPath, query: { tab: 'catalogos', action: 'bodegas', modal: 'nueva' } },
              active: ({ pathname, searchParams }: NavigationLocation) =>
                pathname === logisticaPath
                && searchParams.get('action') === 'bodegas'
                && searchParams.get('modal') === 'nueva',
              visibility: { allOf: ['adquisiciones.warehouses.create'] },
            },
          ],
        },
      ],
    },
    {
      id: 'movimientos',
      label: 'Movimientos',
      items: [
        {
          id: 'recepciones',
          label: 'Recepciones',
          icon: PackageOpen,
          target: actionTarget('movimientos', 'recepciones'),
          active: ({ pathname, searchParams }: NavigationLocation) => pathname.startsWith('/dashboard/logistica/recepciones/') && !searchParams.has('action') || searchParams.get('action') === 'recepciones',
          visibility: { anyOf: ['logistica.receptions.create', 'system.admin'] },
          subPanelTitle: 'Recepciones',
          subItems: [
            {
              id: 'recepciones-pendientes',
              label: 'Pendientes',
              target: { pathname: logisticaPath, query: { tab: 'movimientos', action: 'recepciones', estado: 'pendientes' } },
              active: ({ pathname, searchParams }: NavigationLocation) =>
                pathname === logisticaPath
                && searchParams.get('action') === 'recepciones'
                && searchParams.get('estado') === 'pendientes',
            },
            {
              id: 'recepciones-parciales',
              label: 'Parciales',
              target: { pathname: logisticaPath, query: { tab: 'movimientos', action: 'recepciones', estado: 'parciales' } },
              active: ({ pathname, searchParams }: NavigationLocation) =>
                pathname === logisticaPath
                && searchParams.get('action') === 'recepciones'
                && searchParams.get('estado') === 'parciales',
            },
            {
              id: 'recepciones-recibidos',
              label: 'Recibidos',
              target: { pathname: logisticaPath, query: { tab: 'movimientos', action: 'recepciones', estado: 'recibidos' } },
              active: ({ pathname, searchParams }: NavigationLocation) =>
                pathname === logisticaPath
                && searchParams.get('action') === 'recepciones'
                && searchParams.get('estado') === 'recibidos',
            },
          ],
        },
         { id: 'preparacion_pedidos', label: 'Preparación de Pedidos', icon: ClipboardList, target: actionTarget('preparacion_pedidos', 'preparacion_pedidos'), active: ({ pathname, searchParams }: NavigationLocation) => searchParams.get('action') === 'preparacion_pedidos' || (pathname === logisticaPath && !searchParams.has('action')), visibility: { anyOf: ['logistica.preparation.manage', 'logistica.preparation.access'] } },
        { id: 'preparacion_pedidos_v2', label: 'Preparación V2', icon: ClipboardList, target: { href: '/dashboard/logistica/preparacion-v2' }, active: ({ pathname }: NavigationLocation) => pathname === '/dashboard/logistica/preparacion-v2' || pathname.startsWith('/dashboard/logistica/preparacion-v2/'), visibility: { anyOf: ['logistica.preparation.manage', 'logistica.preparation.access'] } },
        { id: 'guias_ruta', label: 'Guías de Ruta', icon: Map, target: actionTarget('movimientos', 'guias_ruta'), active: ({ pathname, searchParams }: NavigationLocation) => pathname === '/dashboard/logistica/guias-ruta' && !searchParams.has('action') || searchParams.get('action') === 'guias_ruta', visibility: { allOf: ['logistica.route_guides.view'] } },
      ],
    },
    {
      id: 'consultas',
      label: 'Consultas',
      items: [
        { id: 'stock', label: 'Stock', icon: Layers3, target: actionTarget('consultas', 'stock'), active: actionMatcher('stock'), visibility: { allOf: ['logistica.stock.view'] } },
        { id: 'kardex', label: 'Kardex', icon: History, target: actionTarget('consultas', 'kardex'), active: actionMatcher('kardex'), visibility: { allOf: ['logistica.kardex.view'] } },
      ],
    },
  ],
}

export const mermasNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'mermas_operacion',
      label: 'Operación',
      items: [
        {
          id: 'mermas_informe',
          label: 'Informes',
          icon: FileBarChart,
          target: { href: `${mermasPath}/informes` },
          active: (location) => isMermasPath(location, `${mermasPath}/informes`),
          visibility: {
            anyOf: ['logistica.mermas.view', 'logistica.mermas.account.view'],
          },
          subPanelTitle: 'Informes',
          subItems: [
            {
              id: 'mermas_informe_analisis',
              label: 'Análisis de Mermas',
              target: { href: `${mermasPath}/informes` },
              active: (location) =>
                isMermasPath(location, `${mermasPath}/informes`)
                && !isMermasReportDebt(location),
              visibility: { allOf: ['logistica.mermas.view'] },
            },
            {
              id: 'mermas_informe_deuda',
              label: 'Deuda trabajadores',
              target: { pathname: `${mermasPath}/informes`, query: { tab: 'debt' } },
              active: (location) =>
                isMermasPath(location, `${mermasPath}/informes`)
                && isMermasReportDebt(location),
              visibility: {
                allOf: ['logistica.mermas.view', 'logistica.mermas.account.view'],
              },
            },
          ],
        },
        {
          id: 'mermas_solicitudes',
          label: 'Solicitudes',
          icon: ClipboardList,
          target: { href: mermasPath },
          active: mermasSolicitudesBranchActive,
          visibility: {
            anyOf: [
              'logistica.mermas.view',
              'logistica.mermas.request.create',
              'logistica.mermas.authorization.view',
              'logistica.mermas.authorize',
            ],
          },
          subPanelTitle: 'Solicitudes',
          subItems: [
            {
              id: 'mermas_solicitud',
              label: 'Solicitudes',
              target: { href: mermasPath },
              active: mermasSolicitudListActive,
              visibility: { allOf: ['logistica.mermas.view'] },
            },
            {
              id: 'mermas_nueva',
              label: 'Nueva solicitud',
              target: { href: `${mermasPath}/nueva` },
              active: (location) => isMermasPath(location, `${mermasPath}/nueva`),
              visibility: { allOf: ['logistica.mermas.request.create'] },
            },
            {
              id: 'mermas_autorizacion',
              label: 'Pendientes autorización',
              target: { pathname: mermasPath, query: { view: 'authorization' } },
              active: (location) => isMermasView(location, 'authorization'),
              visibility: { anyOf: ['logistica.mermas.authorization.view', 'logistica.mermas.authorize'] },
            },
            {
              id: 'mermas_archivadas',
              label: 'Archivadas',
              target: { pathname: mermasPath, query: { view: 'archived' } },
              active: (location) => isMermasView(location, 'archived'),
              visibility: { allOf: ['logistica.mermas.view'] },
            },
          ],
        },
        {
          id: 'mermas_bodega',
          label: 'Bodega de Mermas',
          icon: Warehouse,
          target: { pathname: mermasPath, query: { view: 'warehouse' } },
          active: mermasBodegaBranchActive,
          visibility: {
            anyOf: [
              'logistica.mermas.warehouse.view',
              'logistica.mermas.stock_exit.view',
              MERMAS_SUPER_USUARIO_TOKEN,
            ],
          },
          subPanelTitle: 'Bodega de Mermas',
          subItems: [
            {
              id: 'mermas_bodega_stock',
              label: 'Bodega',
              target: { pathname: mermasPath, query: { view: 'warehouse' } },
              active: (location) => isMermasView(location, 'warehouse'),
              visibility: { allOf: ['logistica.mermas.warehouse.view'] },
            },
            {
              id: 'mermas_salidas',
              label: 'Salidas',
              target: { href: `${mermasPath}/salidas` },
              active: (location) => isMermasPath(location, `${mermasPath}/salidas`),
              visibility: { anyOf: ['logistica.mermas.stock_exit.view', MERMAS_SUPER_USUARIO_TOKEN] },
            },
          ],
        },
        {
          id: 'mermas_trabajadores',
          label: 'Trabajadores',
          icon: WalletCards,
          target: { href: `${mermasPath}/venta-trabajadores` },
          active: mermasTrabajadoresBranchActive,
          visibility: {
            anyOf: [
              'logistica.mermas.internal_sale.create',
              'logistica.mermas.account.view',
              MERMAS_SUPER_USUARIO_TOKEN,
            ],
          },
          subPanelTitle: 'Trabajadores',
          subItems: [
            {
              id: 'mermas_venta_trabajadores',
              label: 'Venta a trabajadores',
              target: { href: `${mermasPath}/venta-trabajadores` },
              active: (location) => isMermasPath(location, `${mermasPath}/venta-trabajadores`),
              visibility: { allOf: ['logistica.mermas.internal_sale.create'] },
            },
            {
              id: 'mermas_cuenta',
              label: 'Cuenta corriente',
              target: { href: `${mermasPath}/cuenta-corriente` },
              active: (location) => isMermasPath(location, `${mermasPath}/cuenta-corriente`),
              visibility: { allOf: ['logistica.mermas.account.view'] },
            },
            {
              id: 'mermas_revision_pagos',
              label: 'Revisión de pagos',
              target: { href: `${mermasPath}/revision-pagos` },
              active: (location) => isMermasPath(location, `${mermasPath}/revision-pagos`),
              visibility: { allOf: ['logistica.mermas.view', MERMAS_SUPER_USUARIO_TOKEN] },
            },
          ],
        },
        {
          id: 'mermas_config',
          label: 'Configuración',
          icon: SlidersHorizontal,
          target: { pathname: mermasPath, query: { view: 'configuration' } },
          active: (location) => isMermasView(location, 'configuration'),
          visibility: { allOf: ['logistica.mermas.view', MERMAS_SUPER_USUARIO_TOKEN] },
        },
      ],
    },
  ],
}

function resolveOverlayItems(items: ModuleNavItem[], permissions: string[]): ModuleNavItem[] {
  return items.flatMap((item) => {
    if (!isVisible(item, permissions)) return []
    if (!item.subItems) return [item]
    const visibleSubItems = item.subItems.filter((subItem) => isVisible(subItem, permissions))
    if (visibleSubItems.length === 0) return []
    return [{ ...item, target: visibleSubItems[0].target, subItems: visibleSubItems }]
  })
}

export function getMermasNavigation(permissions: string[]): ModuleNavigation {
  return {
    ...mermasNavigation,
    groups: mermasNavigation.groups
      .map((group) => ({ ...group, items: resolveOverlayItems(group.items, permissions) }))
      .filter((group) => group.items.length > 0),
  }
}

export function getWmsNavigation(pathname: string, permissions?: string[]): ModuleNavigation {
  if (pathname.startsWith(mermasPath)) {
    return permissions ? getMermasNavigation(permissions) : mermasNavigation
  }
  return wmsNavigation
}
