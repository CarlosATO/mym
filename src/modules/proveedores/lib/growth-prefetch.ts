export type GrowthPrefetchKind = "overview" | "communeAnalysis" | "comparison" | "customer";

export interface GrowthPrefetchMetrics {
  prefetchStarted: number;
  prefetchCompleted: number;
  prefetchCancelled: number;
  cacheHits: number;
  inFlightHits: number;
  directFetches: number;
  modalOpenCount: number;
  lastModalOpenMs: number | null;
  avgModalOpenMs: number | null;
  prefetchDisabled: boolean;
  dynamicCommuneLimit: number;
  effectiveReuseRate: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  updatedAt: number;
}

export function buildProviderPeriodRangeKey(from: string, to: string): string {
  return `${from}~${to}`;
}

export function buildProviderCutoffKey(cutoff: string): string {
  return `cutoff:${cutoff}`;
}

export function buildProviderCacheKey(params: {
  cacheScope: string;
  supplierId: string;
  periodKey: string;
  view: string;
  subkey: string;
}): string {
  return [
    params.cacheScope,
    params.supplierId || "none",
    params.periodKey,
    params.view,
    params.subkey,
  ].join("|");
}

export function buildProviderContextPrefix(params: {
  cacheScope: string;
  supplierId: string;
  periodKey: string;
  view: string;
}): string {
  return [
    params.cacheScope,
    params.supplierId || "none",
    params.periodKey,
    params.view,
    "",
  ].join("|");
}

interface QueueItem {
  key: string;
  priority: number;
  epoch: number;
  run: () => Promise<void>;
}

export interface GrowthPrefetchOptions {
  ttlMs?: number;
  maxEntries?: number;
  slowThresholdMs?: number;
  maxConsecutiveErrors?: number;
}

/**
 * Caché temporal de sesión + cola de precarga predictiva con concurrencia 1.
 * Aislada por clave de contexto (empresa, usuario, permisos, proveedor, período, zona y comuna).
 */
export function createGrowthPrefetchController(options: GrowthPrefetchOptions = {}) {
  const ttlMs = options.ttlMs ?? 5 * 60 * 1000;
  const maxEntries = options.maxEntries ?? 60;
  const slowThresholdMs = options.slowThresholdMs ?? 2500;
  const maxConsecutiveErrors = options.maxConsecutiveErrors ?? 2;
  const baseCommuneLimit = 3;

  const cache = new Map<string, CacheEntry<unknown>>();
  const inFlight = new Map<string, Promise<unknown>>();
  const keyGenerations = new Map<string, number>();
  const listeners = new Set<() => void>();
  const queue: QueueItem[] = [];

  let epoch = 0;
  let revision = 0;
  let activePrefetch = false;
  let prefetchDisabled = false;
  let consecutiveErrors = 0;
  let totalModalMs = 0;
  let dynamicCommuneLimit = baseCommuneLimit;

  const metrics: GrowthPrefetchMetrics = {
    prefetchStarted: 0,
    prefetchCompleted: 0,
    prefetchCancelled: 0,
    cacheHits: 0,
    inFlightHits: 0,
    directFetches: 0,
    modalOpenCount: 0,
    lastModalOpenMs: null,
    avgModalOpenMs: null,
    prefetchDisabled: false,
    dynamicCommuneLimit: baseCommuneLimit,
    effectiveReuseRate: 0,
  };

  function refreshDerivedMetrics(): void {
    const reused = metrics.cacheHits + metrics.inFlightHits;
    metrics.effectiveReuseRate =
      metrics.prefetchCompleted > 0
        ? Math.round((reused / metrics.prefetchCompleted) * 100) / 100
        : 0;
    metrics.dynamicCommuneLimit = dynamicCommuneLimit;
  }

  function getCached<T>(key: string, countHit = false): T | undefined {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    // Refrescar orden LRU
    cache.delete(key);
    cache.set(key, entry);
    if (countHit) metrics.cacheHits++;
    return entry.value as T;
  }

  function notify(): void {
    revision++;
    for (const listener of listeners) listener();
  }

  function getGeneration(key: string): number {
    return keyGenerations.get(key) ?? 0;
  }

  function bumpGeneration(key: string): void {
    keyGenerations.set(key, getGeneration(key) + 1);
  }

  function setCached<T>(key: string, value: T): void {
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    const now = Date.now();
    cache.set(key, { value, expiresAt: now + ttlMs, updatedAt: now });
    notify();
  }

  function getUpdatedAt(key: string): number | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    return entry.updatedAt;
  }

  function getLatestUpdatedAt(prefix: string): number | null {
    const now = Date.now();
    let latest: number | null = null;
    for (const [key, entry] of cache) {
      if (!key.startsWith(prefix)) continue;
      if (now > entry.expiresAt) {
        cache.delete(key);
        continue;
      }
      if (latest === null || entry.updatedAt > latest) latest = entry.updatedAt;
    }
    return latest;
  }

  function clearByPrefix(prefix: string): number {
    let cleared = 0;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) {
        cache.delete(key);
        cleared++;
      }
    }
    for (const key of [...inFlight.keys()]) {
      if (key.startsWith(prefix)) {
        bumpGeneration(key);
        inFlight.delete(key);
        cleared++;
      }
    }
    for (let index = queue.length - 1; index >= 0; index--) {
      if (queue[index].key.startsWith(prefix)) {
        queue.splice(index, 1);
        metrics.prefetchCancelled++;
        cleared++;
      }
    }
    return cleared;
  }

  function invalidatePrefix(prefix: string): void {
    const cleared = clearByPrefix(prefix);
    if (cleared > 0) notify();
  }

  function cancelPending(reasonPrefix?: string): void {
    epoch++;
    if (queue.length > 0) {
      metrics.prefetchCancelled += queue.length;
      queue.length = 0;
    }
    let cleared = 0;
    if (reasonPrefix) cleared = clearByPrefix(reasonPrefix);
    // Ajustar dinámicamente el límite si hubo precarga previa sin aprovechamiento efectivo
    if (
      metrics.prefetchCompleted >= 4 &&
      metrics.cacheHits + metrics.inFlightHits === 0
    ) {
      dynamicCommuneLimit = 1;
    } else if (metrics.cacheHits + metrics.inFlightHits > 0) {
      dynamicCommuneLimit = baseCommuneLimit;
    }
    refreshDerivedMetrics();
    if (cleared > 0) notify();
  }

  function invalidateAll(): void {
    cancelPending();
    for (const key of new Set([...cache.keys(), ...inFlight.keys()])) bumpGeneration(key);
    cache.clear();
    inFlight.clear();
    consecutiveErrors = 0;
    prefetchDisabled = false;
    dynamicCommuneLimit = baseCommuneLimit;
    metrics.prefetchDisabled = false;
    refreshDerivedMetrics();
    notify();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function recordModalOpen(ms: number): void {
    const rounded = Math.round(ms * 100) / 100;
    metrics.modalOpenCount++;
    metrics.lastModalOpenMs = rounded;
    totalModalMs += rounded;
    metrics.avgModalOpenMs = Math.round((totalModalMs / metrics.modalOpenCount) * 100) / 100;
  }

  async function fetchWithReuse<T>(
    key: string,
    fetcher: () => Promise<T>,
    mode: "direct" | "prefetch" = "direct",
  ): Promise<{ value: T; source: "cache" | "inFlight" | "network" }> {
    const cached = getCached<T>(key);
    if (cached !== undefined) {
      metrics.cacheHits++;
      return { value: cached, source: "cache" };
    }

    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      metrics.inFlightHits++;
      const value = await existing;
      return { value, source: "inFlight" };
    }

    if (mode === "direct") metrics.directFetches++;

    const startGeneration = getGeneration(key);
    const promise = (async () => {
      const result = await fetcher();
      if (getGeneration(key) === startGeneration) setCached(key, result);
      return result;
    })();

    inFlight.set(key, promise);
    const clearInFlight = () => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    };
    promise.then(clearInFlight, clearInFlight);
    const value = await promise;
    return { value, source: "network" };
  }

  function pumpQueue(): void {
    if (activePrefetch || prefetchDisabled || queue.length === 0) return;

    queue.sort((a, b) => a.priority - b.priority);
    const next = queue.shift();
    if (!next) return;

    if (next.epoch !== epoch) {
      metrics.prefetchCancelled++;
      pumpQueue();
      return;
    }

    activePrefetch = true;
    metrics.prefetchStarted++;
    const startedAt = performance.now();

    void next
      .run()
      .then(() => {
        const elapsed = performance.now() - startedAt;
        if (next.epoch === epoch) {
          metrics.prefetchCompleted++;
          consecutiveErrors = 0;
          if (elapsed > slowThresholdMs) {
            prefetchDisabled = true;
            metrics.prefetchDisabled = true;
            queue.length = 0;
          }
        } else {
          metrics.prefetchCancelled++;
        }
      })
      .catch(() => {
        if (next.epoch === epoch) {
          consecutiveErrors++;
          if (consecutiveErrors >= maxConsecutiveErrors) {
            prefetchDisabled = true;
            metrics.prefetchDisabled = true;
            queue.length = 0;
          }
        }
      })
      .finally(() => {
        activePrefetch = false;
        pumpQueue();
      });
  }

  function enqueuePrefetch<T>(
    key: string,
    priority: number,
    fetcher: () => Promise<T>,
  ): boolean {
    if (prefetchDisabled) return false;
    if (getCached<T>(key) !== undefined || inFlight.has(key)) return false;
    const existingIdx = queue.findIndex((item) => item.key === key);
    if (existingIdx !== -1) {
      if (priority < queue[existingIdx].priority) {
        queue[existingIdx].priority = priority;
      }
      return false;
    }

    const currentEpoch = epoch;
    queue.push({
      key,
      priority,
      epoch: currentEpoch,
      run: async () => {
        if (currentEpoch !== epoch) return;
        await fetchWithReuse(key, fetcher, "prefetch");
      },
    });
    pumpQueue();
    return true;
  }

  return {
    getCached,
    setCached,
    getUpdatedAt,
    getLatestUpdatedAt,
    fetchWithReuse,
    enqueuePrefetch,
    cancelPending,
    invalidatePrefix,
    invalidateAll,
    recordModalOpen,
    subscribe,
    getRevision: () => revision,
    getEpoch: () => epoch,
    getDynamicCommuneLimit: () => dynamicCommuneLimit,
    getMetrics: (): GrowthPrefetchMetrics => {
      refreshDerivedMetrics();
      return { ...metrics };
    },
  };
}

export type GrowthPrefetchController = ReturnType<typeof createGrowthPrefetchController>;

function selectAdaptiveByWeight<T>(
  items: T[],
  maxItems: number,
  getWeight: (item: T) => number,
  getLabel: (item: T) => string,
): T[] {
  if (maxItems <= 0 || items.length === 0) return [];
  const sorted = [...items].sort(
    (a, b) => getWeight(b) - getWeight(a) || getLabel(a).localeCompare(getLabel(b), "es"),
  );
  const total = sorted.reduce((sum, item) => sum + Math.max(0, getWeight(item)), 0);
  if (total <= 0) return sorted.slice(0, maxItems);

  const selected: T[] = [];
  let covered = 0;
  for (const item of sorted) {
    if (selected.length >= maxItems) break;
    selected.push(item);
    covered += Math.max(0, getWeight(item));
    if (selected.length >= 2 && covered / total >= 0.7) break;
  }
  return selected;
}

/**
 * Selecciona hasta `maxCommunes` comunas relevantes por compradores, deteniéndose antes
 * si ya se cubrió el 70% de los compradores del proveedor en esa vista (mínimo 1).
 */
export function selectAdaptiveTopCommunes<T extends { key: string; name: string; buyers: number }>(
  communes: T[],
  maxCommunes: number,
): T[] {
  return selectAdaptiveByWeight(communes, maxCommunes, (c) => c.buyers, (c) => c.name);
}

/**
 * Selecciona hasta `maxProducts` SKU con mayor participación en ventas netas,
 * deteniéndose antes si ya cubren el 70% de las ventas netas del proveedor.
 */
export function selectAdaptiveTopProducts<T extends { sku: string; salesNet: number | null }>(
  products: T[],
  maxProducts = 3,
): T[] {
  const positive = products.filter((p) => p.salesNet !== null && p.salesNet > 0);
  return selectAdaptiveByWeight(positive, maxProducts, (p) => p.salesNet ?? 0, (p) => p.sku);
}
