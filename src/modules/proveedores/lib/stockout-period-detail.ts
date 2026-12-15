export interface StockoutPeriodDetail {
  sku: string
  description: string
  start_date: string
  end_date: string
  observed_days: number
  evidence_levels: string[]
  break_types?: string[]
  last_evidence_date: string
  stock_available: number | null
  stock_synced_at: string | null
  snapshots_from: string | null
  coverage_to: string | null
  observed_days_count: number | null
  unknown_days_count: number | null
}
