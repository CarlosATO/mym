import {
  AlertTriangle,
  BarChart3,
  CalendarClock,
  MapPin,
  Package,
  Presentation,
  Sparkles,
  Truck,
  type LucideIcon,
} from 'lucide-react'
import type { BreadcrumbValue, ModuleIdentity, ModuleNavigation } from '@/components/layout/module-shell-types'

export const PROVEEDORES_BASE_PATH = '/dashboard/proveedores'

export type ProveedorSectionId =
  | 'inteligencia-comercial'
  | 'desempeno-comercial'
  | 'productos'
  | 'ventas-zonificadas'
  | 'inventario-quiebres'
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
    label: 'Inteligencia comercial',
    group: 'analisis',
    description: 'Crecimiento comercial, compras, ventas y comportamiento de stock del proveedor.',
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
    id: 'forecast-compras',
    label: 'Forecast y planificación de compras',
    group: 'planificacion',
    description: 'Proyección de demanda, reposición y programación de compras.',
    icon: CalendarClock,
  },
  {
    id: 'oportunidades-comerciales',
    label: 'Crecimiento comercial',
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

function buildSectionItem(section: ProveedorSectionMeta, isDefault: boolean) {
  return {
    id: section.id,
    label: section.label,
    icon: section.icon,
    target: {
      pathname: PROVEEDORES_BASE_PATH,
      query: { seccion: section.id },
      preserveQuery: ['proveedor', 'periodo'],
    },
    active: ({ pathname, searchParams }: { pathname: string; searchParams: Pick<URLSearchParams, 'get'> }) => {
      if (pathname !== PROVEEDORES_BASE_PATH) return false
      const current = searchParams.get('seccion')
      return isDefault
        ? current === null || current === section.id || current === 'oportunidades-comerciales'
        : current === section.id
    },
  }
}

export const proveedoresNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'analisis',
      label: 'Inteligencia comercial',
      items: PROVEEDORES_SECTIONS.filter((s) => s.visibleInSidebar).map((s) =>
        buildSectionItem(s, s.id === DEFAULT_PROVEEDOR_SECTION)
      ),
    },
  ],
}

export const getProveedoresBreadcrumb: BreadcrumbValue = ({ searchParams }) => {
  const section = resolveProveedorSection(searchParams.get('seccion'))
  if (section.id === 'inteligencia-comercial' || section.id === 'oportunidades-comerciales') {
    const activeTab = searchParams.get('tab') === 'compras-stock' ? 'Compras y stock' : 'Crecimiento comercial'
    return ['Proveedores', 'Inteligencia comercial', activeTab]
  }
  return ['Proveedores', section.label]
}

export const proveedoresIdentity: ModuleIdentity = {
  id: 'proveedores',
  label: 'Proveedores',
  subtitle: 'Gestión Comercial y Abastecimiento',
  icon: Truck,
}
