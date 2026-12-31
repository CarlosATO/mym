'use client'

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Clock, RefreshCw } from 'lucide-react'
import type { Supplier } from '@/app/actions/adquisiciones/suppliers'
import { useModuleSubItemSelectRegister } from '@/components/layout/module-shell-subnav-context'
import { LocalCombobox, type ComboboxOption } from '@/components/ui/local-combobox'
import { todayInSantiago } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import {
  buildProviderContextPrefix,
  buildProviderPeriodRangeKey,
  createGrowthPrefetchController,
} from '@/modules/proveedores/lib/growth-prefetch'
import {
  getDefaultProviderRange,
  getRangePreset,
  resolveProviderBaseWindow,
  validateProviderRange,
  type ProviderDateRange,
  type RangePresetId,
} from '@/modules/proveedores/lib/purchases-sales-series'
import { resolveProveedorSection } from '@/modules/proveedores/lib/navigation'
import { ZonedSalesPanel } from '@/modules/proveedores/components/zoned-sales-panel'
import {
  GrowthPanel,
  type GrowthTerritoryView,
} from '@/modules/proveedores/components/growth-panel'
import { ContinuityPanel } from '@/modules/proveedores/components/continuity-panel'
import { PurchasesStockPanel } from '@/modules/proveedores/components/purchases-stock-panel'
import { UtilityPanel } from '@/modules/proveedores/components/utility-panel'

const getServerCacheRevision = () => 0
const LOCATION_SEARCH_EVENT = 'mym:location-search-change'

function notifyLocationSearchChange() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LOCATION_SEARCH_EVENT))
}

type CommercialIntelligenceTab = 'crecimiento-comercial' | 'compras-stock'

const RANGE_PRESETS: Array<{ id: RangePresetId; label: string; title: string }> = [
  { id: '12M', label: '12M', title: 'Últimos 12 meses' },
  { id: '6M', label: '6M', title: 'Últimos 6 meses' },
  { id: '3M', label: '3M', title: 'Últimos 3 meses' },
]

function resolveCommercialTab(value: string | null): CommercialIntelligenceTab {
  return value === 'compras-stock' ? 'compras-stock' : 'crecimiento-comercial'
}

interface ProveedoresWorkspaceProps {
  initialSuppliers: Supplier[]
  canViewSales: boolean
  cacheScope?: string
}

function formatSupplierOptionLabel(supplier: Supplier): string {
  const name = supplier.business_name.trim()
  const fantasy = supplier.fantasy_name?.trim()
  const hasDistinctFantasy = fantasy && fantasy.toLowerCase() !== name.toLowerCase()
  const rutPart = supplier.rut ? ` · ${supplier.rut}` : ''
  return hasDistinctFantasy ? `${name} (${fantasy})${rutPart}` : `${name}${rutPart}`
}

function parseRangeFromSearch(
  search: string,
  fallback: ProviderDateRange,
): ProviderDateRange {
  const params = new URLSearchParams(search)
  const from = params.get('desde')?.trim() ?? ''
  const to = params.get('hasta')?.trim() ?? ''
  const validation = validateProviderRange(from, to)
  return validation.ok ? { from, to } : fallback
}

export function ProveedoresWorkspace({ initialSuppliers, canViewSales, cacheScope = 'default' }: ProveedoresWorkspaceProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const routerSearch = searchParams.toString()
  const [prefetcher] = useState(() => createGrowthPrefetchController())
  const cacheRevision = useSyncExternalStore(prefetcher.subscribe, prefetcher.getRevision, getServerCacheRevision)
  const [locationSearch, setLocationSearch] = useState(() => routerSearch)
  const [lastRouterSearch, setLastRouterSearch] = useState(routerSearch)

  // Si Next navega la misma ruta por fuera del workspace (Link, popstate, router.replace),
  // adoptamos el query string del router sin pisar actualizaciones locales pendientes.
  if (routerSearch !== lastRouterSearch) {
    setLastRouterSearch(routerSearch)
    if (routerSearch !== locationSearch) setLocationSearch(routerSearch)
  }
  const registerSubItemSelect = useModuleSubItemSelectRegister()
  const today = useMemo(() => todayInSantiago(), [])
  const defaultRange = useMemo(() => getDefaultProviderRange(today), [today])

  const locationParams = useMemo(() => new URLSearchParams(locationSearch), [locationSearch])
  const activeSection = resolveProveedorSection(locationParams.get('seccion'))
  const selectedSupplierId = locationParams.get('proveedor') ?? ''
  const activeRange = useMemo(
    () => parseRangeFromSearch(locationSearch, defaultRange),
    [locationSearch, defaultRange],
  )
  const rangeKey = buildProviderPeriodRangeKey(activeRange.from, activeRange.to)
  const baseWindow = useMemo(
    () => resolveProviderBaseWindow(activeRange, defaultRange),
    [activeRange, defaultRange],
  )
  const baseWindowKey = buildProviderPeriodRangeKey(baseWindow.from, baseWindow.to)
  const activePreset = RANGE_PRESETS.find((preset) => {
    const presetRange = getRangePreset(preset.id, today)
    return presetRange.from === activeRange.from && presetRange.to === activeRange.to
  })?.id ?? null
  const [draftFrom, setDraftFrom] = useState(activeRange.from)
  const [draftTo, setDraftTo] = useState(activeRange.to)
  const [rangeError, setRangeError] = useState<string | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [territoryView, setTerritoryView] = useState<GrowthTerritoryView>('AMBOS')
  const [totalComparisonRequest, setTotalComparisonRequest] = useState(0)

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

  const isCommercialIntelligence =
    activeSection.id === 'inteligencia-comercial' || activeSection.id === 'oportunidades-comerciales'
  const activeTab = resolveCommercialTab(locationParams.get('tab'))

  const activeCacheContext = useMemo(() => {
    if (isCommercialIntelligence) {
      if (activeTab === 'compras-stock') {
        return { view: 'compra-stock', periodKey: baseWindowKey }
      }
      return { view: 'distribucion', periodKey: rangeKey }
    }
    if (activeSection.id === 'ventas-zonificadas') {
      return { view: 'ventas-zonificadas', periodKey: rangeKey }
    }
    if (activeSection.id === 'inventario-quiebres') {
      return { view: 'inventario-quiebres', periodKey: rangeKey }
    }
    if (activeSection.id === 'utilidad') {
      return { view: 'utilidad', periodKey: 'current' }
    }
    return null
  }, [isCommercialIntelligence, activeTab, activeSection.id, rangeKey, baseWindowKey])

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

  const applyLocationSearch = useCallback((nextParams: URLSearchParams) => {
    if (typeof window === 'undefined') return
    const query = nextParams.toString()
    const nextUrl = query ? `${window.location.pathname}?${query}` : window.location.pathname
    prefetcher.cancelPending()
    // URL inmediata para el workspace/breadcrumb y sincronización con el router de Next
    // para que un Server Action o re-render posterior no restaure el query anterior.
    window.history.replaceState(window.history.state, '', nextUrl)
    notifyLocationSearchChange()
    setLocationSearch(query)
    router.replace(nextUrl, { scroll: false })
  }, [prefetcher, router])

  const handleSubItemSelect = useCallback((selection: { href: string }) => {
    if (typeof window === 'undefined') return false
    const target = new URL(selection.href, window.location.origin)
    if (target.pathname !== window.location.pathname) return false
    const current = new URL(window.location.href)
    const preservedValues: Record<string, string> = {
      proveedor: current.searchParams.get('proveedor') ?? selectedSupplierId,
      desde: current.searchParams.get('desde') ?? activeRange.from,
      hasta: current.searchParams.get('hasta') ?? activeRange.to,
    }
    for (const key of ['proveedor', 'desde', 'hasta']) {
      const value = preservedValues[key]
      if (value && !target.searchParams.has(key)) target.searchParams.set(key, value)
    }
    applyLocationSearch(target.searchParams)
    return true
  }, [applyLocationSearch, selectedSupplierId, activeRange.from, activeRange.to])

  useEffect(() => {
    if (!registerSubItemSelect) return
    return registerSubItemSelect(handleSubItemSelect)
  }, [registerSubItemSelect, handleSubItemSelect])

  useEffect(() => {
    function handlePopState() {
      prefetcher.cancelPending()
      const nextSearch = window.location.search.replace(/^\?/, '')
      setLocationSearch(nextSearch)
      const nextRange = parseRangeFromSearch(nextSearch, defaultRange)
      setDraftFrom(nextRange.from)
      setDraftTo(nextRange.to)
      setRangeError(null)
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [prefetcher, defaultRange])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const current = new URL(window.location.href)
    let changed = false
    if (!current.searchParams.get('desde')) {
      current.searchParams.set('desde', activeRange.from)
      changed = true
    }
    if (!current.searchParams.get('hasta')) {
      current.searchParams.set('hasta', activeRange.to)
      changed = true
    }
    if (changed) {
      const nextUrl = `${current.pathname}?${current.searchParams.toString()}${current.hash}`
      window.history.replaceState(window.history.state, '', nextUrl)
      notifyLocationSearchChange()
      router.replace(nextUrl, { scroll: false })
    }
  }, [activeRange.from, activeRange.to, router])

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

  // Cancelar cola pendiente cuando cambia proveedor o rango de fechas.
  useEffect(() => {
    prefetcher.cancelPending()
  }, [selectedSupplierId, rangeKey, prefetcher])

  function replaceQuery(updates: Record<string, string | null>) {
    if (typeof window === 'undefined') return
    const liveParams = new URLSearchParams(window.location.search)
    const stateParams = new URLSearchParams(locationSearch)
    const merged = new URLSearchParams(liveParams)
    // La vista visible manda sobre sección/tab; proveedor y fechas se conservan
    // desde la URL viva y se completan con el estado local.
    for (const key of ['seccion', 'tab', 'proveedor', 'desde', 'hasta']) {
      const liveValue = liveParams.get(key)
      const stateValue = stateParams.get(key)
      const value = key === 'seccion' || key === 'tab'
        ? (stateValue ?? liveValue)
        : (liveValue ?? stateValue)
      if (value) merged.set(key, value)
      else merged.delete(key)
    }
    Object.entries(updates).forEach(([key, value]) => {
      if (!value) {
        merged.delete(key)
      } else {
        merged.set(key, value)
      }
    })
    applyLocationSearch(merged)
  }

  function handleRefresh() {
    prefetcher.cancelPending()
    prefetcher.invalidateAll()
    setRefreshNonce(value => value + 1)
  }

  function handleSupplierChange(supplierId: string) {
    replaceQuery({
      proveedor: supplierId || null,
      desde: activeRange.from,
      hasta: activeRange.to,
    })
  }

  function applyRange(nextRange: ProviderDateRange): boolean {
    const validation = validateProviderRange(nextRange.from, nextRange.to)
    if (!validation.ok) {
      setRangeError(validation.error)
      return false
    }
    setRangeError(null)
    setDraftFrom(nextRange.from)
    setDraftTo(nextRange.to)
    const liveParams = typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search)
      : null
    const section = liveParams?.get('seccion') ?? locationParams.get('seccion')
    const tab = liveParams?.get('tab') ?? locationParams.get('tab')
    replaceQuery({
      ...(section ? { seccion: section } : {}),
      ...(tab ? { tab } : {}),
      desde: nextRange.from,
      hasta: nextRange.to,
    })
    return true
  }

  function handleRangeSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    applyRange({ from: draftFrom, to: draftTo })
  }

  function handlePreset(preset: RangePresetId) {
    applyRange(getRangePreset(preset, today))
  }

  const ActiveIcon = activeSection.icon
  const showDistribucion = isCommercialIntelligence && activeTab === 'crecimiento-comercial'
  const showComprasStock = isCommercialIntelligence && activeTab === 'compras-stock'
  const showZonedSales = activeSection.id === 'ventas-zonificadas'
  const showContinuity = activeSection.id === 'inventario-quiebres'
  const showUtility = activeSection.id === 'utilidad'
  const showPendingSection =
    !showDistribucion && !showComprasStock && !showZonedSales && !showContinuity && !showUtility

  return (
    <div className="flex min-h-[calc(100vh-6.25rem)] w-full flex-col gap-3">
      {/* Barra superior unificada para todas las vistas de Comercial */}
      <div className="flex flex-col gap-2 rounded-xl border border-theme-border bg-theme-surface/75 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="text-sm font-bold tracking-tight text-theme-text">
              {isCommercialIntelligence ? 'Comercial' : activeSection.label}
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

          <div className="flex min-w-[260px] flex-1 flex-wrap items-center justify-end gap-2">
            <div className="min-w-[210px] max-w-md flex-1">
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

            {!showUtility && (
            <form
              className="flex flex-wrap items-center gap-1.5 text-[11px] text-theme-text"
              onSubmit={handleRangeSubmit}
            >
              <label
                className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted"
                htmlFor="proveedores-master-from"
              >
                Desde
              </label>
              <input
                id="proveedores-master-from"
                required
                type="date"
                value={draftFrom}
                onChange={(event) => {
                  setDraftFrom(event.target.value)
                  setRangeError(null)
                }}
                className="h-8 rounded-md border border-theme-border bg-theme-bg px-2 text-xs"
              />
              <label
                className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted"
                htmlFor="proveedores-master-to"
              >
                Hasta
              </label>
              <input
                id="proveedores-master-to"
                required
                type="date"
                value={draftTo}
                onChange={(event) => {
                  setDraftTo(event.target.value)
                  setRangeError(null)
                }}
                className="h-8 rounded-md border border-theme-border bg-theme-bg px-2 text-xs"
              />
              <div
                role="group"
                aria-label="Atajos de rango"
                className="inline-flex items-center rounded-md border border-theme-border bg-theme-bg/60 p-0.5"
              >
                {RANGE_PRESETS.map((preset) => {
                  const isActive = activePreset === preset.id
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      title={preset.title}
                      aria-pressed={isActive}
                      onClick={() => handlePreset(preset.id)}
                      className={cn(
                        'h-7 rounded px-1.5 text-[10.5px] font-semibold transition-colors',
                        isActive
                          ? 'bg-theme-accent text-white'
                          : 'text-theme-text-muted hover:bg-theme-surface hover:text-theme-text',
                      )}
                    >
                      {preset.label}
                    </button>
                  )
                })}
              </div>
              <button
                className="h-8 rounded-md bg-theme-accent px-3 text-xs font-semibold text-white"
                type="submit"
              >
                Aplicar
              </button>
            </form>
            )}

            {showDistribucion && (
              <div className="flex shrink-0 items-center gap-1">
                <div
                  role="group"
                  aria-label="Territorio"
                  className="inline-flex h-8 items-center rounded-md border border-theme-border bg-theme-bg/60 p-0.5"
                >
                  {(['NORTE', 'SUR', 'AMBOS'] as const).map((zone) => (
                    <button
                      key={zone}
                      type="button"
                      aria-pressed={territoryView === zone}
                      onClick={() => setTerritoryView(zone)}
                      className={cn(
                        'h-7 rounded px-2 text-[11px] font-semibold transition-colors',
                        territoryView === zone
                          ? 'bg-theme-accent text-white'
                          : 'text-theme-text-muted hover:text-theme-text',
                      )}
                    >
                      {zone === 'NORTE' ? 'Norte' : zone === 'SUR' ? 'Sur' : 'Ambos'}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setTotalComparisonRequest((value) => value + 1)}
                  disabled={!selectedSupplierId}
                  className="h-8 shrink-0 rounded-md border border-theme-accent/50 bg-theme-accent/10 px-2.5 text-[11px] font-semibold text-theme-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Total
                </button>
              </div>
            )}

            <span
              className="hidden w-[160px] shrink-0 justify-end whitespace-nowrap text-right text-[10.5px] font-medium tabular-nums text-theme-text-muted/75 sm:inline-flex"
              title={updatedLabel}
            >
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

        {!showUtility && rangeError && (
          <p role="alert" className="text-[10.5px] font-medium text-red-600 dark:text-red-400">
            {rangeError}
          </p>
        )}
        {!showUtility && activeRange.from < '2026-01-01' && (
          <p className="text-[10.5px] leading-snug text-theme-text-muted">
            Cobertura: compras y quiebres están disponibles desde 2026-01-01. Las ventas pueden incluir registros anteriores dispersos.
          </p>
        )}
      </div>

      {/* Área principal: las 4 vistas permanecen montadas para conservar estado y caché */}
      <div className="flex flex-1 flex-col min-h-0">
        <div
          className={
            showDistribucion
              ? 'flex min-h-0 flex-1 flex-col gap-2'
              : 'hidden'
          }
        >
          <GrowthPanel
            supplierId={selectedSupplierId}
            canViewSales={canViewSales}
            rangeFrom={activeRange.from}
            rangeTo={activeRange.to}
            territoryView={territoryView}
            totalComparisonRequest={totalComparisonRequest}
            hideHeader
            isVisible={showDistribucion}
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
          />
        </div>
        <div
          className={
            showComprasStock
              ? 'flex min-h-0 flex-1 flex-col gap-2'
              : 'hidden'
          }
        >
          <PurchasesStockPanel
            supplierId={selectedSupplierId}
            supplierName={selectedSupplier?.business_name ?? null}
            supplierRut={selectedSupplier?.rut ?? null}
            dateFrom={activeRange.from}
            dateTo={activeRange.to}
            canViewSales={canViewSales}
            isVisible={showComprasStock}
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
          />
        </div>
        <div
          className={
            showZonedSales
              ? 'flex min-h-0 flex-1 flex-col gap-2'
              : 'hidden'
          }
        >
          <ZonedSalesPanel
            supplierId={selectedSupplierId}
            supplierName={selectedSupplier?.business_name ?? null}
            dateFrom={activeRange.from}
            dateTo={activeRange.to}
            canViewSales={canViewSales}
            isVisible={showZonedSales}
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
          />
        </div>
        <div
          className={
            showContinuity
              ? 'flex min-h-0 flex-1 flex-col gap-2'
              : 'hidden'
          }
        >
          <ContinuityPanel
            supplierId={selectedSupplierId}
            dateFrom={activeRange.from}
            dateTo={activeRange.to}
            canViewSales={canViewSales}
            isVisible={showContinuity}
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
          />
        </div>
        <div
          className={
            showUtility
              ? 'flex min-h-0 flex-1 flex-col gap-2'
              : 'hidden'
          }
        >
          <UtilityPanel
            key={selectedSupplierId || 'no-supplier'}
            supplierId={selectedSupplierId}
            supplierName={selectedSupplier?.business_name ?? null}
            canViewSales={canViewSales}
            isVisible={showUtility}
            cacheScope={cacheScope}
            prefetcher={prefetcher}
            refreshNonce={refreshNonce}
          />
        </div>
        {showPendingSection && (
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
                    ? `Contexto listo para ${selectedSupplier.business_name}${selectedSupplier.rut ? ` (RUT ${selectedSupplier.rut})` : ''} en el período ${activeRange.from} — ${activeRange.to}. Esta vista se habilitará en una etapa posterior.`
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
