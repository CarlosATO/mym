import type { RouteGuideProfitabilitySummaryV1 } from '@/app/actions/logistica/guias-ruta';

export const PROFITABILITY_CACHE_TTL_MS = 120_000;
export const PROFITABILITY_CACHE_MAX_ENTRIES = 250;

interface CacheEntry {
  value: RouteGuideProfitabilitySummaryV1;
  expiresAt: number;
}

export interface ProfitabilityPartitionResult {
  cachedByGuideId: Record<string, RouteGuideProfitabilitySummaryV1>;
  guidesToFetch: Array<{ id: string; companyId: string }>;
}

/**
 * Bounded, company-isolated in-memory cache for route guide profitability summaries.
 * Never persists to browser storage and never caches failed/null responses.
 */
export class RouteGuideProfitabilityCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Set<string>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options?: { ttlMs?: number; maxEntries?: number }) {
    this.ttlMs = options?.ttlMs ?? PROFITABILITY_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? PROFITABILITY_CACHE_MAX_ENTRIES;
  }

  get size(): number {
    return this.entries.size;
  }

  static makeKey(companyId: string, guideId: string): string {
    return `${companyId}:${guideId}`;
  }

  get(companyId: string, guideId: string, now = Date.now()): RouteGuideProfitabilitySummaryV1 | undefined {
    if (!companyId || !guideId) return undefined;
    const key = RouteGuideProfitabilityCache.makeKey(companyId, guideId);
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }

    // Refresh insertion order for LRU eviction
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(
    companyId: string,
    guideId: string,
    value: RouteGuideProfitabilitySummaryV1 | null | undefined,
    now = Date.now()
  ): void {
    if (!companyId || !guideId || !value) return;
    const key = RouteGuideProfitabilityCache.makeKey(companyId, guideId);

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      value,
      expiresAt: now + this.ttlMs,
    });
  }

  partitionGuides(
    guides: Array<{ id: string; company_id?: string | null }>,
    now = Date.now()
  ): ProfitabilityPartitionResult {
    const cachedByGuideId: Record<string, RouteGuideProfitabilitySummaryV1> = {};
    const guidesToFetch: Array<{ id: string; companyId: string }> = [];
    const seenFetchIds = new Set<string>();

    for (const guide of guides) {
      const companyId = guide.company_id ?? '';
      if (!companyId || !guide.id) continue;

      const cached = this.get(companyId, guide.id, now);
      if (cached) {
        cachedByGuideId[guide.id] = cached;
        continue;
      }

      const key = RouteGuideProfitabilityCache.makeKey(companyId, guide.id);
      if (!this.inFlight.has(key) && !seenFetchIds.has(key)) {
        seenFetchIds.add(key);
        guidesToFetch.push({ id: guide.id, companyId });
      }
    }

    return { cachedByGuideId, guidesToFetch };
  }

  markInFlight(guides: Array<{ id: string; companyId: string }>): void {
    for (const g of guides) {
      if (g.companyId && g.id) {
        this.inFlight.add(RouteGuideProfitabilityCache.makeKey(g.companyId, g.id));
      }
    }
  }

  clearInFlight(guides: Array<{ id: string; companyId: string }>): void {
    for (const g of guides) {
      if (g.companyId && g.id) {
        this.inFlight.delete(RouteGuideProfitabilityCache.makeKey(g.companyId, g.id));
      }
    }
  }

  invalidateGuide(guideId: string, companyId?: string): void {
    if (!guideId) return;
    if (companyId) {
      const key = RouteGuideProfitabilityCache.makeKey(companyId, guideId);
      this.entries.delete(key);
      this.inFlight.delete(key);
      return;
    }

    const suffix = `:${guideId}`;
    for (const key of [...this.entries.keys()]) {
      if (key.endsWith(suffix)) {
        this.entries.delete(key);
      }
    }
    for (const key of [...this.inFlight]) {
      if (key.endsWith(suffix)) {
        this.inFlight.delete(key);
      }
    }
  }

  invalidateCompany(companyId: string): void {
    if (!companyId) return;
    const prefix = `${companyId}:`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
    for (const key of [...this.inFlight]) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }
}
