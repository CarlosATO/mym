import {
  AlertTriangle,
  BarChart3,
  CalendarClock,
  MapPin,
  Package,
  Presentation,
  Sparkles,
  TrendingUp,
  Truck,
  type LucideIcon,
} from 'lucide-react'
import type { BreadcrumbValue, ModuleIdentity, ModuleNavigation } from '@/components/layout/module-shell-types'

export const PROVEEDORES_BASE_PATH = '/dashboard/proveedores'
const PROVEEDORES_GESTION_PATH = `${PROVEEDORES_BASE_PATH}/gestion`
const PROVEEDORES_CATALOGO_PATH = `${PROVEEDORES_BASE_PATH}/catalogo`

export type ProveedorSectionId =
  | 'inteligencia-comercial'
  | 'desempeno-comercial'
  | 'productos'
  | 'ventas-zonificadas'
  | 'inventario-quiebres'
  | 'utilidad'
  | 'forecast-compras'
  | 'oportunidades-comerciales'
  | 'presentacion-ejecutiva'

export interface ProveedorSectionMeta {
  id: ProveedorSectionId
  label: string
  group: 'analisis' | 'planificacion'
  description: string
  icon: LucideIcon
  visibleInSidebar?: boolean
}

export const PROVEEDORES_SECTIONS: ProveedorSectionMeta[] = [
  {
    id: 'inteligencia-comercial',
    label: 'Comercial',
    group: 'analisis',
    description: 'Distribución, compras, ventas y comportamiento de stock del proveedor.',
    icon: Sparkles,
    visibleInSidebar: true,
  },
  {
    id: 'desempeno-comercial',
    label: 'Desempeño comercial',
    group: 'analisis',
    description: 'Seguimiento comercial consolidado del proveedor para el período seleccionado.',
    icon: BarChart3,
  },
  {
    id: 'productos',
    label: 'Productos',
    group: 'analisis',
    description: 'Catálogo activo, participación y comportamiento por SKU del proveedor.',
    icon: Package,
  },
  {
    id: 'ventas-zonificadas',
    label: 'Ventas zonificadas',
    group: 'analisis',
    description: 'Distribución geográfica y cobertura de ventas por zona y comuna.',
    icon: MapPin,
  },
  {
    id: 'inventario-quiebres',
    label: 'Inventario y quiebres',
    group: 'analisis',
    description: 'Disponibilidad de stock, cobertura y detección de quiebres por bodega.',
    icon: AlertTriangle,
  },
  {
    id: 'utilidad',
    label: 'Utilidad',
    group: 'analisis',
    description: 'Margen neto por producto y simulador de precio y objetivo sobre costo vigente.',
    icon: TrendingUp,
  },
  {
    id: 'forecast-compras',
    label: 'Forecast y planificación de compras',
    group: 'planificacion',
    description: 'Proyección de demanda, reposición y programación de compras.',
    icon: CalendarClock,
  },
  {
    id: 'oportunidades-comerciales',
    label: 'Distribución',
    group: 'planificacion',
    description: 'Brechas de cobertura, surtido potencial y oportunidades de crecimiento.',
    icon: Sparkles,
  },
  {
    id: 'presentacion-ejecutiva',
    label: 'Presentación ejecutiva',
    group: 'planificacion',
    description: 'Vista ejecutiva preparada para revisión comercial con el proveedor.',
    icon: Presentation,
  },
]

export const DEFAULT_PROVEEDOR_SECTION: ProveedorSectionId = 'inteligencia-comercial'

export function resolveProveedorSection(value: string | null | undefined): ProveedorSectionMeta {
  return PROVEEDORES_SECTIONS.find((section) => section.id === value) ?? PROVEEDORES_SECTIONS[0]
}

function isCommercialIntelligenceSection(value: string | null) {
  return value === null || value === 'inteligencia-comercial' || value === 'oportunidades-comerciales'
}

function isCommercialIntelligenceActive(pathname: string, searchParams: Pick<URLSearchParams, 'get'>) {
  return pathname === PROVEEDORES_BASE_PATH && isCommercialIntelligenceSection(searchParams.get('seccion'))
}

function isComercialModuleSection(value: string | null) {
  return isCommercialIntelligenceSection(value) ||
    value === 'ventas-zonificadas' ||
    value === 'inventario-quiebres' ||
    value === 'utilidad'
}

export const proveedoresNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'proveedores',
      label: 'Proveedores',
      items: [
        {
          id: 'comercial',
          label: 'Comercial',
          icon: Sparkles,
          target: {
            pathname: PROVEEDORES_BASE_PATH,
            query: { seccion: 'inteligencia-comercial' },
            preserveQuery: ['proveedor', 'desde', 'hasta'],
          },
          active: ({ pathname, searchParams }) =>
            pathname === PROVEEDORES_BASE_PATH && isComercialModuleSection(searchParams.get('seccion')),
          subPanelTitle: 'Comercial',
          subItems: [
            {
              id: 'comercial-distribucion',
              label: 'Distribución',
              target: {
                pathname: PROVEEDORES_BASE_PATH,
                query: { seccion: 'inteligencia-comercial' },
                preserveQuery: ['proveedor', 'desde', 'hasta'],
              },
              active: ({ pathname, searchParams }) =>
                isCommercialIntelligenceActive(pathname, searchParams) &&
                searchParams.get('tab') !== 'compras-stock',
            },
            {
              id: 'comercial-compra-stock',
              label: 'Compra y stock',
              target: {
                pathname: PROVEEDORES_BASE_PATH,
                query: { seccion: 'inteligencia-comercial', tab: 'compras-stock' },
                preserveQuery: ['proveedor', 'desde', 'hasta'],
              },
              active: ({ pathname, searchParams }) =>
                isCommercialIntelligenceActive(pathname, searchParams) &&
                searchParams.get('tab') === 'compras-stock',
            },
            {
              id: 'comercial-ventas-zonificadas',
              label: 'Ventas zonificadas',
              target: {
                pathname: PROVEEDORES_BASE_PATH,
                query: { seccion: 'ventas-zonificadas' },
                preserveQuery: ['proveedor', 'desde', 'hasta'],
              },
              active: ({ pathname, searchParams }) =>
                pathname === PROVEEDORES_BASE_PATH &&
                searchParams.get('seccion') === 'ventas-zonificadas',
            },
            {
              id: 'comercial-inventario-quiebres',
              label: 'Inventario y quiebres',
              target: {
                pathname: PROVEEDORES_BASE_PATH,
                query: { seccion: 'inventario-quiebres' },
                preserveQuery: ['proveedor', 'desde', 'hasta'],
              },
              active: ({ pathname, searchParams }) =>
                pathname === PROVEEDORES_BASE_PATH &&
                searchParams.get('seccion') === 'inventario-quiebres',
            },
            {
              id: 'comercial-utilidad',
              label: 'Utilidad',
              target: {
                pathname: PROVEEDORES_BASE_PATH,
                query: { seccion: 'utilidad' },
                preserveQuery: ['proveedor', 'desde', 'hasta'],
              },
              active: ({ pathname, searchParams }) =>
                pathname === PROVEEDORES_BASE_PATH &&
                searchParams.get('seccion') === 'utilidad',
            },
          ],
        },
        {
          id: 'proveedores-gestion',
          label: 'Proveedores',
          icon: Truck,
          target: { href: PROVEEDORES_GESTION_PATH },
          active: ({ pathname }) =>
            pathname === PROVEEDORES_GESTION_PATH || pathname.startsWith(`${PROVEEDORES_GESTION_PATH}/`),
        },
        {
          id: 'proveedores-catalogo',
          label: 'Catálogo',
          icon: Package,
          target: { href: PROVEEDORES_CATALOGO_PATH },
          active: ({ pathname }) =>
            pathname === PROVEEDORES_CATALOGO_PATH || pathname.startsWith(`${PROVEEDORES_CATALOGO_PATH}/`),
          visibility: { anyOf: ['adquisiciones.products.view', 'system.admin'] },
        },
      ],
    },
  ],
}

export const getProveedoresBreadcrumb: BreadcrumbValue = ({ pathname, searchParams }) => {
  if (pathname === PROVEEDORES_GESTION_PATH || pathname.startsWith(`${PROVEEDORES_GESTION_PATH}/`)) {
    return ['Proveedores', 'Maestro de proveedores']
  }
  if (pathname === PROVEEDORES_CATALOGO_PATH || pathname.startsWith(`${PROVEEDORES_CATALOGO_PATH}/`)) {
    return ['Proveedores', 'Catálogo']
  }
  const seccion = searchParams.get('seccion')?.trim()
  if (seccion === 'utilidad') {
    return ['Proveedores', 'Comercial', 'Utilidad']
  }
  const section = resolveProveedorSection(seccion)
  if (section.id === 'inteligencia-comercial' || section.id === 'oportunidades-comerciales') {
    const activeTab = searchParams.get('tab') === 'compras-stock' ? 'Compra y stock' : 'Distribución'
    return ['Proveedores', 'Comercial', activeTab]
  }
  if (section.id === 'ventas-zonificadas' || section.id === 'inventario-quiebres' || section.id === 'utilidad') {
    return ['Proveedores', 'Comercial', section.label]
  }
  return ['Proveedores', section.label]
}

export const proveedoresIdentity: ModuleIdentity = {
  id: 'proveedores',
  label: 'Proveedores',
  subtitle: 'Gestión Comercial y Abastecimiento',
  icon: Truck,
}
