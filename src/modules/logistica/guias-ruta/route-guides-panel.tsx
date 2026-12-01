'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
import { getRouteGuides, searchRouteGuides, getRouteGuideCatalogOptions, getRouteGuidesProfitabilitySummaryV1, getRouteInvoiceDraftRows, saveRouteGuideDraft, dispatchRouteGuideAction, deleteRouteGuideDraftAction, RouteSaveDuplicateWarning, RouteDuplicateInvoice, RouteGuideProfitabilitySummaryV1 } from '@/app/actions/logistica/guias-ruta';
import { RouteGuidesTrayTable } from './components/route-guides-tray-table';
import { RouteGuidesTraySkeleton } from './components/route-guide-skeletons';
import { RouteGuideForm } from './components/route-guide-form';
import { RouteGuideDetailPanel } from './components/route-guide-detail-panel';
import { useRouteGuideDetailCache } from './hooks/use-route-guide-detail-cache';
import { RouteGuideProfitabilityCache } from './utils/route-guide-profitability-cache';
import { Plus, Search, X } from 'lucide-react';
import { CatalogOptions, RouteGuide, RouteGuideItem } from './types';
import { toast } from 'sonner';

// Shapes passed back to the form via re-throw (success path with warnings)
export type { RouteSaveDuplicateWarning, RouteDuplicateInvoice };

const ROUTE_OPEN_PERF_STORAGE_KEY = 'mym.route-open-performance';

type RouteOpenPerformance = {
  startedAt: number;
  navigationMs: number;
  phases: Record<string, number>;
  formReadyMs?: number;
};

export function RouteGuidesPanel() {
  const searchParams = useSearchParams();
  const requestedInvoiceIds = searchParams.getAll('invoice_bsale_id')
    .map(Number)
    .filter(Number.isSafeInteger);
  const hasInvoiceHandoff = requestedInvoiceIds.length > 0;
  const [guides, setGuides] = useState<any[]>([]);
  const [catalogs, setCatalogs] = useState<CatalogOptions | null>(null);
  const [isCatalogsLoading, setIsCatalogsLoading] = useState(false);
  const catalogsPromiseRef = useRef<Promise<CatalogOptions | null> | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState<'ALL' | 'DRAFT' | 'DISPATCHED'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [isSearchTruncated, setIsSearchTruncated] = useState(false);
  const searchRequestIdRef = useRef(0);
  
  const [activeView, setActiveView] = useState<'TRAY' | 'NEW' | 'EDIT' | 'DETAIL'>('TRAY');
  const [selectedGuideId, setSelectedGuideId] = useState<string | null>(null);
  const [formSessionId, setFormSessionId] = useState<string>('');
  const [profitabilityByGuide, setProfitabilityByGuide] = useState<Record<string, RouteGuideProfitabilitySummaryV1 | null>>({});
  const [selectedInvoiceItems, setSelectedInvoiceItems] = useState<RouteGuideItem[] | undefined>();
  const routeInvoiceHandoffStartedRef = useRef(false);

  // Operations State
  const [isSaving, setIsSaving] = useState(false);
  const [isDispatching, setIsDispatching] = useState(false);

  const { cache, loadingIds, error, fetchDetail, invalidateCache } = useRouteGuideDetailCache();
  const profitabilityCacheRef = useRef<RouteGuideProfitabilityCache>(new RouteGuideProfitabilityCache());
  const activeCompanyIdRef = useRef<string | null>(null);
  const routeOpenPerformanceRef = useRef<RouteOpenPerformance | null>(null);

  const printRouteOpenSummary = useCallback(() => {
    const measurement = routeOpenPerformanceRef.current;
    if (measurement?.formReadyMs == null) return;
    console.table({
      navigation: `${measurement.navigationMs} ms`,
      invoiceRead: measurement.phases.invoiceRead == null ? 'pending' : `${measurement.phases.invoiceRead} ms`,
      catalogs: measurement.phases.catalogs == null ? 'pending' : `${measurement.phases.catalogs} ms`,
      existingGuides: measurement.phases.existingGuides == null ? 'pending' : `${measurement.phases.existingGuides} ms`,
      profitability: measurement.phases.profitability == null ? 'pending' : `${measurement.phases.profitability} ms`,
      paymentCatalog: measurement.phases.paymentCatalog == null ? 'pending' : `${measurement.phases.paymentCatalog} ms`,
      totalToFormReady: `${measurement.formReadyMs} ms`,
    });
  }, []);

  const reportRouteOpenPhase = useCallback((phase: string, durationMs: number) => {
    const measurement = routeOpenPerformanceRef.current;
    if (!measurement) return;
    measurement.phases[phase] = Math.max(0, Math.round(durationMs));
    console.debug(`[route-open] ${phase} ${measurement.phases[phase]}ms`);
    if (measurement.formReadyMs != null) printRouteOpenSummary();
  }, [printRouteOpenSummary]);

  const reportRouteFormReady = useCallback(() => {
    const measurement = routeOpenPerformanceRef.current;
    if (!measurement || measurement.formReadyMs != null) return;
    measurement.formReadyMs = Math.max(0, Date.now() - measurement.startedAt);
    console.debug(`[route-open] form-ready ${measurement.formReadyMs}ms`);
    printRouteOpenSummary();
    try {
      sessionStorage.removeItem(ROUTE_OPEN_PERF_STORAGE_KEY);
    } catch {
      // Storage may be unavailable in privacy-restricted browser contexts.
    }
  }, [printRouteOpenSummary]);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'development') return;
    try {
      const raw = sessionStorage.getItem(ROUTE_OPEN_PERF_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { startedAt?: unknown };
      if (typeof parsed.startedAt !== 'number' || Date.now() - parsed.startedAt > 300_000) {
        sessionStorage.removeItem(ROUTE_OPEN_PERF_STORAGE_KEY);
        return;
      }
      routeOpenPerformanceRef.current = {
        startedAt: parsed.startedAt,
        navigationMs: Math.max(0, Date.now() - parsed.startedAt),
        phases: {},
      };
      console.debug(`[route-open] navigation ${routeOpenPerformanceRef.current.navigationMs}ms`);
    } catch {
      routeOpenPerformanceRef.current = null;
    }
  }, []);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) return;
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const handleSearchInputChange = useCallback((value: string) => {
    setSearchInput(value);
    if (!value.trim()) {
      setDebouncedSearch('');
    }
  }, []);

  const handleClearSearch = useCallback(() => {
    setSearchInput('');
    setDebouncedSearch('');
  }, []);

  const loadTray = useCallback(async () => {
    const start = performance.now();
    const requestId = ++searchRequestIdRef.current;
    const isActiveSearch = debouncedSearch.length > 0;
    if (isActiveSearch) {
      setIsSearching(true);
    } else {
      setIsSearching(false);
      setIsSearchTruncated(false);
    }
    try {
      const guidesStart = performance.now();
      let data: any[];
      let truncated = false;
      if (isActiveSearch) {
        const result = await searchRouteGuides({ query: debouncedSearch, status: filterStatus });
        data = result.guides;
        truncated = result.isTruncated;
      } else {
        data = await getRouteGuides({ status: filterStatus });
      }
      if (requestId !== searchRequestIdRef.current) return;
      reportRouteOpenPhase('existingGuides', performance.now() - guidesStart);

      const visibleGuides = data || [];
      const firstCompanyId = visibleGuides.find(g => g.company_id)?.company_id ?? null;
      if (firstCompanyId && activeCompanyIdRef.current && activeCompanyIdRef.current !== firstCompanyId) {
        profitabilityCacheRef.current.invalidateCompany(activeCompanyIdRef.current);
      }
      if (firstCompanyId) {
        activeCompanyIdRef.current = firstCompanyId;
      }

      setGuides(visibleGuides);
      setIsSearchTruncated(truncated);
      setIsSearching(false);

      if (visibleGuides.length === 0) {
        setProfitabilityByGuide({});
        reportRouteOpenPhase('profitability', 0);
        return;
      }

      const { cachedByGuideId, guidesToFetch } = profitabilityCacheRef.current.partitionGuides(visibleGuides);
      setProfitabilityByGuide(cachedByGuideId);

      if (guidesToFetch.length === 0) {
        reportRouteOpenPhase('profitability', 0);
        return;
      }

      const profitabilityStart = performance.now();
      const companyByGuideId = new Map(guidesToFetch.map(item => [item.id, item.companyId]));
      profitabilityCacheRef.current.markInFlight(guidesToFetch);

      void (async () => {
        try {
          const summaries = await getRouteGuidesProfitabilitySummaryV1(guidesToFetch.map(item => item.id));
          const summariesByGuide = new Map(summaries.map(summary => [summary.route_guide_id, summary]));

          for (const summary of summaries) {
            const companyId = companyByGuideId.get(summary.route_guide_id);
            if (companyId) {
              profitabilityCacheRef.current.set(companyId, summary.route_guide_id, summary);
            }
          }

          if (requestId !== searchRequestIdRef.current) return;
          setProfitabilityByGuide(prev => ({
            ...prev,
            ...Object.fromEntries(
              guidesToFetch.map(item => [item.id, summariesByGuide.get(item.id) ?? null])
            ),
          }));
        } catch (error) {
          console.warn('No se pudo cargar el resumen de rentabilidad V1:', error);
          if (requestId !== searchRequestIdRef.current) return;
          setProfitabilityByGuide(prev => ({
            ...prev,
            ...Object.fromEntries(guidesToFetch.map(item => [item.id, null])),
          }));
        } finally {
          profitabilityCacheRef.current.clearInFlight(guidesToFetch);
          reportRouteOpenPhase('profitability', performance.now() - profitabilityStart);
        }
      })();
    } catch (e: any) {
      if (requestId !== searchRequestIdRef.current) return;
      setIsSearching(false);
      toast.error('Error cargando guías de ruta: ' + e.message);
    } finally {
      if (process.env.NODE_ENV === 'development') {
        console.log('loadRouteGuides', Math.round(performance.now() - start), 'ms');
      }
    }
  }, [debouncedSearch, filterStatus, reportRouteOpenPhase]);

  const ensureCatalogs = useCallback(() => {
    if (catalogs) {
      reportRouteOpenPhase('catalogs', 0);
      return Promise.resolve(catalogs);
    }
    if (catalogsPromiseRef.current) return catalogsPromiseRef.current;

    setIsCatalogsLoading(true);
    const catalogsStart = performance.now();
    const promise = getRouteGuideCatalogOptions()
      .then(data => {
        setCatalogs(data);
        return data;
      })
      .catch((e: any) => {
        toast.error('Error cargando catálogos: ' + e.message);
        return null;
      })
      .finally(() => {
        reportRouteOpenPhase('catalogs', performance.now() - catalogsStart);
        catalogsPromiseRef.current = null;
        setIsCatalogsLoading(false);
      });
    catalogsPromiseRef.current = promise;
    return promise;
  }, [catalogs, reportRouteOpenPhase]);

  useEffect(() => {
    loadTray().finally(() => setIsLoading(false));
  }, [loadTray, filterStatus]);

  const handleOpenNew = () => {
    setActiveView('NEW');
    setSelectedGuideId(null);
    setFormSessionId(`new-${Date.now()}`);
    void ensureCatalogs();
  };

  useEffect(() => {
    const rawIds = searchParams.getAll('invoice_bsale_id');
    if (rawIds.length === 0) return;
    const ids = [...new Set(rawIds.map(Number).filter(Number.isSafeInteger))];
    if (ids.length === 0) return;
    if (routeInvoiceHandoffStartedRef.current) return;
    routeInvoiceHandoffStartedRef.current = true;
    // Read the form dependencies in parallel; the tray remains a background concern.
    void ensureCatalogs();
    const invoiceReadStart = performance.now();
    void getRouteInvoiceDraftRows(ids).then(items => {
      if (items.length !== ids.length) {
        throw new Error('Una o más facturas seleccionadas ya no están disponibles para crear la guía. Revisa si fueron incorporadas a otra guía.');
      }
      setSelectedInvoiceItems(items);
      handleOpenNew();
    }).catch(error => toast.error(error instanceof Error ? error.message : 'No se pudieron cargar las facturas.'))
      .finally(() => reportRouteOpenPhase('invoiceRead', performance.now() - invoiceReadStart));
  // The query string is the handoff contract from Preparación de Pedidos.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ensureCatalogs, searchParams, reportRouteOpenPhase]);

  const handleOpenDetail = async (id: string) => {
    setActiveView('DETAIL');
    setSelectedGuideId(id);
    try {
      await fetchDetail(id);
    } catch (err) {
      console.warn('Error al abrir detalle (capturado en UI):', err);
      // El error ya fue seteado en el hook (setError), así que la UI mostrará el panel rojo
    }
  };

  const handleCloseDetail = () => {
    setActiveView('TRAY');
    setSelectedGuideId(null);
  };

  const handleGuideEdited = useCallback(async (guideId: string) => {
    profitabilityCacheRef.current.invalidateGuide(guideId);
    // Recargar el detalle canónico desde la BD y actualizar la fila del listado.
    let updated: RouteGuide | null = null;
    try {
      updated = await fetchDetail(guideId, true);
    } catch (e) {
      toast.error('Los cambios fueron guardados, pero no pudimos actualizar la vista. Intenta recargar el detalle.');
      throw e;
    }
    if (updated) {
      // Actualizar la fila en el listado sin perder filtros/página/scroll
      setGuides(prev => prev.map(g => g.id === guideId ? { ...g, ...updated } : g));
    }
    // Respaldo: re-sincronizar la bandeja con el servidor
    try {
      await loadTray();
    } catch {
      // La fila local ya quedó actualizada; el respaldo es opcional
    }
  }, [fetchDetail, loadTray]);

  const handleEdit = () => {
    setActiveView('EDIT');
    setFormSessionId(`edit-${selectedGuideId}`);
    void ensureCatalogs();
  };

  const handleSaveDraft = async (guideData: any, itemsData: any[]) => {
    if (isSaving || isDispatching) throw new Error('Operación en progreso');
    setIsSaving(true);
    try {
      const res = await saveRouteGuideDraft(selectedGuideId, guideData, itemsData);

      if (!selectedGuideId) {
        setSelectedGuideId(res.id);
        setActiveView('EDIT');
        // Add new guide to local tray state to avoid full refetch
        const newGuide = {
          id: res.id,
          guide_number: res.guide_number,
          guide_date: guideData.guide_date,
          route_name_snapshot: guideData.route_name_snapshot || '',
          vehicle_name_snapshot: guideData.vehicle_name_snapshot || '',
          driver_name_snapshot: guideData.driver_name_snapshot || '',
          seller_name_snapshot: guideData.seller_name_snapshot || '',
          dispatcher_name_snapshot: guideData.dispatcher_name_snapshot || '',
          total_invoices: guideData.total_invoices || 0,
          total_amount: guideData.total_amount || 0,
          error_count: guideData.error_count || 0,
          duplicate_count: guideData.duplicate_count || 0,
          status: 'DRAFT',
        };
        setGuides(prev => [newGuide, ...prev]);
      } else {
        profitabilityCacheRef.current.invalidateGuide(res.id);
        // Update existing guide in tray
        setGuides(prev => prev.map(g => g.id === res.id ? {
          ...g,
          guide_number: res.guide_number || g.guide_number,
          ...guideData,
          guide_date: guideData.guide_date || g.guide_date,
        } : g));
      }

      toast.success(selectedGuideId ? 'Borrador actualizado' : `Borrador creado (${res.guide_number})`);

      return res;
    } catch (e: any) {
      throw e;
    } finally {
      setIsSaving(false);
    }
  };

  const handleDispatch = async (guideId: string): Promise<void> => {
    if (isSaving || isDispatching) return;
    setIsDispatching(true);
    try {
      await dispatchRouteGuideAction(guideId);
      toast.success('Guía despachada correctamente');

      // Update guide status locally instead of full refetch
      invalidateCache(guideId);
      profitabilityCacheRef.current.invalidateGuide(guideId);
      setGuides(prev => prev.map(g => g.id === guideId ? { ...g, status: 'DISPATCHED' } : g));
      handleCloseDetail();
    } catch (e: any) {
      throw e;
    } finally {
      setIsDispatching(false);
    }
  };

  const handleDeleteDraft = async (guideId: string, guideNumber: string) => {
    if (!window.confirm(`¿Eliminar borrador ${guideNumber}?\nEsta acción eliminará la guía y sus facturas.\nEl correlativo no se reutilizará.`)) {
      return;
    }
    
    try {
      await deleteRouteGuideDraftAction(guideId);
      toast.success('Borrador eliminado correctamente');
      
      if (selectedGuideId === guideId) {
        handleCloseDetail();
      }
      
      // Remove from local state instead of full refetch
      profitabilityCacheRef.current.invalidateGuide(guideId);
      setGuides(prev => prev.filter(g => g.id !== guideId));
    } catch (e: any) {
      toast.error('Error eliminando borrador: ' + e.message);
    }
  };

  // The preparation handoff only needs invoice rows and catalogs; the tray keeps loading in background.
  if (isLoading && !hasInvoiceHandoff) {
    return (
      <div className="p-6">
        <RouteGuidesTraySkeleton />
      </div>
    );
  }

  return (
    <div className="flex h-[calc(100vh-6rem)] overflow-hidden bg-theme-surface relative">
      
      {/* Bandeja Principal (siempre de fondo excepto en NEW o EDIT) */}
      <div className={`flex-1 p-6 overflow-y-auto ${
        (activeView === 'NEW' || activeView === 'EDIT') ? 'hidden' : 
         activeView === 'DETAIL' ? 'hidden md:block md:pr-[min(92vw,1200px)] lg:pr-[min(80vw,1500px)]' : ''
      }`}>
        <div className="flex flex-wrap justify-between items-center gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold text-theme-text">Guías de Ruta</h1>
            <p className="text-theme-text-muted">Gestión y control de despachos en ruta.</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex items-center">
              <Search className="w-4 h-4 text-theme-text-muted pointer-events-none absolute left-3" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => handleSearchInputChange(e.target.value)}
                placeholder="Buscar guía, factura, cliente, RUT, ruta..."
                aria-label="Buscar guía, factura, cliente, RUT, ruta"
                className="w-72 sm:w-80 pl-9 pr-8 py-2 rounded-xl border border-theme-border bg-theme-surface text-xs text-theme-text placeholder:text-theme-text-muted/70 focus:outline-none focus:ring-1 focus:ring-theme-accent/30"
              />
              {searchInput.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearSearch}
                  aria-label="Limpiar búsqueda"
                  title="Limpiar búsqueda"
                  className="absolute right-2 p-1 rounded-md text-theme-text-muted hover:text-theme-text hover:bg-theme-text/5 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value as any)}
              className="px-3 py-2 rounded-xl border border-theme-border bg-theme-surface text-xs font-semibold text-theme-text focus:outline-none focus:ring-1 focus:ring-theme-accent/30"
            >
              <option value="ALL">Todas las guías</option>
              <option value="DRAFT">Solo Borradores</option>
              <option value="DISPATCHED">Solo Despachadas</option>
            </select>
            <button
              onClick={() => { setSelectedInvoiceItems(undefined); handleOpenNew(); }}
              className="flex items-center gap-2 bg-theme-accent hover:bg-theme-accent-hover text-white px-4 py-2 rounded-xl text-xs font-bold shadow-lg shadow-theme-accent/20 transition-all"
            >
              <Plus className="w-5 h-5" />
              Nueva Guía
            </button>
          </div>
        </div>

        {(debouncedSearch.length > 0 || isSearching) && (
          <div className="mb-3 flex items-center justify-between text-xs text-theme-text-muted">
            <span>
              {isSearching
                ? 'Buscando en el historial de guías...'
                : isSearchTruncated
                  ? `Mostrando ${guides.length} guías (búsqueda amplia con límite de resultados; refina tu término para ver coincidencias más específicas)`
                  : `${guides.length} ${guides.length === 1 ? 'guía encontrada' : 'guías encontradas'} para "${debouncedSearch}"`}
            </span>
          </div>
        )}

        <RouteGuidesTrayTable
          guides={guides} 
          onSelectGuide={handleOpenDetail} 
          onDeleteGuide={handleDeleteDraft}
          profitabilityByGuide={profitabilityByGuide}
          searchQuery={debouncedSearch}
          onClearSearch={handleClearSearch}
        />
      </div>

      {/* Vista de Creación o Edición (Full Screen) */}
      {(activeView === 'NEW' || activeView === 'EDIT') && (
        <div className="flex-1 overflow-y-auto bg-theme-surface w-full h-full relative">
          
          {/* Non-blocking loading overlay during background refresh */}
          {activeView === 'EDIT' && selectedGuideId && loadingIds.has(selectedGuideId) && (
            <div className="absolute top-4 right-4 z-50 pointer-events-none">
              <span className="px-3 py-1.5 bg-theme-accent/10 text-theme-accent border border-theme-accent/20 rounded-lg shadow-sm font-bold text-[10px] uppercase tracking-wider animate-pulse">
                Sincronizando...
              </span>
            </div>
          )}

          {catalogs ? (
            <RouteGuideForm
              key={formSessionId}
              initialData={activeView === 'EDIT' && selectedGuideId && cache[selectedGuideId] ? cache[selectedGuideId] : undefined}
              catalogOptions={catalogs}
              initialItems={selectedInvoiceItems}
              onSaveDraft={handleSaveDraft}
              onDispatch={handleDispatch}
              onCancel={handleCloseDetail}
              isSaving={isSaving}
              isDispatching={isDispatching}
              onRouteOpenPhase={reportRouteOpenPhase}
              onFormReady={reportRouteFormReady}
            />
          ) : (
            <div className="flex min-h-32 items-center justify-center p-6 text-xs font-semibold text-theme-text-muted">
              {isCatalogsLoading ? 'Cargando catálogos...' : 'No se pudieron cargar los catálogos.'}
            </div>
          )}
        </div>
      )}

      {/* Panel Lateral (Solo para Detalle) */}
      {activeView === 'DETAIL' && (
        <div className="absolute inset-y-0 right-0 w-full md:w-[min(92vw,1200px)] lg:w-[min(80vw,1500px)] bg-theme-surface text-theme-text shadow-2xl border-l border-theme-border flex flex-col z-10 transition-transform duration-300">
          
          {selectedGuideId && (
            <>
              {loadingIds.has(selectedGuideId) ? (
                <div className="p-12 text-center text-theme-text-muted">Cargando detalle...</div>
              ) : cache[selectedGuideId] ? (
                <RouteGuideDetailPanel 
                  guide={cache[selectedGuideId]}
                   catalogOptions={catalogs ?? undefined}
                   onRequestCatalogs={() => { void ensureCatalogs(); }}
                  onClose={handleCloseDetail}
                  onEdit={handleEdit}
                  onGuideEdited={handleGuideEdited}
                  onSaveDraft={handleSaveDraft}
                  onDispatch={handleDispatch}
                  isSaving={isSaving}
                  isDispatching={isDispatching}
                />
              ) : (
                <div className="p-12 text-center text-red-500 flex flex-col items-center justify-center">
                  <h3 className="text-xl font-bold mb-4">Error: No se pudo cargar la guía.</h3>
                  <div className="bg-red-50 text-red-900 p-4 rounded text-left text-sm w-full max-w-md break-all">
                    <p><strong>ID consultado:</strong> {selectedGuideId}</p>
                    {error && (
                      <div className="mt-2">
                        <p><strong>Causa del error:</strong></p>
                        <pre className="mt-1 whitespace-pre-wrap">{error.message || JSON.stringify(error)}</pre>
                      </div>
                    )}
                    <div className="mt-2 text-xs">
                      <p><strong>Keys en caché:</strong> {Object.keys(cache).join(', ') || 'Vacio'}</p>
                      <p><strong>¿Está cargando?:</strong> {loadingIds.has(selectedGuideId) ? 'Sí' : 'No'}</p>
                    </div>
                  </div>
                  <button 
                    onClick={handleCloseDetail}
                    className="mt-6 px-4 py-2 bg-theme-surface border border-theme-border rounded-lg text-theme-text hover:bg-theme-text/5"
                  >
                    Volver a la bandeja
                  </button>
                </div>
              )}
            </>
          )}

        </div>
      )}

      {/* Backdrop en mobile para Detalle */}
      {activeView === 'DETAIL' && (
        <div 
          className="fixed inset-0 bg-black/20 z-0 md:hidden"
          onClick={handleCloseDetail}
        />
      )}

    </div>
  );
}
