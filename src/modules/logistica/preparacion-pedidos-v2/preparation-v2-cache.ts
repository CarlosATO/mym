export type BoundedTtlCacheOptions = {
  maxEntries: number
  ttlMs: number
  now?: () => number
}

type CacheEntry<T> = {
  value: T
  expiresAt: number
  touchedAt: number
}

/**
 * Caché local acotada para V2.
 * - Máximo de entradas configurable (evita Map global sin cota).
 * - TTL conservador por entrada.
 * - Sin estado de módulo compartido: cada instancia pertenece a su consumidor.
 */
export class BoundedTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: BoundedTtlCacheOptions) {
    if (!Number.isFinite(options.maxEntries) || options.maxEntries < 1) {
      throw new Error('BoundedTtlCache requiere maxEntries >= 1')
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs < 1) {
      throw new Error('BoundedTtlCache requiere ttlMs >= 1')
    }
    this.maxEntries = Math.floor(options.maxEntries)
    this.ttlMs = Math.floor(options.ttlMs)
    this.now = options.now ?? Date.now
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    entry.touchedAt = this.now()
    return entry.value
  }

  set(key: string, value: T): void {
    const currentTime = this.now()
    this.prune(currentTime)
    if (this.entries.has(key)) this.entries.delete(key)
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (!oldestKey) break
      this.entries.delete(oldestKey)
    }
    this.entries.set(key, {
      value,
      expiresAt: currentTime + this.ttlMs,
      touchedAt: currentTime,
    })
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  prune(currentTime = this.now()): void {
    for (const [key, entry] of this.entries) {
      if (currentTime >= entry.expiresAt) this.entries.delete(key)
    }
  }

  get size(): number {
    this.prune()
    return this.entries.size
  }

  get limits(): { maxEntries: number; ttlMs: number } {
    return { maxEntries: this.maxEntries, ttlMs: this.ttlMs }
  }
}

export function createBoundedTtlCache<T>(options: BoundedTtlCacheOptions): BoundedTtlCache<T> {
  return new BoundedTtlCache<T>(options)
}
