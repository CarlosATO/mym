'use client'

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useSearchParams } from 'next/navigation'
import { CalendarRange, Clock, RefreshCw } from 'lucide-react'
import type { Supplier } from '@/app/actions/adquisiciones/suppliers'
import { getPortalPeriod, type PortalPeriodMode } from '@/app/actions/portal/periods'
import { useModuleSubItemSelectRegister } from '@/components/layout/module-shell-subnav-context'
import { PortalPeriodSelector } from '@/components/portal/portal-period-selector'
import { LocalCombobox, type ComboboxOption } from '@/components/ui/local-combobox'
import { cn } from '@/lib/utils'
import {
  buildProviderContextPrefix,
  buildProviderCutoffKey,
  buildProviderPeriodRangeKey,
  createGrowthPrefetchController,
} from '@/modules/proveedores/lib/growth-prefetch'
import { getGrowthWindows } from '@/modules/proveedores/lib/growth-territory'
import { resolveProveedorSection } from '@/modules/proveedores/lib/navigation'
import { ZonedSalesPanel } from '@/modules/proveedores/components/zoned-sales-panel'
import { GrowthPanel } from '@/modules/proveedores/components/growth-panel'
import { ContinuityPanel } from '@/modules/proveedores/components/continuity-panel'
import { PurchasesStockPanel } from '@/modules/proveedores/components/purchases-stock-panel'

const getServerCacheRevision = () => 0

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
  const searchParams = useSearchParams()
  const [prefetcher] = useState(() => createGrowthPrefetchController())
  const cacheRevision = useSyncExternalStore(prefetcher.subscribe, prefetcher.getRevision, getServerCacheRevision)
  const [locationSearch, setLocationSearch] = useState(() => searchParams.toString())
  const registerSubItemSelect = useModuleSubItemSelectRegister()

  const locationParams = useMemo(() => new URLSearchParams(locationSearch), [locationSearch])
  const activeSection = resolveProveedorSection(locationParams.get('seccion'))
  const selectedSupplierId = locationParams.get('proveedor') ?? ''
  const periodMode = resolvePeriodMode(locationParams.get('periodo'))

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
  const activeTab = resolveCommercialTab(locationParams.get('tab'))
  const [cutoffInput, setCutoffInput] = useState(resolvedPeriod.to)
  const [appliedCutoff, setAppliedCutoff] = useState(resolvedPeriod.to)
  const [refreshNonce, setRefreshNonce] = useState(0)

  const activeCacheContext = useMemo(() => {
    if (isCommercialIntelligence) {
      if (activeTab === 'compras-stock') {
        return { view: 'compra-stock', periodKey: buildProviderCutoffKey(appliedCutoff) }
      }
      const growthPeriod = getGrowthWindows(appliedCutoff).secondSemester
      return {
        view: 'distribucion',
        periodKey: buildProviderPeriodRangeKey(growthPeriod.from, growthPeriod.to),
      }
    }
    if (activeSection.id === 'ventas-zonificadas') {
      return {
        view: 'ventas-zonificadas',
        periodKey: buildProviderPeriodRangeKey(resolvedPeriod.from, resolvedPeriod.to),
      }
    }
    if (activeSection.id === 'inventario-quiebres') {
      return {
        view: 'inventario-quiebres',
        periodKey: buildProviderPeriodRangeKey(resolvedPeriod.from, resolvedPeriod.to),
      }
    }
    return null
  }, [isCommercialIntelligence, activeTab, appliedCutoff, activeSection.id, resolvedPeriod.from, resolvedPeriod.to])

  const activeCachePrefix = activeCacheContext
    ? buildProviderContextPrefix({
        cacheScope,
        supplierId: selectedSupplierId,
        periodKey: activeCacheContext.periodKey,
        view: activeCacheContext.view,
      })
    : null
  const sharedOverviewPrefix = activeCacheContext && (activeCacheContext.view === 'distribucion' || activeCacheContext.view === 'inventario-quiebres')
    ? buildProviderContextPrefix({
        cacheScope,
        supplierId: selectedSupplierId,
        periodKey: activeCacheContext.periodKey,
        view: 'comercial',
      })
    : null
  const lastUpdatedAt = (() => {
    if (cacheRevision < 0 || !activeCachePrefix) return null
    const activeUpdated = prefetcher.getLatestUpdatedAt(activeCachePrefix)
    const sharedUpdated = sharedOverviewPrefix ? prefetcher.getLatestUpdatedAt(sharedOverviewPrefix) : null
    return Math.max(activeUpdated ?? 0, sharedUpdated ?? 0) || null
  })()
  const updatedLabel = lastUpdatedAt
    ? `Actualizado ${new Date(lastUpdatedAt).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })}`
    : 'Sin actualizar'

  const handleSubItemSelect = useCallback((selection: { href: string }) => {
    if (typeof window === 'undefined') return false
    const target = new URL(selection.href, window.location.origin)
    if (target.pathname !== window.location.pathname) return false
    const current = new URL(window.location.href)
    for (const key of ['proveedor', 'periodo']) {
      const currentValue = current.searchParams.get(key)
      if (currentValue && !target.searchParams.has(key)) target.searchParams.set(key, currentValue)
    }
    prefetcher.cancelPending()
    window.history.replaceState(
      window.history.state,
      '',
      `${target.pathname}${target.search}${target.hash}`,
    )
    setLocationSearch(target.search.replace(/^\?/, ''))
    return true
  }, [prefetcher])

  useEffect(() => {
    if (!registerSubItemSelect) return
    return registerSubItemSelect(handleSubItemSelect)
  }, [registerSubItemSelect, handleSubItemSelect])

  useEffect(() => {
    function handlePopState() {
      prefetcher.cancelPending()
      setLocationSearch(window.location.search.replace(/^\?/, ''))
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [prefetcher])

  useEffect(() => () => {
    prefetcher.cancelPending()
  }, [prefetcher])

  useEffect(() => {
    prefetcher.invalidateAll()
  }, [cacheScope, prefetcher])

  useEffect(() => {
    const onInvalidate = () => prefetcher.invalidateAll()
    window.addEventListener('proveedores:growth-invalidate', onInvalidate)
    window.addEventListener('bsale-sync-updated', onInvalidate)
    return () => {
      window.removeEventListener('proveedores:growth-invalidate', onInvalidate)
      window.removeEventListener('bsale-sync-updated', onInvalidate)
    }
  }, [prefetcher])

  // Cancelar cola pendiente cuando cambia proveedor o fecha de corte.
  useEffect(() => {
    prefetcher.cancelPending()
  }, [selectedSupplierId, appliedCutoff, prefetcher])

  function replaceQuery(updates: Record<string, string | null>) {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    Object.entries(updates).forEach(([key, value]) => {
      if (!value) {
        params.delete(key)
      } else {
        params.set(key, value)
      }
    })
    const query = params.toString()
    window.history.replaceState(
      window.history.state,
      '',
      query ? `${window.location.pathname}?${query}` : window.location.pathname,
    )
    setLocationSearch(query)
  }

  function handleRefresh() {
    prefetcher.cancelPending()
    if (activeCachePrefix) prefetcher.invalidatePrefix(activeCachePrefix)
    if (sharedOverviewPrefix) prefetcher.invalidatePrefix(sharedOverviewPrefix)
    setRefreshNonce(value => value + 1)
  }

  function handleSupplierChange(supplierId: string) {
    replaceQuery({ proveedor: supplierId || null })
  }

  function handlePeriodChange(mode: PortalPeriodMode) {
    replaceQuery({ periodo: mode })
  }

  function handleCutoffSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!cutoffInput) return
    setAppliedCutoff(cutoffInput)
  }

  const ActiveIcon = activeSection.icon

  return (
    <div className="flex min-h-[calc(100vh-6.25rem)] w-full flex-col gap-3">
      {/* Tarjeta superior unificada para Comercial o encabezado de otras secciones */}
      {isCommercialIntelligence ? (
        <div className="flex flex-col gap-2.5 rounded-xl border border-theme-border bg-theme-surface/75 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-bold tracking-tight text-theme-text">
                  Comercial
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
              <span className="hidden whitespace-nowrap text-[10.5px] font-medium text-theme-text-muted/75 sm:inline">
                {updatedLabel}
              </span>
              <button
                type="button"
                onClick={handleRefresh}
                title="Actualizar datos de esta vista"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-theme-border bg-theme-surface px-2.5 text-xs font-semibold text-theme-text-muted transition-colors hover:bg-theme-text/5 hover:text-theme-text"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Actualizar
              </button>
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
            <span className="hidden whitespace-nowrap text-[10.5px] font-medium text-theme-text-muted/75 sm:inline">
              {updatedLabel}
            </span>
            <button
              type="button"
              onClick={handleRefresh}
              title="Actualizar datos de esta vista"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-theme-border bg-theme-surface px-2.5 text-xs font-semibold text-theme-text-muted transition-colors hover:bg-theme-text/5 hover:text-theme-text"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Actualizar
            </button>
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
                prefetcher={prefetcher}
                refreshNonce={refreshNonce}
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
                prefetcher={prefetcher}
                refreshNonce={refreshNonce}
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
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
          />
        ) : activeSection.id === 'inventario-quiebres' ? (
          <ContinuityPanel
            supplierId={selectedSupplierId}
            dateFrom={resolvedPeriod.from}
            dateTo={resolvedPeriod.to}
            canViewSales={canViewSales}
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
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
