import type { InvoiceFinancialStatusOverlay } from './bsale-financial-balance-resolver'

/** Excel is already represented by a documented note when it was crosschecked. */
export function resolveUndocumentedHistoricalCreditClp(
  financial: InvoiceFinancialStatusOverlay | null | undefined,
): number {
  if (!financial || financial.linkedAdjustments.some(
    adjustment => adjustment.adjustmentCodeSii === '61' && adjustment.isCrosscheckedExcelBsale,
  )) return 0

  const balance = financial.financialBalance
  const amount = financial.historicalExcelCreditNoteAmountClp ??
    balance.historicalPendingExcelEvidence?.creditNoteAmountClp ??
    balance.historicalExcelEvidence?.creditNoteAmountClp ?? 0
  return Math.max(0, Math.round(Number(amount) || 0))
}
