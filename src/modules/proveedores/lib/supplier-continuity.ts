export interface ContinuityProductInput {
  sku: string
  description?: string | null
  variantId: number | string | null
}

export interface ContinuityStockInput {
  variantId: number | string | null
  quantityAvailable: number | string | null
  syncedAt: string | null
}

export interface SupplierContinuityResult {
  commercializedSkus: number
  availableSkus: number
  noStockSkus: number
  unknownInventorySkus: number
  availabilityPct: number | null
  inventoryUpdatedAt: string | null
  products: SupplierContinuityProduct[]
}

export type SupplierContinuityStatus = 'AVAILABLE' | 'NO_STOCK' | 'UNKNOWN'

export interface SupplierContinuityProduct {
  sku: string
  description: string | null
  quantityAvailable: number | null
  status: SupplierContinuityStatus
}

function numeric(value: number | string | null): number | null {
  if (value === null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Central inventory read model: office rows are summed by variant, never by
 * commercial zone. A missing or partial variant snapshot remains unknown.
 */
export function aggregateSupplierContinuity(
  products: ContinuityProductInput[],
  stockRows: ContinuityStockInput[],
): SupplierContinuityResult {
  const uniqueProducts = new Map<string, number | null>()
  const descriptions = new Map<string, string | null>()
  for (const product of products) {
    const sku = product.sku.trim()
    if (sku && !uniqueProducts.has(sku)) {
      uniqueProducts.set(sku, numeric(product.variantId))
      descriptions.set(sku, product.description?.trim() || null)
    }
  }

  const stockByVariant = new Map<number, { total: number; hasUnknown: boolean; rows: number }>()
  let inventoryUpdatedAt: string | null = null
  for (const row of stockRows) {
    const variantId = numeric(row.variantId)
    if (variantId === null || variantId <= 0) continue
    const quantity = numeric(row.quantityAvailable)
    const current = stockByVariant.get(variantId) ?? { total: 0, hasUnknown: false, rows: 0 }
    current.rows++
    if (quantity === null) current.hasUnknown = true
    else current.total += quantity
    stockByVariant.set(variantId, current)
    if (row.syncedAt && (!inventoryUpdatedAt || row.syncedAt > inventoryUpdatedAt)) inventoryUpdatedAt = row.syncedAt
  }

  let availableSkus = 0
  let noStockSkus = 0
  let unknownInventorySkus = 0
  const productResults: SupplierContinuityProduct[] = []
  for (const [sku, variantId] of uniqueProducts.entries()) {
    const snapshot = variantId === null ? null : stockByVariant.get(variantId)
    if (!snapshot || snapshot.hasUnknown || snapshot.rows === 0) {
      unknownInventorySkus++
      productResults.push({ sku, description: descriptions.get(sku) ?? null, quantityAvailable: null, status: 'UNKNOWN' })
    } else if (snapshot.total > 0) {
      availableSkus++
      productResults.push({ sku, description: descriptions.get(sku) ?? null, quantityAvailable: snapshot.total, status: 'AVAILABLE' })
    } else {
      noStockSkus++
      productResults.push({ sku, description: descriptions.get(sku) ?? null, quantityAvailable: snapshot.total, status: 'NO_STOCK' })
    }
  }

  const commercializedSkus = uniqueProducts.size
  return {
    commercializedSkus,
    availableSkus,
    noStockSkus,
    unknownInventorySkus,
    availabilityPct: commercializedSkus ? round2((availableSkus / commercializedSkus) * 100) : null,
    inventoryUpdatedAt,
    products: productResults.sort((a, b) => a.sku.localeCompare(b.sku, 'es')),
  }
}
