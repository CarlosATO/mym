import type { StockBreakType } from '@/modules/proveedores/lib/purchases-sales-series'

export interface ProductRankingItem {
  sku: string
  description: string
  variantId: number | null
  unitsSold: number | null
  unitsUncertain: boolean
  salesNet: number | null
  cogsNet: number | null
  profitNet: number | null
  marginPct: number | null
  cogsComplete: boolean
  stockAvailable: number | null
  stockoutDays: number | null
  stockoutBreakTypes?: StockBreakType[]
}

export interface ProductRankingResult {
  supplierId: string
  cutoffDate: string
  from: string
  to: string
  items: ProductRankingItem[]
}

export type ProductRankingSortKey =
  | 'sku'
  | 'description'
  | 'unitsSold'
  | 'salesNet'
  | 'profitNet'
  | 'marginPct'
  | 'stockAvailable'
  | 'stockoutDays'

export type SortDirection = 'asc' | 'desc'

export function filterAndSortProductRanking(
  items: ProductRankingItem[],
  search: string,
  sortKey: ProductRankingSortKey,
  direction: SortDirection,
): ProductRankingItem[] {
  const needle = search.trim().toLocaleLowerCase('es')
  const filtered = needle
    ? items.filter(
        (item) =>
          item.sku.toLocaleLowerCase('es').includes(needle) ||
          item.description.toLocaleLowerCase('es').includes(needle),
      )
    : [...items]

  const factor = direction === 'asc' ? 1 : -1

  return filtered.sort((a, b) => {
    if (sortKey === 'sku' || sortKey === 'description') {
      const cmp = a[sortKey].localeCompare(b[sortKey], 'es')
      return cmp !== 0 ? cmp * factor : a.sku.localeCompare(b.sku, 'es')
    }

    const va = a[sortKey]
    const vb = b[sortKey]
    if (va === null && vb === null) return a.sku.localeCompare(b.sku, 'es')
    if (va === null) return 1
    if (vb === null) return -1
    if (va !== vb) return (va - vb) * factor
    return a.sku.localeCompare(b.sku, 'es')
  })
}
