import type { ActiveMatcher, ModuleNavigation, NavigationLocation } from '@/components/layout/module-shell-types'
import { Archive, ArrowLeft, ArrowLeftRight, ChartNoAxesCombined, ClipboardList, FileBarChart, GitMerge, History, House, Layers3, Map, PackageOpen, ShieldCheck, ShoppingCart, SlidersHorizontal, Warehouse, Trash2, WalletCards } from 'lucide-react'

const logisticaPath = '/dashboard/logistica'
const actionIds = new Set(['resumen', 'bodegas', 'ubicaciones', 'productos', 'calendario_despacho', 'preparacion_pedidos', 'recepciones', 'traspasos', 'ajustes', 'guias_ruta', 'stock', 'kardex', 'trazabilidad', 'reportes_log'])

function actionTarget(tab: string, action: string) {
  return { pathname: logisticaPath, query: { tab, action } }
}

function actionMatcher(action: string): ActiveMatcher {
  return ({ searchParams }: NavigationLocation) => searchParams.get('action') === action
}

function mermasViewMatcher(view?: string): ActiveMatcher {
  return ({ pathname, searchParams }: NavigationLocation) => {
    const basePath = '/dashboard/logistica/mermas'
    if (view !== undefined || pathname === basePath) {
      if (pathname !== basePath) return false
    } else if (!pathname.startsWith(`${basePath}/`) || ['/salidas', '/venta-trabajadores', '/cuenta-corriente', '/revision-pagos', '/informes'].some((suffix) => pathname.startsWith(`${basePath}${suffix}`))) {
      return false
    }
    return (searchParams.get('view') ?? 'requests') === (view ?? 'requests')
  }
}

function mermasPathMatcher(pathname: string): ActiveMatcher {
  return ({ pathname: currentPath }: NavigationLocation) => currentPath === pathname || currentPath.startsWith(`${pathname}/`)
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
  home: {
    id: 'mermas_back',
    label: 'Volver a Gestión de Bodega',
    icon: ArrowLeft,
    target: { href: '/dashboard/logistica' },
    active: () => false,
    visibility: { allOf: ['module.logistica.view'] },
  },
  groups: [
    {
      id: 'mermas_operacion',
      label: 'Operación',
      items: [
        { id: 'mermas_solicitud', label: 'Solicitud de merma', icon: Trash2, target: { href: '/dashboard/logistica/mermas' }, active: mermasViewMatcher(), visibility: { allOf: ['logistica.mermas.view'] } },
        { id: 'mermas_bodega', label: 'Bodega de Mermas', icon: Warehouse, target: { pathname: '/dashboard/logistica/mermas', query: { view: 'warehouse' } }, active: mermasViewMatcher('warehouse'), visibility: { allOf: ['logistica.mermas.warehouse.view'] } },
        { id: 'mermas_salidas', label: 'Salidas', icon: ArrowLeftRight, target: { href: '/dashboard/logistica/mermas/salidas' }, active: mermasPathMatcher('/dashboard/logistica/mermas/salidas'), visibility: { anyOf: ['logistica.mermas.stock_exit.view', 'system.admin'] } },
        { id: 'mermas_venta_trabajadores', label: 'Venta a trabajadores', icon: ShoppingCart, target: { href: '/dashboard/logistica/mermas/venta-trabajadores' }, active: mermasPathMatcher('/dashboard/logistica/mermas/venta-trabajadores'), visibility: { allOf: ['logistica.mermas.internal_sale.create'] } },
      ],
    },
    {
      id: 'mermas_control',
      label: 'Control',
      items: [
        { id: 'mermas_autorizacion', label: 'Pendientes de autorización', icon: ShieldCheck, target: { pathname: '/dashboard/logistica/mermas', query: { view: 'authorization' } }, active: mermasViewMatcher('authorization'), visibility: { anyOf: ['logistica.mermas.authorization.view', 'logistica.mermas.authorize'] } },
        { id: 'mermas_cuenta', label: 'Cuenta corriente', icon: WalletCards, target: { href: '/dashboard/logistica/mermas/cuenta-corriente' }, active: mermasPathMatcher('/dashboard/logistica/mermas/cuenta-corriente'), visibility: { allOf: ['logistica.mermas.account.view'] } },
        { id: 'mermas_archivadas', label: 'Archivadas', icon: Archive, target: { pathname: '/dashboard/logistica/mermas', query: { view: 'archived' } }, active: mermasViewMatcher('archived'), visibility: { allOf: ['logistica.mermas.view'] } },
      ],
    },
    {
      id: 'mermas_analisis',
      label: 'Análisis',
      items: [
        { id: 'mermas_informe', label: 'Informe de Mermas', icon: FileBarChart, target: { href: '/dashboard/logistica/mermas/informes' }, active: mermasPathMatcher('/dashboard/logistica/mermas/informes'), visibility: { allOf: ['logistica.mermas.view'] } },
      ],
    },
    {
      id: 'mermas_configuracion',
      label: 'Configuración',
      items: [
        { id: 'mermas_config', label: 'Configuración de Mermas', icon: SlidersHorizontal, target: { pathname: '/dashboard/logistica/mermas', query: { view: 'configuration' } }, active: mermasViewMatcher('configuration'), visibility: { anyOf: ['logistica.mermas.settings.view', 'system.admin'] } },
      ],
    },
  ],
}

export function getWmsNavigation(pathname: string): ModuleNavigation {
  return pathname.startsWith('/dashboard/logistica/mermas') ? mermasNavigation : wmsNavigation
}
