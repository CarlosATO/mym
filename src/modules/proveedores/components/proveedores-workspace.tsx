'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { CalendarRange, Clock } from 'lucide-react'
import type { Supplier } from '@/app/actions/adquisiciones/suppliers'
import { getPortalPeriod, type PortalPeriodMode } from '@/app/actions/portal/periods'
import { getSupplierProductRanking } from '@/app/actions/proveedores/product-ranking'
import { getPurchasesSalesSeries } from '@/app/actions/proveedores/purchases-sales-series'
import { PortalPeriodSelector } from '@/components/portal/portal-period-selector'
import { LocalCombobox, type ComboboxOption } from '@/components/ui/local-combobox'
import { cn } from '@/lib/utils'
import {
  createGrowthPrefetchController,
  selectAdaptiveTopProducts,
} from '@/modules/proveedores/lib/growth-prefetch'
import { resolveProveedorSection } from '@/modules/proveedores/lib/navigation'
import { ZonedSalesPanel } from '@/modules/proveedores/components/zoned-sales-panel'
import { GrowthPanel } from '@/modules/proveedores/components/growth-panel'
import { ContinuityPanel } from '@/modules/proveedores/components/continuity-panel'
import { PurchasesStockPanel } from '@/modules/proveedores/components/purchases-stock-panel'

type CommercialIntelligenceTab = 'crecimiento-comercial' | 'compras-stock'

function resolveCommercialTab(value: string | null): CommercialIntelligenceTab {
  return value === 'compras-stock' ? 'compras-stock' : 'crecimiento-comercial'
}

interface ProveedoresWorkspaceProps {
  initialSuppliers: Supplier[]
  canViewSales: boolean
  cacheScope?: string
}

function resolvePeriodMode(value: string | null): PortalPeriodMode {
  return value === 'COMMISSIONABLE' ? 'COMMISSIONABLE' : 'CALENDAR_MONTH'
}

function formatSupplierOptionLabel(supplier: Supplier): string {
  const name = supplier.business_name.trim()
  const fantasy = supplier.fantasy_name?.trim()
  const hasDistinctFantasy = fantasy && fantasy.toLowerCase() !== name.toLowerCase()
  const rutPart = supplier.rut ? ` · ${supplier.rut}` : ''
  return hasDistinctFantasy ? `${name} (${fantasy})${rutPart}` : `${name}${rutPart}`
}

export function ProveedoresWorkspace({ initialSuppliers, canViewSales, cacheScope = 'default' }: ProveedoresWorkspaceProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const activeSection = resolveProveedorSection(searchParams.get('seccion'))
  const selectedSupplierId = searchParams.get('proveedor') ?? ''
  const periodMode = resolvePeriodMode(searchParams.get('periodo'))

  const supplierOptions = useMemo<ComboboxOption[]>(
    () =>
      initialSuppliers.map((supplier) => ({
        value: supplier.id,
        label: formatSupplierOptionLabel(supplier),
      })),
    [initialSuppliers]
  )

  const selectedSupplier = useMemo(
    () => initialSuppliers.find((supplier) => supplier.id === selectedSupplierId) ?? null,
    [initialSuppliers, selectedSupplierId]
  )

  const resolvedPeriod = useMemo(() => getPortalPeriod(periodMode), [periodMode])
  const isCommercialIntelligence =
    activeSection.id === 'inteligencia-comercial' || activeSection.id === 'oportunidades-comerciales'
  const urlTab = resolveCommercialTab(searchParams.get('tab'))
  const [activeTab, setActiveTab] = useState<CommercialIntelligenceTab>(urlTab)
  const [cutoffInput, setCutoffInput] = useState(resolvedPeriod.to)
  const [appliedCutoff, setAppliedCutoff] = useState(resolvedPeriod.to)

  useEffect(() => {
    setActiveTab(urlTab)
  }, [urlTab])
  const purchasesPrefetcherRef = useRef<ReturnType<typeof createGrowthPrefetchController> | null>(null)
  if (!purchasesPrefetcherRef.current) {
    purchasesPrefetcherRef.current = createGrowthPrefetchController()
  }
  const purchasesPrefetcher = purchasesPrefetcherRef.current

  useEffect(() => {
    purchasesPrefetcher.invalidateAll()
  }, [cacheScope, purchasesPrefetcher])

  useEffect(() => {
    const onInvalidate = () => purchasesPrefetcher.invalidateAll()
    window.addEventListener('proveedores:growth-invalidate', onInvalidate)
    window.addEventListener('bsale-sync-updated', onInvalidate)
    return () => {
      window.removeEventListener('proveedores:growth-invalidate', onInvalidate)
      window.removeEventListener('bsale-sync-updated', onInvalidate)
    }
  }, [purchasesPrefetcher])

  // Cancelar cola pendiente únicamente cuando cambia proveedor o fecha de corte (nunca al cambiar de pestaña)
  useEffect(() => {
    purchasesPrefetcher.cancelPending()
  }, [selectedSupplierId, appliedCutoff, purchasesPrefetcher])

  // Precarga selectiva consolidada desde el selector maestro cuando Compras y stock está en segundo plano
  useEffect(() => {
    if (!isCommercialIntelligence || !canViewSales || !selectedSupplierId || !appliedCutoff) return
    if (activeTab === 'compras-stock') return

    let cancelled = false
    const seriesKey = `${cacheScope}|purchases-sales|${selectedSupplierId}|${appliedCutoff}|ALL`
    const rankingKey = `${cacheScope}|product-ranking|${selectedSupplierId}|${appliedCutoff}`
    const timer = setTimeout(() => {
      if (cancelled) return
      // 1. Consolidado compras, ventas, utilidad y quiebres
      purchasesPrefetcher.enqueuePrefetch(seriesKey, 1, async () => {
        const res = await getPurchasesSalesSeries({
          supplierId: selectedSupplierId,
          cutoffDate: appliedCutoff,
        })
        if (!res.ok) throw new Error(res.error)
        return res.data
      })
      // 2. Ranking completo de productos -> 3. Hasta 3 SKU adaptativos por participación en ventas
      purchasesPrefetcher.enqueuePrefetch(rankingKey, 2, async () => {
        const res = await getSupplierProductRanking({
          supplierId: selectedSupplierId,
          cutoffDate: appliedCutoff,
        })
        if (!res.ok) throw new Error(res.error)
        if (!cancelled) {
          const topSkus = selectAdaptiveTopProducts(
            res.data.items,
            purchasesPrefetcher.getDynamicCommuneLimit()
          )
          topSkus.forEach((item, index) => {
            const skuKey = `${cacheScope}|purchases-sales|${selectedSupplierId}|${appliedCutoff}|${item.sku}`
            purchasesPrefetcher.enqueuePrefetch(skuKey, 3 + index, async () => {
              const skuRes = await getPurchasesSalesSeries({
                supplierId: selectedSupplierId,
                cutoffDate: appliedCutoff,
                sku: item.sku,
              })
              if (!skuRes.ok) throw new Error(skuRes.error)
              return skuRes.data
            })
          })
        }
        return res.data
      })
    }, 450)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    isCommercialIntelligence,
    activeTab,
    canViewSales,
    selectedSupplierId,
    appliedCutoff,
    cacheScope,
    purchasesPrefetcher,
  ])

  function updateQuery(updates: Record<string, string | null>) {
    const params = new URLSearchParams(searchParams.toString())
    Object.entries(updates).forEach(([key, value]) => {
      if (!value) {
        params.delete(key)
      } else {
        params.set(key, value)
      }
    })
    const query = params.toString()
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }

  function handleSupplierChange(supplierId: string) {
    updateQuery({ proveedor: supplierId || null })
  }

  function handlePeriodChange(mode: PortalPeriodMode) {
    updateQuery({ periodo: mode })
  }

  function handleTabChange(nextTab: CommercialIntelligenceTab) {
    if (nextTab === activeTab) return
    setActiveTab(nextTab)
    // Actualizar URL y breadcrumb sin disparar una navegación RSC al servidor (cambio instantáneo)
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search)
      if (nextTab === 'crecimiento-comercial') {
        params.delete('tab')
      } else {
        params.set('tab', nextTab)
      }
      const query = params.toString()
      window.history.replaceState(null, '', query ? `${pathname}?${query}` : pathname)
    }
  }

  function handleCutoffSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!cutoffInput) return
    setAppliedCutoff(cutoffInput)
  }

  const ActiveIcon = activeSection.icon

  return (
    <div className="flex min-h-[calc(100vh-6.25rem)] w-full flex-col gap-3">
      {/* Tarjeta superior unificada para Inteligencia comercial o encabezado de otras secciones */}
      {isCommercialIntelligence ? (
        <div className="flex flex-col gap-2.5 rounded-xl border border-theme-border bg-theme-surface/75 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-bold tracking-tight text-theme-text">
                  Inteligencia comercial
                </h1>
                {selectedSupplier && (
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
                      selectedSupplier.is_active
                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    )}
                    title={selectedSupplier.rut ? `RUT ${selectedSupplier.rut}` : undefined}
                  >
                    {selectedSupplier.is_active ? 'Activo' : 'Inactivo'}
                  </span>
                )}
              </div>

              <div
                role="tablist"
                aria-label="Vistas de Inteligencia comercial"
                className="inline-flex rounded-lg border border-theme-border bg-theme-bg/60 p-0.5"
              >
                {(
                  [
                    { id: 'crecimiento-comercial', label: 'Crecimiento comercial' },
                    { id: 'compras-stock', label: 'Compras y stock' },
                  ] as const
                ).map((tab) => {
                  const isActive = activeTab === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => handleTabChange(tab.id)}
                      className={cn(
                        'rounded-md px-3 py-1 text-xs font-semibold transition-colors',
                        isActive
                          ? 'bg-theme-accent text-white'
                          : 'text-theme-text-muted hover:text-theme-text'
                      )}
                    >
                      {tab.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-[260px]">
              <div className="min-w-[210px] flex-1 max-w-md">
                <LocalCombobox
                  value={selectedSupplierId}
                  onChange={handleSupplierChange}
                  options={supplierOptions}
                  placeholder={`Buscar proveedor (${initialSuppliers.length} disponibles)...`}
                  emptyText="Sin proveedores coincidentes"
                  clearable
                  className="h-8 rounded-lg border border-theme-border bg-theme-bg/70 px-3 text-xs font-medium"
                />
              </div>

              <form
                className="flex flex-wrap items-center gap-1.5 text-[11px] text-theme-text shrink-0"
                onSubmit={handleCutoffSubmit}
              >
                <label
                  className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted"
                  htmlFor="proveedores-master-cutoff"
                >
                  Corte
                </label>
                <input
                  id="proveedores-master-cutoff"
                  required
                  type="date"
                  value={cutoffInput}
                  onChange={(event) => setCutoffInput(event.target.value)}
                  className="h-8 rounded-md border border-theme-border bg-theme-bg px-2 text-xs"
                />
                <button
                  className="h-8 rounded-md bg-theme-accent px-3 text-xs font-semibold text-white"
                  type="submit"
                >
                  Aplicar
                </button>
              </form>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5 rounded-xl border border-theme-border bg-theme-surface/75 px-3.5 py-2.5 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
            <div className="flex shrink-0 items-center gap-2">
              <h1 className="text-sm font-bold tracking-tight text-theme-text">
                {activeSection.label}
              </h1>
              {selectedSupplier && (
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
                    selectedSupplier.is_active
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  )}
                  title={selectedSupplier.rut ? `RUT ${selectedSupplier.rut}` : undefined}
                >
                  {selectedSupplier.is_active ? 'Activo' : 'Inactivo'}
                </span>
              )}
            </div>

            <div className="min-w-0 flex-1 max-w-xl">
              <LocalCombobox
                value={selectedSupplierId}
                onChange={handleSupplierChange}
                options={supplierOptions}
                placeholder={`Buscar proveedor (${initialSuppliers.length} disponibles)...`}
                emptyText="Sin proveedores coincidentes"
                clearable
                className="h-8 rounded-lg border border-theme-border bg-theme-bg/70 px-3 text-xs font-medium"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <PortalPeriodSelector
              mode={periodMode}
              onChange={handlePeriodChange}
              label="Período"
            />
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-theme-border/70 bg-theme-bg/50 px-2.5 py-1.5 text-[11px] font-medium text-theme-text-muted whitespace-nowrap">
              <CalendarRange className="h-3.5 w-3.5 text-theme-text-muted/75" />
              <span>
                {resolvedPeriod.from} — {resolvedPeriod.to}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Área principal de trabajo extendida hasta la parte inferior */}
      <div className="flex flex-1 flex-col min-h-0">
        {isCommercialIntelligence ? (
          <>
            <div
              className={
                activeTab === 'crecimiento-comercial'
                  ? 'flex min-h-0 flex-1 flex-col gap-2'
                  : 'hidden'
              }
            >
              <GrowthPanel
                supplierId={selectedSupplierId}
                canViewSales={canViewSales}
                defaultTo={resolvedPeriod.to}
                cutoffDate={appliedCutoff}
                hideHeader
                isVisible={activeTab === 'crecimiento-comercial'}
                cacheScope={cacheScope}
              />
            </div>
            <div
              className={
                activeTab === 'compras-stock'
                  ? 'flex min-h-0 flex-1 flex-col gap-2'
                  : 'hidden'
              }
            >
              <PurchasesStockPanel
                supplierId={selectedSupplierId}
                supplierName={selectedSupplier?.business_name ?? null}
                supplierRut={selectedSupplier?.rut ?? null}
                cutoffDate={appliedCutoff}
                canViewSales={canViewSales}
                isVisible={activeTab === 'compras-stock'}
                cacheScope={cacheScope}
                prefetcher={purchasesPrefetcher}
              />
            </div>
          </>
        ) : activeSection.id === 'ventas-zonificadas' ? (
          <ZonedSalesPanel
            supplierId={selectedSupplierId}
            supplierName={selectedSupplier?.business_name ?? null}
            dateFrom={resolvedPeriod.from}
            dateTo={resolvedPeriod.to}
            canViewSales={canViewSales}
          />
        ) : activeSection.id === 'inventario-quiebres' ? (
          <ContinuityPanel
            supplierId={selectedSupplierId}
            dateFrom={resolvedPeriod.from}
            dateTo={resolvedPeriod.to}
            canViewSales={canViewSales}
          />
        ) : (
          <section className="flex flex-1 flex-col justify-center rounded-xl border border-dashed border-theme-border bg-theme-surface/50 p-6">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-theme-border bg-theme-bg/70 text-theme-text-muted">
                <ActiveIcon className="h-4 w-4" />
              </div>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-theme-text">{activeSection.label}</h2>
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                    <Clock className="h-3 w-3" />
                    Pendiente de implementación
                  </span>
                </div>
                <p className="text-xs text-theme-text-muted">{activeSection.description}</p>
                <p className="pt-1 text-xs text-theme-text-muted/85">
                  {selectedSupplier
                    ? `Contexto listo para ${selectedSupplier.business_name}${selectedSupplier.rut ? ` (RUT ${selectedSupplier.rut})` : ''} en el período ${resolvedPeriod.from} — ${resolvedPeriod.to}. Esta vista se habilitará en una etapa posterior.`
                    : `Seleccione un proveedor y un período para preparar el contexto de trabajo. Esta sección se encuentra pendiente de implementación.`}
                </p>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
