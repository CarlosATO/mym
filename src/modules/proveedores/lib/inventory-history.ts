export interface InventoryHistoryRow {
  series_date: string
  variant_id: number
  office_id: number
  variant_code: string | null
  physical_quantity: number | null
  reserved_quantity: number | null
  available_quantity: number | null
  physical_evidence: 'SNAPSHOT' | 'UNKNOWN'
  reserved_evidence: 'SNAPSHOT' | 'UNKNOWN'
  available_evidence: 'SNAPSHOT' | 'UNKNOWN'
  physical_break_confirmed: boolean | null
  physical_break_scope: 'SNAPSHOT' | 'INTRADAY' | 'BOTH' | null
  commercial_break_confirmed: boolean | null
  snapshot_present: boolean
  snapshot_captured_at: string | null
  intraday_event_count: number
  intraday_min_stock_after: number | null
  intraday_zero_observed: boolean
}

export interface InventoryHistoryCoverage {
  total_days: number
  physical: { observed_days: number; unknown_days: number }
  reserved: { observed_days: number; unknown_days: number }
  available: { observed_days: number; unknown_days: number }
  intraday: { days_with_events: number; days_with_zero: number }
}

export interface InventoryHistoryResult {
  coverage: InventoryHistoryCoverage
  rows: InventoryHistoryRow[]
}

export function sliceInventoryHistory(
  data: InventoryHistoryResult,
  from: string,
  to: string,
): InventoryHistoryResult {
  const rows = data.rows.filter(
    (row) => row.series_date >= from && row.series_date <= to,
  )
  const coverage: InventoryHistoryCoverage = {
    total_days: rows.length,
    physical: {
      observed_days: rows.filter((row) => row.physical_quantity !== null).length,
      unknown_days: rows.filter((row) => row.physical_quantity === null).length,
    },
    reserved: {
      observed_days: rows.filter((row) => row.reserved_quantity !== null).length,
      unknown_days: rows.filter((row) => row.reserved_quantity === null).length,
    },
    available: {
      observed_days: rows.filter((row) => row.available_quantity !== null).length,
      unknown_days: rows.filter((row) => row.available_quantity === null).length,
    },
    intraday: {
      days_with_events: rows.filter((row) => row.intraday_event_count > 0).length,
      days_with_zero: rows.filter((row) => row.intraday_zero_observed).length,
    },
  }
  return { coverage, rows }
}
