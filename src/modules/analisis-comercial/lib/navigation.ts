import { BarChart3, HandCoins } from 'lucide-react'
import type { BreadcrumbValue, ModuleNavigation } from '@/components/layout/module-shell-types'

const analysisBase = '/dashboard/analisis-comercial'

// Tanda 2E.1: único ítem visible del sidebar de Comercial = Cobranza.
// Rutas guardadas sin acceso visible (ver docs/UI_CLEANUP_REGISTRY.md):
// Resumen financiero y los módulos de Control Financiero (Estado de Resultados,
// Flujo de Caja, Libro de Remuneraciones, Movimientos financieros).
export const analisisComercialNavigation: ModuleNavigation = {
  groups: [
    {
      id: 'analisis-360',
      label: 'Análisis Comercial',
      items: [
        {
          id: 'cobranza',
          label: '02  Cobranza',
          icon: HandCoins,
          target: { href: `${analysisBase}/cobranza` },
          active: { pathname: { prefix: `${analysisBase}/cobranza` } },
        },
      ],
    },
  ],
}

export const getAnalisisComercialBreadcrumb: BreadcrumbValue = ({ pathname }) => {
  if (pathname.startsWith(`${analysisBase}/control-financiero/estado-resultados`)) return ['Análisis Comercial', 'Control Financiero', 'Estado de Resultados']
  if (pathname.startsWith(`${analysisBase}/control-financiero/flujo-caja`)) return ['Análisis Comercial', 'Control Financiero', 'Flujo de Caja']
  if (pathname.startsWith(`${analysisBase}/control-financiero/libro-remuneraciones`)) return ['Análisis Comercial', 'Control Financiero', 'Libro de Remuneraciones']
  if (pathname.startsWith(`${analysisBase}/control-financiero/movimientos`)) return ['Análisis Comercial', 'Control Financiero', 'Movimientos financieros']
  if (pathname.startsWith(`${analysisBase}/control-financiero`)) return ['Análisis Comercial', 'Control Financiero']
  if (pathname.startsWith(`${analysisBase}/cobranza`)) return ['Análisis Comercial', 'Cobranza']
  return ['Análisis Comercial']
}

export const analisisComercialIdentity = {
  id: 'analisis-comercial',
  label: 'Análisis Comercial',
  subtitle: 'Inteligencia Comercial',
  icon: BarChart3,
}
