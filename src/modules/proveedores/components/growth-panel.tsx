"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getGrowthTerritory } from "@/app/actions/proveedores/growth-territory";
import { getHistoricalPurchases } from "@/app/actions/proveedores/historical-purchases";
import {
  getGrowthWindows,
  type GrowthCommuneComparison,
  type GrowthCustomerDetail,
  type GrowthTerritoryResult,
} from "@/modules/proveedores/lib/growth-territory";
import type { HistoricalPurchases } from "@/modules/proveedores/lib/historical-purchases";
import { COMMUNE_COORDINATES } from "@/modules/proveedores/lib/commune-coordinates";
import { cn } from "@/lib/utils";
import {
  buildProviderCacheKey,
  selectAdaptiveTopCommunes,
  type GrowthPrefetchController,
} from "@/modules/proveedores/lib/growth-prefetch";
import { GrowthCommercialCards } from "./growth-commercial-cards";
import { GrowthTerritoryMap } from "./growth-territory-map";
import { GrowthTotalClientList } from "./growth-total-client-list";

type View = "NORTE" | "SUR" | "AMBOS";
const number = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 2 });
const money = new Intl.NumberFormat("es-CL", {
  style: "currency",
  currency: "CLP",
  maximumFractionDigits: 0,
});
const date = new Intl.DateTimeFormat("es-CL", {
  dateStyle: "short",
  timeZone: "America/Santiago",
});

export function GrowthPanel({
  supplierId,
  canViewSales,
  defaultTo,
  cutoffDate,
  hideHeader = false,
  isVisible = true,
  supplierSelector,
  cacheScope = "default",
  prefetcher,
  refreshNonce = 0,
}: {
  supplierId: string;
  canViewSales: boolean;
  defaultTo: string;
  cutoffDate?: string;
  hideHeader?: boolean;
  isVisible?: boolean;
  supplierSelector?: ReactNode;
  cacheScope?: string;
  prefetcher: GrowthPrefetchController;
  refreshNonce?: number;
}) {
  const [cutoffInput, setCutoffInput] = useState(cutoffDate ?? defaultTo);
  const [manualCutoff, setManualCutoff] = useState<string | null>(null);
  const effectiveCutoff = manualCutoff ?? cutoffDate ?? defaultTo;
  const period = useMemo(
    () => getGrowthWindows(effectiveCutoff).secondSemester,
    [effectiveCutoff],
  );
  const [view, setView] = useState<View>("AMBOS");
  const [result, setResult] = useState<{
    key: string;
    data: Record<View, GrowthTerritoryResult> | null;
    error: string | null;
  } | null>(null);
  const [purchases, setPurchases] = useState<{
    key: string;
    data: HistoricalPurchases | null;
    error: string | null;
  } | null>(null);
  const [selection, setSelection] = useState<{ communeKey: string; context: string } | null>(null);
  const [communeResult, setCommuneResult] = useState<{ key: string; data: GrowthTerritoryResult | null; error: string | null } | null>(null);
  const [comparison, setComparison] = useState<{
    key: string;
    data: GrowthCommuneComparison | null;
    error: string | null;
    loading: boolean;
  } | null>(null);
  const [customerDetail, setCustomerDetail] = useState<{
    data: GrowthCustomerDetail | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [clientSearch, setClientSearch] = useState("");
  const scrollPosition = useRef(0);
  const sequence = useRef(0);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeComparisonKeyRef = useRef<string | null>(null);

  const key =
    canViewSales && supplierId
      ? `${supplierId}|${period.from}|${period.to}`
      : "";
  const purchaseKey = supplierId
    ? `${supplierId}|${period.from}|${period.to}`
    : "";
  const selectionContext = `${key}|${view}`;
  const selected = key && selection?.context === selectionContext ? selection.communeKey : null;
  const communeResultKey = selected ? `${selectionContext}|${selected}` : "";
  const periodKey = `${period.from}|${period.to}`;
  const growthCacheKey = useCallback((subkey: string) =>
    buildProviderCacheKey({
      cacheScope,
      supplierId: supplierId || "none",
      periodKey,
      view: "distribucion",
      subkey,
    }), [cacheScope, supplierId, periodKey]);
  const sharedOverviewCacheKey = useMemo(() =>
    buildProviderCacheKey({
      cacheScope,
      supplierId: supplierId || "none",
      periodKey,
      view: "comercial",
      subkey: "growth-overview",
    }), [cacheScope, supplierId, periodKey]);

  function clearHoverTimer() {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }

  const fetchCommuneAnalysisData = useCallback(async (zone: View, communeKey: string) => {
    const response = await getGrowthTerritory({
      supplierId,
      dateFrom: period.from,
      dateTo: period.to,
      zone,
      analysisCommuneKey: communeKey,
    });
    if (!response.ok) throw new Error(response.error);
    return response.communeAnalysis;
  }, [supplierId, period.from, period.to]);

  const fetchComparisonData = useCallback(async (zone: View, communeKey: string) => {
    const response = await getGrowthTerritory({
      supplierId,
      dateFrom: period.from,
      dateTo: period.to,
      communeKey,
      zone,
    });
    if (!response.ok) throw new Error(response.error);
    return response.comparison;
  }, [supplierId, period.from, period.to]);

  // Invalidar caché ante cambios de empresa, usuario, permisos o actualizaciones conocidas de datos.
  useEffect(() => {
    prefetcher.invalidateAll();
  }, [cacheScope, prefetcher]);

  useEffect(() => {
    const onInvalidate = () => prefetcher.invalidateAll();
    window.addEventListener("proveedores:growth-invalidate", onInvalidate);
    window.addEventListener("bsale-sync-updated", onInvalidate);
    return () => {
      window.removeEventListener("proveedores:growth-invalidate", onInvalidate);
      window.removeEventListener("bsale-sync-updated", onInvalidate);
    };
  }, [prefetcher]);

  // Cancelar precargas pendientes al cambiar proveedor o período.
  useEffect(() => {
    clearHoverTimer();
    prefetcher.cancelPending();
    return () => {
      clearHoverTimer();
      prefetcher.cancelPending();
    };
  }, [key, prefetcher]);

  // Carga de análisis de comuna seleccionada (reutiliza caché o precarga en curso)
  // y priorización inmediata de su comparación comercial.
  useEffect(() => {
    if (!isVisible || !selected || !communeResultKey) return;
    let cancelled = false;
    const analysisKey = growthCacheKey(`commune-analysis:${view}:${selected}`);
    const compKey = growthCacheKey(`comparison:${view}:${selected}`);

    prefetcher.enqueuePrefetch(compKey, 1, () => fetchComparisonData(view, selected));

    void prefetcher
      .fetchWithReuse(analysisKey, () => fetchCommuneAnalysisData(view, selected), "direct")
      .then(({ value }) => {
        if (cancelled) return;
        setCommuneResult({
          key: communeResultKey,
          data: value,
          error: value ? null : "No se encontró el análisis de la comuna.",
        });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setCommuneResult({
            key: communeResultKey,
            data: null,
            error: error instanceof Error ? error.message : "No se pudo cargar el análisis de la comuna.",
          });
        }
      });
    return () => { cancelled = true; };
  }, [isVisible, selected, communeResultKey, view, growthCacheKey, prefetcher, fetchCommuneAnalysisData, fetchComparisonData, refreshNonce]);

  // Carga inicial prioritaria del proveedor solo cuando la vista está visible.
  useEffect(() => {
    if (!isVisible || !key) return;
    const overviewKey = sharedOverviewCacheKey;
    const cachedOverview = prefetcher.getCached<Record<View, GrowthTerritoryResult>>(overviewKey, true);
    const current = ++sequence.current;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      if (cachedOverview !== undefined) {
        setResult({ key, data: cachedOverview, error: null });
        return;
      }
      void prefetcher
        .fetchWithReuse(
          overviewKey,
          async () => {
            const response = await getGrowthTerritory({
              supplierId,
              dateFrom: period.from,
              dateTo: period.to,
            });
            if (!response.ok) throw new Error(response.error);
            return response.data;
          },
          "direct",
        )
        .then(({ value }) => {
          if (cancelled || current !== sequence.current) return;
          setResult({ key, data: value, error: null });
        })
        .catch((error: unknown) => {
          if (!cancelled && current === sequence.current)
            setResult({
              key,
              data: null,
              error: error instanceof Error ? error.message : "No se pudieron consultar las ventas.",
            });
        });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isVisible, key, supplierId, period.from, period.to, sharedOverviewCacheKey, prefetcher, refreshNonce]);

  // Una vez disponible la vista principal, precargar solo si la vista está visible.
  useEffect(() => {
    if (!isVisible || !key || result?.key !== key || !result.data) return;
    const viewData = result.data[view];
    if (!viewData?.communes?.length) return;
    const topCommunes = selectAdaptiveTopCommunes(
      viewData.communes,
      prefetcher.getDynamicCommuneLimit?.() ?? 3,
    );
    for (const commune of topCommunes) {
      const analysisKey = growthCacheKey(`commune-analysis:${view}:${commune.key}`);
      const compKey = growthCacheKey(`comparison:${view}:${commune.key}`);
      prefetcher.enqueuePrefetch(analysisKey, 2, () => fetchCommuneAnalysisData(view, commune.key));
      prefetcher.enqueuePrefetch(compKey, 2, () => fetchComparisonData(view, commune.key));
    }
  }, [isVisible, key, result, view, growthCacheKey, prefetcher, fetchCommuneAnalysisData, fetchComparisonData]);

  function handleCutoffSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cutoffInput) return;
    prefetcher.cancelPending();
    setManualCutoff(cutoffInput);
    setSelection(null);
    setComparison(null);
  }

  function openCommuneComparison(communeKey: string) {
    if (!supplierId || !key) return;
    const targetKey = `${key}|${view}|${communeKey}`;
    if (comparison?.key === targetKey && comparison.loading) return;
    const compCacheKey = growthCacheKey(`comparison:${view}:${communeKey}`);
    const openedAt = performance.now();
    const startEpoch = prefetcher.getEpoch();
    activeComparisonKeyRef.current = targetKey;
    scrollPosition.current = window.scrollY;
    setClientSearch("");

    const cached = prefetcher.getCached<GrowthCommuneComparison | null>(compCacheKey, true);
    if (cached !== undefined) {
      prefetcher.recordModalOpen(performance.now() - openedAt);
      setComparison({
        key: targetKey,
        data: cached,
        error: null,
        loading: false,
      });
      return;
    }

    setComparison({
      key: targetKey,
      data: null,
      error: null,
      loading: true,
    });
    void prefetcher
      .fetchWithReuse(compCacheKey, () => fetchComparisonData(view, communeKey), "direct")
      .then(({ value }) => {
        if (
          activeComparisonKeyRef.current !== targetKey ||
          prefetcher.getEpoch() !== startEpoch
        ) {
          return;
        }
        prefetcher.recordModalOpen(performance.now() - openedAt);
        setComparison({
          key: targetKey,
          data: value,
          error: null,
          loading: false,
        });
      })
      .catch((error: unknown) => {
        if (
          activeComparisonKeyRef.current !== targetKey ||
          prefetcher.getEpoch() !== startEpoch
        ) {
          return;
        }
        setComparison({
          key: targetKey,
          data: null,
          error: error instanceof Error ? error.message : "No se pudo cargar la comparación de la comuna.",
          loading: false,
        });
      });
  }

  function openTotalComparison() {
    if (!supplierId || !key) return;
    const targetKey = `${key}|TOTAL`;
    if (comparison?.key === targetKey && comparison.loading) return;
    const totalCacheKey = growthCacheKey("total-comparison");
    const openedAt = performance.now();
    const startEpoch = prefetcher.getEpoch();
    activeComparisonKeyRef.current = targetKey;
    scrollPosition.current = window.scrollY;
    setClientSearch("");
    const cached = prefetcher.getCached<GrowthCommuneComparison | null>(totalCacheKey, true);
    if (cached !== undefined) {
      prefetcher.recordModalOpen(performance.now() - openedAt);
      setComparison({ key: targetKey, data: cached, error: null, loading: false });
      return;
    }
    setComparison({ key: targetKey, data: null, error: null, loading: true });
    void prefetcher.fetchWithReuse(totalCacheKey, async () => {
      const response = await getGrowthTerritory({ supplierId, dateFrom: period.from, dateTo: period.to, totalComparison: true });
      if (!response.ok) throw new Error(response.error);
      return response.comparison;
    }, "direct").then(({ value }) => {
      if (activeComparisonKeyRef.current !== targetKey || prefetcher.getEpoch() !== startEpoch) return;
      prefetcher.recordModalOpen(performance.now() - openedAt);
      setComparison({ key: targetKey, data: value, error: value ? null : "Sin información para la comparación.", loading: false });
    }).catch((error: unknown) => {
      if (activeComparisonKeyRef.current !== targetKey || prefetcher.getEpoch() !== startEpoch) return;
      setComparison({ key: targetKey, data: null, error: error instanceof Error ? error.message : "No se pudo cargar la comparación total.", loading: false });
    });
  }

  function closeComparison() {
    activeComparisonKeyRef.current = null;
    setComparison(null);
    setCustomerDetail(null);
    requestAnimationFrame(() =>
      window.scrollTo({ top: scrollPosition.current, behavior: "auto" }),
    );
  }

  function openCustomerDetail(buyerKey: string) {
    const custKey = growthCacheKey(`customer:${view}:${buyerKey}`);
    const cachedCustomer = prefetcher.getCached<GrowthCustomerDetail | null>(custKey, true);
    if (cachedCustomer !== undefined) {
      setCustomerDetail({
        data: cachedCustomer,
        loading: false,
        error: cachedCustomer ? null : "No se encontró detalle para este cliente.",
      });
      return;
    }
    setCustomerDetail({ data: null, loading: true, error: null });
    void prefetcher
      .fetchWithReuse(
        custKey,
        async () => {
          const response = await getGrowthTerritory({
            supplierId,
            dateFrom: period.from,
            dateTo: period.to,
            customerKey: buyerKey,
          });
          if (!response.ok) throw new Error(response.error);
          return response.customer;
        },
        "direct",
      )
      .then(({ value }) => {
        setCustomerDetail({
          data: value,
          loading: false,
          error: value ? null : "No se encontró detalle para este cliente.",
        });
      })
      .catch((error: unknown) =>
        setCustomerDetail({
          data: null,
          loading: false,
          error: error instanceof Error ? error.message : "No se pudo cargar el detalle del cliente.",
        }),
      );
  }

  useEffect(() => {
    if (!comparison) return;
    const previousOverflow = document.body.style.overflow;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeComparison();
    };
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [comparison]);

  useEffect(() => {
    if (!isVisible || !purchaseKey) return;
    let cancelled = false;
    const historicalKey = growthCacheKey("historical-purchases");
    void prefetcher
      .fetchWithReuse(
        historicalKey,
        async () => {
          const response = await getHistoricalPurchases({
            supplierId,
            dateFrom: period.from,
            dateTo: period.to,
          });
          if (!response.ok) throw new Error(response.error);
          return response.data;
        },
        "direct",
      )
      .then(({ value }) => {
        if (!cancelled) setPurchases({ key: purchaseKey, data: value, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setPurchases({
            key: purchaseKey,
            data: null,
            error: error instanceof Error ? error.message : "No se pudieron consultar las compras.",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isVisible, purchaseKey, supplierId, period.from, period.to, growthCacheKey, prefetcher, refreshNonce]);

  const data = result?.key === key ? result.data?.[view] : null;
  const purchaseData =
    purchaseKey && purchases?.key === purchaseKey ? purchases.data : null;
  const mapped =
    data?.communes.flatMap((commune) => {
      const coords =
        COMMUNE_COORDINATES[
          commune.key === "GRANERO" ? "GRANEROS" : commune.key
        ];
      return coords
        ? [
            {
              ...commune,
              lat: coords[0],
              lng: coords[1],
              x: (coords[1] + 74.9) * 160,
              y: (-32.8 - coords[0]) * 120,
            },
          ]
        : [];
    }) ?? [];
  const unmapped =
    data?.communes.filter(
      (commune) =>
        !COMMUNE_COORDINATES[
          commune.key === "GRANERO" ? "GRANEROS" : commune.key
        ],
    ) ?? [];
  const active = data?.communes.find((commune) => commune.key === selected);
  const minX = Math.min(270, ...mapped.map((c) => c.x - 35));
  const minY = Math.min(65, ...mapped.map((c) => c.y - 35));
  const maxX = Math.max(780, ...mapped.map((c) => c.x + 35));
  const maxY = Math.max(615, ...mapped.map((c) => c.y + 35));

  const status = !canViewSales
    ? "Se requieren permisos comerciales."
    : !supplierId
      ? null
      : result?.key !== key
        ? "Cargando ventas del período…"
        : result.error;
  const communeCount =
    data?.communes.filter((c) => c.key !== "SIN_COMUNA").length ?? 0;
  const comparisonData = comparison?.data;
  const filteredClients = (
    clients: GrowthCommuneComparison["periods"][number]["clients"],
  ) => {
    const needle = clientSearch.trim().toLocaleLowerCase("es");
    return needle
      ? clients.filter((client) =>
          client.name.toLocaleLowerCase("es").includes(needle),
        )
      : clients;
  };
  const territoryControls = (
    <div className="flex flex-wrap items-center gap-1.5">
      <div role="group" aria-label="Territorio" className="inline-flex rounded-lg border border-theme-border bg-theme-bg/60 p-0.5">
        {(["NORTE", "SUR", "AMBOS"] as const).map((zone) => (
          <button key={zone} type="button" aria-pressed={view === zone}
            onClick={() => { if (zone !== view) { setSelection(null); setView(zone); } }}
            className={cn("rounded-md px-2.5 py-1 text-[11px] font-semibold", view === zone ? "bg-theme-accent text-white" : "text-theme-text-muted")}
          >{zone === "NORTE" ? "Norte" : zone === "SUR" ? "Sur" : "Ambos"}</button>
        ))}
      </div>
      <button type="button" onClick={openTotalComparison} disabled={!key || !data}
        className="rounded-md border border-theme-accent/50 bg-theme-accent/10 px-2.5 py-1 text-[11px] font-semibold text-theme-accent disabled:opacity-50">
        Total
      </button>
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {!hideHeader && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-theme-border bg-theme-surface/75 px-3 py-2">
          <div className="min-w-[150px] flex-1">
            <h1 className="text-sm font-bold text-theme-text">
              Distribución
            </h1>
            <p className="text-[11px] text-theme-text-muted">
              Análisis de presencia y desarrollo territorial
            </p>
          </div>
          <div className="min-w-[210px] flex-1 xl:max-w-xs">
            {supplierSelector}
          </div>
          {territoryControls}
          <form
            className="flex flex-wrap items-center gap-1.5 text-[11px] text-theme-text"
            onSubmit={handleCutoffSubmit}
          >
            <label
              className="text-[10px] font-semibold uppercase tracking-wide text-theme-text-muted"
              htmlFor="growth-cutoff"
            >
              Corte
            </label>
            <input
              id="growth-cutoff"
              required
              type="date"
              value={cutoffInput}
              onChange={(event) => setCutoffInput(event.target.value)}
              className="h-8 rounded-md border border-theme-border bg-theme-bg px-1.5"
            />
            <button
              className="h-8 rounded-md bg-theme-accent px-3 font-semibold text-white"
              type="submit"
            >
              Aplicar
            </button>
          </form>
        </div>
      )}
      {status && (
        <p
          role="status"
          className="rounded-md border border-theme-border px-3 py-1.5 text-xs text-theme-text-muted"
        >
          {status}
        </p>
      )}
      <div className="grid gap-2 lg:h-[max(400px,calc(100vh-11rem))] lg:grid-cols-[minmax(0,43fr)_minmax(0,57fr)]">
        <section className="flex min-h-[400px] min-w-0 flex-col rounded-lg border border-theme-border bg-theme-surface/75 p-3 lg:min-h-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-theme-text">Presencia y desarrollo territorial</h2>
          <label className="flex items-center gap-2 text-[11px] text-theme-text-muted">
            Buscar cliente
            <input
              disabled
              placeholder="Disponible próximamente"
              className="h-7 min-w-0 flex-1 rounded-md border border-theme-border bg-theme-bg px-2 text-xs opacity-70"
            />
          </label>
          </div>
          <div className="relative mt-2 min-h-[220px] flex-1 overflow-hidden rounded-md border border-theme-border bg-slate-100 dark:bg-slate-800">
            <GrowthTerritoryMap
              communes={mapped}
              selected={selected}
              fitKey={`${selectionContext}|${mapped.length}`}
              onHoverCommune={(hoveredKey) => {
                if (!key) return;
                clearHoverTimer();
                const hoveredZone = view;
                hoverTimerRef.current = setTimeout(() => {
                  prefetcher.enqueuePrefetch(
                    growthCacheKey(`commune-analysis:${hoveredZone}:${hoveredKey}`),
                    1,
                    () => fetchCommuneAnalysisData(hoveredZone, hoveredKey),
                  );
                  prefetcher.enqueuePrefetch(
                    growthCacheKey(`comparison:${hoveredZone}:${hoveredKey}`),
                    1,
                    () => fetchComparisonData(hoveredZone, hoveredKey),
                  );
                }, 120);
              }}
              onLeaveCommune={clearHoverTimer}
              onSelectCommune={(communeKey) => {
                if (selected !== communeKey) {
                  setSelection({ communeKey, context: selectionContext });
                }
              }}
              onDoubleClickCommune={(communeKey) => {
                if (selected !== communeKey) {
                  setSelection({ communeKey, context: selectionContext });
                }
                openCommuneComparison(communeKey);
              }}
              fallback={
            <svg
              viewBox={`${minX} ${minY} ${maxX - minX} ${maxY - minY}`}
              role="group"
              aria-label="Mapa de compradores por comuna"
              className="absolute inset-0 block h-full w-full"
            >
              <path
                d="M653.7,690.4L605,573.2L604.5,463L725.6,384.6L721.9,284.4L813.2,167.2L813.6,56.9L772.1,34.9L759.7,0L1104,0L1104,720L588.5,720Z"
                fill="#d9e9e7"
                stroke="#a4bdb6"
                strokeWidth="2"
              />
              <path
                d="M772.1,34.9L813.6,56.9L813.2,167.2L721.9,284.4L725.6,384.6L604.5,463L605,573.2L653.7,690.4L588.5,720L247.5,720L223.1,657.9L209.9,522.8L277.3,518.9L375.5,325.1L486.1,133.1L536.5,0L759.7,0Z"
                fill="#e6efe9"
                stroke="#9eb7a8"
                strokeWidth="2"
              />
              {mapped.map((c) => {
                const r = 4 + Math.sqrt(c.buyers) * 2.7;
                const angle = (2 * Math.PI * c.recent) / c.buyers;
                const wedge = `M${c.x},${c.y} L${c.x},${c.y - r} A${r},${r} 0 ${angle > Math.PI ? 1 : 0} 1 ${c.x + r * Math.sin(angle)},${c.y - r * Math.cos(angle)} Z`;
                return (
                  <g
                    key={c.key}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected === c.key}
                    aria-label={`${c.name}: ${c.buyers} compradores, ${c.recent} primeras compras observadas recientes`}
                    onMouseEnter={() => {
                      if (!key) return;
                      clearHoverTimer();
                      const hoveredKey = c.key;
                      const hoveredZone = view;
                      hoverTimerRef.current = setTimeout(() => {
                        prefetcher.enqueuePrefetch(
                          growthCacheKey(`commune-analysis:${hoveredZone}:${hoveredKey}`),
                          1,
                          () => fetchCommuneAnalysisData(hoveredZone, hoveredKey),
                        );
                        prefetcher.enqueuePrefetch(
                          growthCacheKey(`comparison:${hoveredZone}:${hoveredKey}`),
                          1,
                          () => fetchComparisonData(hoveredZone, hoveredKey),
                        );
                      }, 120);
                    }}
                    onMouseLeave={clearHoverTimer}
                    onClick={(event) => {
                      if (event.detail > 1) return;
                      if (selected !== c.key) {
                        setSelection({ communeKey: c.key, context: selectionContext });
                      }
                    }}
                    onDoubleClick={() => {
                      if (selected !== c.key) {
                        setSelection({ communeKey: c.key, context: selectionContext });
                      }
                      openCommuneComparison(c.key);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSelection({ communeKey: c.key, context: selectionContext });
                      }
                    }}
                    className="cursor-pointer focus:outline-none"
                  >
                    <title>{`${c.name}: ${c.buyers} compradores · ${c.recent} recientes`}</title>
                    {selected === c.key && <circle cx={c.x} cy={c.y} r={r + 5} fill="none" stroke="#f59e0b" strokeWidth="4" />}
                    <circle cx={c.x} cy={c.y} r={r} fill="#367bc3" />
                    {c.recent === c.buyers ? (
                      <circle cx={c.x} cy={c.y} r={r} fill="#5cdd95" />
                    ) : (
                      c.recent > 0 && <path d={wedge} fill="#5cdd95" />
                    )}
                    <circle
                      cx={c.x}
                      cy={c.y}
                      r={r}
                      fill="none"
                      stroke="#1e3842"
                      strokeWidth="2"
                    />
                  </g>
                );
              })}
            </svg>
              }
            />
          </div>
          <p
            aria-live="polite"
            className="mt-1 text-[11px] font-semibold text-theme-text"
          >
            {active
              ? `${active.name} · ${number.format(active.buyers)} compradores · ${number.format(active.recent)} primeras compras observadas recientes`
              : "Seleccione un marcador para consultar la comuna."}
          </p>
          {active && <div className="mt-1 flex flex-wrap items-center gap-2 text-xs"><span className="inline-flex items-center gap-1 rounded-full border border-theme-border bg-theme-bg px-2 py-1 text-theme-text">Comuna: {active.name}<button type="button" onClick={() => setSelection(null)} aria-label={`Quitar filtro ${active.name}`} className="ml-1 font-bold text-theme-text-muted">×</button></span><button type="button" onClick={() => openCommuneComparison(active.key)} className="rounded-md bg-theme-accent px-2 py-1 font-semibold text-white">Ver detalle comercial</button></div>}
          <p className="mt-1 text-[10px] text-theme-text-muted">
            <span className="text-blue-600">●</span> Anteriores ·{" "}
            <span className="text-emerald-600">●</span> Primera compra observada
            reciente{data ? ` (${data.recentFrom} — ${period.to})` : ""}.
            Cobertura histórica posiblemente incompleta.
          </p>
          {unmapped.length > 0 && (
            <div className="mt-1 text-[10px] text-theme-text-muted">
              <strong>Sin coordenadas verificadas:</strong>{" "}
              {unmapped
                .map((c) => `${c.name} (${number.format(c.buyers)})`)
                .join(", ")}
              . Incluidas en los totales.
            </div>
          )}
        </section>
        <div className="flex min-h-0 min-w-0 flex-col gap-2">
      <section aria-label="Indicadores comerciales" className="rounded-lg border border-theme-border bg-theme-surface/75 px-3 py-2">
      {hideHeader && <div className="mb-1 flex justify-end">{territoryControls}</div>}
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 sm:grid-cols-4">
        {[
          ["Ventas netas", data ? money.format(data.net) : "—"],
          ["Compras netas · consolidado", purchaseData ? money.format(purchaseData.net) : "—"],
          ["Unidades comerciales", data ? number.format(data.units) : "—"],
          ["SKU comercializados", data ? number.format(data.skus) : "—"],
          ["Compradores únicos", data ? number.format(data.buyers) : "—"],
          ["Comunas atendidas", data ? number.format(communeCount) : "—"],
          ["Incorporados", data ? `${number.format(data.recent)} · ${data.buyers ? number.format((data.recent / data.buyers) * 100) : "0"}%` : "—"],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0">
            <p className="truncate text-[9px] font-semibold uppercase tracking-wide text-theme-text-muted" title={label}>{label}</p>
            <p className="truncate text-sm font-bold leading-tight text-theme-text" title={value}>{value}</p>
          </div>
        ))}
      </div>
      </section>
      <div className="min-h-0 flex-1">
        <GrowthCommercialCards data={selected ? (communeResult?.key === communeResultKey ? communeResult.data : null) : data} commune={active?.name} status={selected ? (communeResult?.key === communeResultKey ? communeResult.error : "Cargando análisis de la comuna…") : null} />
      </div>
        </div>
      </div>
      <p className="text-[10px] text-theme-text-muted">
        Facturas electrónicas, boletas y notas de crédito vigentes; se excluyen
        ventas internas identificadas y NC referidas a guías o notas de venta.
        Ambos comprende Norte y Sur; Gerencia y Sin clasificar no están
        incluidos. Los totales pueden diferir de PROV-02, que excluye boletas.
      </p>
      {data && data.uncertainCreditNoteLines > 0 && (
        <p className="text-[10px] text-theme-text-muted">
          Unidades comerciales pendientes de conciliación completa:{" "}
          {number.format(data.uncertainCreditNoteLines)} líneas NC sin
          referencia suficiente.
        </p>
      )}
      {comparison && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-3 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label={`Comparación comercial de ${comparisonData?.commune ?? (comparison.key.endsWith("|TOTAL") ? "Total · Norte + Sur" : active?.name ?? "comuna")}`}
        >
          <div className="flex max-h-[94vh] w-full max-w-[1500px] flex-col overflow-hidden rounded-2xl border border-theme-border bg-theme-bg shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-theme-border bg-theme-surface px-5 py-4">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-theme-text-muted">
                  Comparación territorial ·{" "}
                  {comparison.key.endsWith("|TOTAL") ? "Norte + Sur" : view === "AMBOS"
                    ? "Norte + Sur"
                    : view === "NORTE"
                      ? "Norte"
                      : "Sur"}
                </p>
                <h2 className="mt-1 text-xl font-bold tracking-tight text-theme-text">
                  {comparisonData?.commune ?? (comparison.key.endsWith("|TOTAL") ? "Total · Norte + Sur" : active?.name ?? "Comuna")}
                </h2>
                <p className="mt-1 text-xs text-theme-text-muted">
                  Primera compra válida observada del cliente al proveedor · NC
                  no inicia incorporación
                </p>
              </div>
              <button
                type="button"
                onClick={closeComparison}
                className="rounded-lg border border-theme-border px-3 py-1.5 text-xs font-semibold text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
              >
                Cerrar
              </button>
            </div>
            {comparison.loading && (
              <div className="flex min-h-64 items-center justify-center text-sm text-theme-text-muted">
                Cargando comparación comercial…
              </div>
            )}
            {comparison.error && (
              <div className="m-5 rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-700 dark:text-red-300">
                {comparison.error}
              </div>
            )}
            {comparisonData && (
              <div className="min-h-0 overflow-auto p-4">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-theme-text">
                      {comparisonData.commune}
                    </p>
                    <p className="text-[11px] text-theme-text-muted">
                      Los compradores incorporados aparecen destacados en verde
                      en el segundo semestre y en la tarjeta de incorporación.
                    </p>
                    <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">
                      {comparisonData.historyNote}
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-theme-text-muted">
                    Buscar cliente
                    <input
                      value={clientSearch}
                      onChange={(event) => setClientSearch(event.target.value)}
                      placeholder="Nombre completo o parcial"
                      className="h-8 w-64 rounded-lg border border-theme-border bg-theme-surface px-3 text-xs text-theme-text outline-none focus:border-theme-border-accent"
                    />
                  </label>
                </div>
                <div className="grid gap-3 lg:grid-cols-3">
                  {comparisonData.periods.map((periodCard) => {
                    const clients = filteredClients(periodCard.clients);
                    return (
                      <section
                        key={periodCard.key}
                        className="flex min-h-[420px] min-w-0 flex-col rounded-xl border border-theme-border bg-theme-surface/80 p-3"
                      >
                        <div className="border-b border-theme-border pb-3">
                          <h3 className="text-sm font-bold text-theme-text">
                            {periodCard.title}
                          </h3>
                          <p className="mt-1 text-[11px] text-theme-text-muted">
                            {date.format(
                              new Date(`${periodCard.from}T12:00:00-04:00`),
                            )}{" "}
                            —{" "}
                            {date.format(
                              new Date(`${periodCard.to}T12:00:00-04:00`),
                            )}{" "}
                            · {number.format(periodCard.days)} días
                          </p>
                          <div className="mt-3 grid grid-cols-2 gap-2 text-[10px] text-theme-text-muted">
                            <div>
                              <strong className="block text-lg leading-none text-theme-text">
                                {number.format(periodCard.buyers)}
                              </strong>
                              Compradores únicos
                            </div>
                            <div>
                              <strong className="block text-lg leading-none text-theme-text">
                                {money.format(periodCard.net)}
                              </strong>
                              Ventas netas sin IVA
                            </div>
                            <div>
                              <strong className="block text-base leading-none text-theme-text">
                                {number.format(periodCard.units)}
                              </strong>
                              Unidades comerciales
                            </div>
                            <div>
                              <strong className="block text-base leading-none text-theme-text">
                                {money.format(periodCard.monthlyEquivalent)}
                              </strong>
                              Promedio mensual equivalente
                            </div>
                          </div>
                        </div>
                        {comparison.key.endsWith("|TOTAL") ? <GrowthTotalClientList key={`${comparison.key}|${periodCard.key}`} period={periodCard} supplierId={supplierId} from={period.from} to={period.to} search={clientSearch} cacheScope={cacheScope} prefetcher={prefetcher} refreshNonce={refreshNonce} onCustomer={openCustomerDetail} /> : <div className="mt-3 min-h-0 flex-1 overflow-auto">
                          <table className="w-full text-left text-[10px]">
                            <thead className="sticky top-0 bg-theme-surface text-[9px] uppercase tracking-wide text-theme-text-muted">
                              <tr>
                                <th className="px-1.5 py-1.5">Cliente</th>
                                <th className="px-1.5 py-1.5 text-right">
                                  Neto
                                </th>
                                <th className="px-1.5 py-1.5 text-right">
                                  Unid.
                                </th>
                                <th className="px-1.5 py-1.5">Acción</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-theme-border/60">
                              {clients.map((client) => (
                                <tr
                                  key={client.buyerKey}
                                  className={
                                    periodCard.key !== "firstSemester" &&
                                    client.isRecent
                                      ? "bg-emerald-500/10"
                                      : undefined
                                  }
                                >
                                  <td
                                    className="max-w-[150px] truncate px-1.5 py-1.5 font-medium text-theme-text"
                                    title={client.name}
                                  >
                                    {client.name}
                                  </td>
                                  <td className="px-1.5 py-1.5 text-right tabular-nums text-theme-text">
                                    {money.format(client.net)}
                                  </td>
                                  <td className="px-1.5 py-1.5 text-right tabular-nums text-theme-text">
                                    {number.format(client.units)}
                                  </td>
                                  <td className="px-1.5 py-1.5">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        openCustomerDetail(client.buyerKey)
                                      }
                                      className="rounded border border-theme-border px-1.5 py-1 text-[9px] text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
                                    >
                                      Ver detalle
                                    </button>
                                  </td>
                                </tr>
                              ))}
                              {!clients.length && (
                                <tr>
                                  <td
                                    colSpan={4}
                                    className="px-2 py-8 text-center text-theme-text-muted"
                                  >
                                    Sin clientes para la búsqueda
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>}
                      </section>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {customerDetail && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/65 p-3 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Detalle del cliente"
        >
          <div className="flex max-h-[90vh] w-full max-w-[1200px] flex-col overflow-hidden rounded-2xl border border-theme-border bg-theme-bg shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-theme-border bg-theme-surface px-5 py-4">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-theme-text-muted">
                  Detalle comercial individual
                </p>
                <h2 className="mt-1 text-xl font-bold text-theme-text">
                  {customerDetail.data?.name ?? "Cargando detalle…"}
                </h2>
                <p className="mt-1 text-xs text-theme-text-muted">
                  {customerDetail.data?.commune ?? "Consulta bajo demanda"} ·
                  Sep–nov es subconjunto del segundo semestre
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCustomerDetail(null)}
                className="rounded-lg border border-theme-border px-3 py-1.5 text-xs font-semibold text-theme-text-muted"
              >
                Cerrar
              </button>
            </div>
            {customerDetail.loading && (
              <div className="flex min-h-64 items-center justify-center text-sm text-theme-text-muted">
                Cargando detalle del cliente…
              </div>
            )}
            {customerDetail.error && (
              <p className="m-5 rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-700 dark:text-red-300">
                {customerDetail.error}
              </p>
            )}
            {customerDetail.data && (
              <div className="min-h-0 overflow-auto p-4">
                <div className="mb-4 grid grid-cols-2 gap-2 text-[10px] text-theme-text-muted md:grid-cols-4">
                  <div>
                    <strong className="block text-lg text-theme-text">
                      {money.format(customerDetail.data.net)}
                    </strong>
                    Neto total
                  </div>
                  <div>
                    <strong className="block text-lg text-theme-text">
                      {number.format(customerDetail.data.units)}
                    </strong>
                    Unidades
                  </div>
                  <div>
                    <strong className="block text-lg text-theme-text">
                      {number.format(customerDetail.data.skuCount)}
                    </strong>
                    SKU diferentes
                  </div>
                  <div>
                    <strong className="block text-lg text-theme-text">
                      {customerDetail.data.recent ? "Sí" : "No"}
                    </strong>
                    Incorporado sep–nov
                  </div>
                </div>
                <div className="overflow-auto rounded-lg border border-theme-border">
                  <table className="w-full min-w-[900px] text-left text-[10px]">
                    <thead className="sticky top-0 bg-theme-surface text-[9px] uppercase tracking-wide text-theme-text-muted">
                      <tr>
                        <th className="px-2 py-2">SKU / producto</th>
                        <th className="px-2 py-2 text-right">Unid. 1er sem.</th>
                        <th className="px-2 py-2 text-right">Neto 1er sem.</th>
                        <th className="px-2 py-2 text-right">Unid. 2º sem.</th>
                        <th className="px-2 py-2 text-right">Neto 2º sem.</th>
                        <th className="px-2 py-2 text-right">Unid. sep–nov</th>
                        <th className="px-2 py-2 text-right">Neto sep–nov</th>
                        <th className="px-2 py-2 text-right">Unid. total</th>
                        <th className="px-2 py-2 text-right">Neto total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-theme-border/60">
                      {customerDetail.data.products.map((product) => (
                        <tr key={product.sku}>
                          <td className="px-2 py-2 font-medium text-theme-text">
                            {product.sku}
                            <span className="block text-theme-text-muted">
                              {product.name}
                            </span>
                          </td>
                          {product.periods.map((item, index) => [
                            <td
                              key={`${product.sku}-${index}-units`}
                              className="px-2 py-2 text-right tabular-nums text-theme-text"
                            >
                              {!customerDetail.data?.recent && index === 2
                                ? "—"
                                : number.format(item.units)}
                            </td>,
                            <td
                              key={`${product.sku}-${index}-net`}
                              className="px-2 py-2 text-right tabular-nums text-theme-text"
                            >
                              {!customerDetail.data?.recent && index === 2
                                ? "—"
                                : money.format(item.net)}
                            </td>,
                          ])}
                          <td className="px-2 py-2 text-right tabular-nums text-theme-text">
                            {number.format(product.units)}
                          </td>
                          <td className="px-2 py-2 text-right tabular-nums text-theme-text">
                            {money.format(product.net)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
