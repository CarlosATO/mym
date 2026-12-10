import type {
  BsaleBodegaReconciliationReport,
  ReconciledInvoiceEntry,
} from './bsale-bodega-reconciliation'
import type {
  DiscrepancyStatus,
  InvoiceInboxSummary,
  InvoicePaymentRecord,
  InvoicePaymentsHistory,
  InvoiceValidationStatus,
  PriorPaymentStatus,
  ReceiptInvoiceCandidate,
} from './types'

const CAYLO_COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'

export type DueDateSourceKind =
  | 'SAVED'
  | 'MANUAL'
  | 'PURCHASE_ORDER'
  | 'SUPPLIER'
  | null

export type FinancialAccreditationStatus =
  | 'ACCREDITED_PAID'
  | 'HISTORICAL_EXCEL_PAID'
  | 'HISTORICAL_EXCEL_PENDING'
  | 'ACCREDITED_PARTIAL_BALANCE'
  | 'ACCREDITED_OPEN_BALANCE'
  | 'BLOCKED_BY_DISCREPANCY'
  | 'UNACCREDITED_HISTORICAL_PAYMENT'

export type PaymentBlockReasonCode =
  | 'NONE'
  | 'ALREADY_FULLY_PAID'
  | 'UNRESOLVED_MONETARY_DISCREPANCY'
  | 'UNRESOLVED_DATE_OR_RECEIPT_DISCREPANCY'
  | 'NO_WAREHOUSE_RECEIPT'
  | 'PENDING_DOCUMENTARY_LINK'
  | 'UNACCREDITED_PRIOR_PAYMENTS'
  | 'MISSING_DUE_DATE'

export interface PurchaseOrderPaymentTermsInput {
  id: string
  correlative?: string | null
  payment_terms?: string | null
}

export interface SupplierCreditTermsInput {
  id: string
  business_name?: string | null
  fantasy_name?: string | null
  rut?: string | null
  rut_normalized?: string | null
  payment_terms?: string | null
  credit_days?: number | null
}

export interface CxpReceiptDueDateRow {
  candidate_id: string
  invoice_id: string | null
  due_date: string | null
  suggested_due_date: string | null
  due_date_source: DueDateSourceKind
}

export interface ResolvedInvoiceDueDateInfo {
  dueDate: string | null
  suggestedDueDate: string | null
  source: DueDateSourceKind
  sourceLabel: string
  creditDaysApplied: number | null
  rawTermsSummary: string | null
  hasAmbiguousPurchaseOrderTerms: boolean
  canEditDueDate: boolean
}

export type HistoricalExcelPaymentDateBasis =
  | 'EXCEL_COLUMN_H'
  | 'ASSUMED_DOCUMENT_DATE'

export interface HistoricalPaidExcelMatchInput {
  batch_id: string
  source_row: number
  issuer_rut_normalized: string
  document_folio: string
  document_issue_date: string
  reference_payment_date: string
  payment_date_basis: HistoricalExcelPaymentDateBasis
  document_total_clp: number
  credit_note_amount_clp: number | null
  has_excel_observation: boolean
  declared_payment_status: 'FULLY_PAID_PRIOR'
  declared_pending_balance_clp: number
  sii_matches: number
  sii_document_id: number | null
  sii_emission_date: string | null
  sii_total_clp: number | null
  sii_code: string | null
  sii_match_status: string
}

export interface HistoricalPaidExcelEvidence {
  batchId: string
  sourceRow: number
  referencePaymentDate: string
  paymentDateBasis: HistoricalExcelPaymentDateBasis
  paymentDateBasisLabel: string
  documentTotalClp: number
  creditNoteAmountClp: number | null
  hasExcelObservation: boolean
  declaredPaymentStatus: 'FULLY_PAID_PRIOR'
  declaredPendingBalanceClp: number
}

export interface HistoricalPendingExcelMatchInput {
  batch_id: string
  source_row: number
  issuer_rut_normalized: string
  supplier_name: string | null
  document_folio: string
  document_issue_date: string
  excel_due_date: string | null
  original_amount_clp: number
  credit_note_amount_clp: number
  pending_balance_clp: number
  excel_observation: string | null
  declared_payment_status: 'HISTORICAL_PENDING_EXCEL'
  sii_matches: number
  sii_document_id: number | null
  sii_emission_date: string | null
  sii_total_clp: number | null
  sii_code: string | null
  sii_match_status: string
}

export interface HistoricalPendingExcelEvidence {
  batchId: string
  sourceRow: number
  originalAmountClp: number
  creditNoteAmountClp: number
  pendingBalanceClp: number
  excelObservation: string | null
  declaredPaymentStatus: 'HISTORICAL_PENDING_EXCEL'
}

export interface ThirdPartyAdjustmentLinkInput {
  id: string
  company_id: string
  adjustment_document_id: string
  adjustment_bsale_document_id: number | null
  adjustment_code_sii: string | null
  adjustment_folio: string | null
  adjustment_emission_date: string | null
  adjustment_issuer_rut_normalized: string | null
  target_document_id: string | null
  target_bsale_document_id: number | null
  target_document_type: string | null
  target_document_folio: string | null
  evidence_status: string
  source_row: number | null
  source_file: string | null
  source_observation: string | null
  adjustment_amount_clp: number | null
  allocation_amount_clp: number | null
  adjustment_pdf_url?: string | null
}

export interface LinkedThirdPartyAdjustment {
  id: string
  adjustmentBsaleDocumentId: number | null
  adjustmentCodeSii: string
  adjustmentTypeLabel: string
  adjustmentFolio: string
  adjustmentEmissionDate: string | null
  adjustmentAmountClp: number
  adjustmentPdfUrl?: string | null
  allocationAmountClp: number | null
  effectiveAmountClp: number
  evidenceStatus: string
  evidenceLabel: string
  isCrosscheckedExcelBsale: boolean
  sourceRow: number | null
  sourceObservation: string | null
}

export interface ResolvedInvoiceFinancialBalance {
  accreditationStatus: FinancialAccreditationStatus
  accreditationLabel: string
  accreditationDetail: string
  isBalanceAccredited: boolean
  siiTotalAmountClp: number | null
  accreditedTotalAmountClp: number | null
  creditNoteAmountClp: number | null
  debitNoteAmountClp?: number | null
  initialBalanceClp: number | null
  priorPaidAmountClp: number | null
  modulePaidAmountClp: number | null
  totalPaidAmountClp: number | null
  currentBalanceClp: number | null
  isFullyPaid: boolean
  activePaymentsCount: number
  reversedPaymentsCount: number
  reversedAmountClp: number
  paymentsHistory: InvoicePaymentRecord[]
  historicalExcelEvidence: HistoricalPaidExcelEvidence | null
  historicalPendingExcelEvidence: HistoricalPendingExcelEvidence | null
}

export type PaymentScheduleStatus = 'ACTIVE' | 'FULFILLED' | 'CANCELLED'

export type PaymentScheduleTimingStatus =
  | 'OVERDUE'
  | 'TODAY'
  | 'UPCOMING'
  | 'FULFILLED'
  | 'CANCELLED'

export interface PaymentScheduleInput {
  id: string
  company_id: string
  invoice_id?: string | null
  bsale_document_id: number | null
  scheduled_payment_date: string
  scheduled_amount?: number | string | null
  paid_amount?: number | string | null
  status: PaymentScheduleStatus | string
  created_by?: string | null
  created_at?: string | null
  updated_by?: string | null
  updated_at?: string | null
  cancelled_by?: string | null
  cancelled_at?: string | null
  cancellation_reason?: string | null
  fulfilled_by?: string | null
  fulfilled_at?: string | null
}

export interface ResolvedPaymentScheduleItem {
  id: string
  scheduledPaymentDate: string
  scheduledAmountClp: number
  paidAmountClp: number
  remainingAmountClp: number
  status: PaymentScheduleStatus
  timingStatus: PaymentScheduleTimingStatus
  createdAt: string | null
  updatedAt: string | null
  cancelledAt: string | null
  cancellationReason: string | null
  fulfilledAt: string | null
}

export interface ResolvedPaymentScheduleInfo {
  scheduleId: string | null
  scheduledPaymentDate: string | null
  status: PaymentScheduleStatus | null
  isScheduledActive: boolean
  activeCount: number
  totalScheduledClp: number
  availableToScheduleClp: number
  overScheduledClp: number
  nextTimingStatus: PaymentScheduleTimingStatus | null
  hasOverdueSchedule: boolean
  hasTodaySchedule: boolean
  items: ResolvedPaymentScheduleItem[]
}

export function getChileTodayCivilDate(referenceDate: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(referenceDate)
}

export function resolvePaymentScheduleInfo(params: {
  schedules: PaymentScheduleInput[]
  pendingBalanceClp: number
  isFullyPaid: boolean
  todayCivilDate?: string
}): ResolvedPaymentScheduleInfo {
  const todayCivilDate = params.todayCivilDate ?? getChileTodayCivilDate()
  const pendingBalanceClp = Math.max(Math.round(params.pendingBalanceClp), 0)

  const deduped = new Map<string, PaymentScheduleInput>()
  for (const row of params.schedules) {
    if (row?.id && !deduped.has(row.id)) {
      deduped.set(row.id, row)
    }
  }

  const items: ResolvedPaymentScheduleItem[] = Array.from(deduped.values())
    .map(row => {
      const rawStatus =
        row.status === 'ACTIVE' || row.status === 'FULFILLED' || row.status === 'CANCELLED'
          ? row.status
          : 'CANCELLED'
      const effectiveStatus: PaymentScheduleStatus =
        rawStatus === 'ACTIVE' && params.isFullyPaid ? 'FULFILLED' : rawStatus

      const rawAmount = Number(row.scheduled_amount)
      const scheduledAmountClp =
        Number.isFinite(rawAmount) && rawAmount > 0
          ? Math.round(rawAmount)
          : pendingBalanceClp
      const rawPaid = Number(row.paid_amount ?? 0)
      const paidAmountClp =
        Number.isFinite(rawPaid) && rawPaid > 0
          ? Math.min(Math.round(rawPaid), scheduledAmountClp)
          : 0
      const remainingAmountClp =
        effectiveStatus === 'ACTIVE'
          ? Math.max(scheduledAmountClp - paidAmountClp, 0)
          : 0

      const dateStr = row.scheduled_payment_date
      let timingStatus: PaymentScheduleTimingStatus
      if (effectiveStatus === 'CANCELLED') {
        timingStatus = 'CANCELLED'
      } else if (effectiveStatus === 'FULFILLED') {
        timingStatus = 'FULFILLED'
      } else if (dateStr < todayCivilDate) {
        timingStatus = 'OVERDUE'
      } else if (dateStr === todayCivilDate) {
        timingStatus = 'TODAY'
      } else {
        timingStatus = 'UPCOMING'
      }

      return {
        id: row.id,
        scheduledPaymentDate: dateStr,
        scheduledAmountClp,
        paidAmountClp,
        remainingAmountClp,
        status: effectiveStatus,
        timingStatus,
        createdAt: row.created_at ?? null,
        updatedAt: row.updated_at ?? null,
        cancelledAt: row.cancelled_at ?? null,
        cancellationReason: row.cancellation_reason ?? null,
        fulfilledAt: row.fulfilled_at ?? null,
      }
    })
    .sort((a, b) => {
      const byDate = a.scheduledPaymentDate.localeCompare(b.scheduledPaymentDate)
      if (byDate !== 0) return byDate
      return (a.createdAt ?? '').localeCompare(b.createdAt ?? '')
    })

  const activeItems = items.filter(i => i.status === 'ACTIVE')
  const fulfilledItems = items.filter(i => i.status === 'FULFILLED')
  const totalScheduledClp = activeItems.reduce(
    (sum, item) => sum + item.remainingAmountClp,
    0,
  )
  const availableToScheduleClp = Math.max(pendingBalanceClp - totalScheduledClp, 0)
  const overScheduledClp = Math.max(totalScheduledClp - pendingBalanceClp, 0)
  const nextActive = activeItems[0] ?? null

  return {
    scheduleId: nextActive?.id ?? items[0]?.id ?? null,
    scheduledPaymentDate: nextActive?.scheduledPaymentDate ?? null,
    status: nextActive
      ? 'ACTIVE'
      : fulfilledItems.length > 0
        ? 'FULFILLED'
        : items.length > 0
          ? 'CANCELLED'
          : null,
    isScheduledActive: activeItems.length > 0,
    activeCount: activeItems.length,
    totalScheduledClp,
    availableToScheduleClp,
    overScheduledClp,
    nextTimingStatus: nextActive
      ? nextActive.timingStatus
      : fulfilledItems.length > 0
        ? 'FULFILLED'
        : null,
    hasOverdueSchedule: activeItems.some(i => i.timingStatus === 'OVERDUE'),
    hasTodaySchedule: activeItems.some(i => i.timingStatus === 'TODAY'),
    items,
  }
}

export interface SuggestedScheduleAllocation {
  scheduleId: string
  scheduledPaymentDate: string
  remainingAmountClp: number
  suggestedAmountClp: number
}

/**
 * Sugiere asignación de un pago entre cuotas activas de la misma obligación,
 * priorizando la programación pendiente más antigua.
 */
export function suggestScheduleAllocations(
  items: ResolvedPaymentScheduleItem[],
  paymentAmountClp: number,
): SuggestedScheduleAllocation[] {
  let remainingToAllocate = Math.max(Math.round(paymentAmountClp), 0)
  const activeWithPending = items
    .filter(i => i.status === 'ACTIVE' && i.remainingAmountClp > 0)
    .sort((a, b) =>
      a.scheduledPaymentDate.localeCompare(b.scheduledPaymentDate),
    )

  return activeWithPending.map(item => {
    const suggested = Math.min(remainingToAllocate, item.remainingAmountClp)
    remainingToAllocate = Math.max(remainingToAllocate - suggested, 0)
    return {
      scheduleId: item.id,
      scheduledPaymentDate: item.scheduledPaymentDate,
      remainingAmountClp: item.remainingAmountClp,
      suggestedAmountClp: suggested,
    }
  })
}

export interface ResolvedPaymentBlockInfo {
  isBlocked: boolean
  canRegisterPayment: boolean
  operableBalanceClp?: number | null
  primaryReasonCode: PaymentBlockReasonCode
  primaryReasonLabel: string
  reasons: string[]
}

/**
 * Retorna el saldo operable efectivo en CLP para una obligación financiera
 * (acreditada, histórica pendiente Excel o SII válida operable sin clasificación previa),
 * considerando NC/ND y pagos anteriores. Retorna 0 si está pagada o bloqueada.
 */
export function resolveEffectiveOperableBalanceClp(
  overlay: InvoiceFinancialStatusOverlay | null | undefined,
): number {
  if (!overlay || overlay.financialBalance.isFullyPaid) return 0
  if (!overlay.paymentBlock.canRegisterPayment) return 0
  const raw =
    overlay.financialBalance.currentBalanceClp ??
    overlay.financialBalance.historicalPendingExcelEvidence
      ?.pendingBalanceClp ??
    overlay.paymentBlock.operableBalanceClp ??
    0
  return Math.max(0, Math.round(raw))
}

export interface InvoiceFinancialStatusOverlay {
  reconciliationKey: string
  cxpCandidateId: string | null
  cxpInvoiceId: string | null
  cxpValidationStatus: InvoiceValidationStatus | null
  cxpDiscrepancyStatus: DiscrepancyStatus | null
  cxpDiscrepancyResolutionNote: string | null
  cxpPriorPaymentStatus: PriorPaymentStatus | null
  cxpHistoricalInitialBalance: number | null
  cxpHistoricalBalanceCutoffDate: string | null
  cxpValidatedAt: string | null
  dueDateInfo: ResolvedInvoiceDueDateInfo
  financialBalance: ResolvedInvoiceFinancialBalance
  paymentBlock: ResolvedPaymentBlockInfo
  linkedAdjustments: LinkedThirdPartyAdjustment[]
  /** Importe histórico Excel con identidad SII exacta, independiente del estado del saldo. */
  historicalExcelCreditNoteAmountClp?: number | null
  paymentSchedule: ResolvedPaymentScheduleInfo
  effectivePaymentDate: string | null
  supplierBusinessName?: string | null
  supplierFantasyName?: string | null
}

export interface BsaleFinancialSummaryCounts {
  totalEvaluatedInvoices: number
  accreditedBalanceInvoicesCount: number
  accreditedFullyPaidCount: number
  historicalExcelPaidCount: number
  historicalExcelInformedDateCount: number
  historicalExcelAssumedDateCount: number
  historicalExcelPendingCount: number
  historicalExcelPendingTotalClp: number
  accreditedPartialBalanceCount: number
  accreditedOpenBalanceCount: number
  unaccreditedHistoricalPaymentCount: number
  blockedByMonetaryOrDocumentaryDiscrepancyCount: number
  withEffectiveDueDateCount: number
  dueDateBySource: {
    SAVED: number
    MANUAL: number
    PURCHASE_ORDER: number
    SUPPLIER: number
    UNRESOLVED: number
  }
}

export interface BsaleBodegaFinancialReconciliationView {
  report: BsaleBodegaReconciliationReport
  financialByKey: Record<string, InvoiceFinancialStatusOverlay>
  financialCounts: BsaleFinancialSummaryCounts
}

/**
 * Replica en TypeScript la regla exacta de PostgreSQL `cuentas_por_pagar.explicit_credit_days(p_terms)`:
 * Solo acepta un número explícito (1 a 3650), opcionalmente seguido de "día" o "días".
 * No interpreta textos ambiguos como "PRE PAGO", "CONTADO" o RUTs mal cargados en el campo.
 */
export function parseExplicitCreditDays(
  rawTerms: string | null | undefined,
): number | null {
  const trimmed = String(rawTerms ?? '').trim()
  if (!trimmed) return null
  const match = /^([0-9]{1,4})(?:\s+d[ií]as?)?$/i.exec(trimmed)
  if (!match) return null
  const days = Number(match[1])
  if (!Number.isInteger(days) || days < 1 || days > 3650) return null
  return days
}

export function addCivilDaysToIsoDate(
  isoDate: string | null | undefined,
  days: number,
): string | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null
  if (!Number.isInteger(days) || days < 0 || days > 3650) return null
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  if (Number.isNaN(dt.getTime())) return null
  return dt.toISOString().slice(0, 10)
}

function normalizeRutKey(rawRut: string | null | undefined): string | null {
  const cleaned = String(rawRut ?? '')
    .trim()
    .toUpperCase()
    .replace(/[.-\s]/g, '')
  return /^[0-9]{7,8}[0-9K]$/.test(cleaned) ? cleaned : null
}

function normalizeFolioKey(rawFolio: string | null | undefined): string | null {
  const trimmed = String(rawFolio ?? '').trim()
  if (!/^[0-9]+$/.test(trimmed)) return null
  return trimmed.replace(/^0+([0-9])/, '$1')
}

export function dueDateSourceShortLabel(source: DueDateSourceKind): string {
  switch (source) {
    case 'SAVED':
      return 'Confirmado CxP'
    case 'MANUAL':
      return 'Corregido manual'
    case 'PURCHASE_ORDER':
      return 'Sugerido OC'
    case 'SUPPLIER':
      return 'Sugerido proveedor'
    default:
      return 'Por confirmar'
  }
}

/**
 * Resuelve la fecha de vencimiento y su fuente verificada para una entrada del motor Bsale ↔ Bodega,
 * respetando la jerarquía de `public.cxp_receipt_due_dates()`:
 *   1. SAVED (`cuentas_por_pagar.invoices.due_date`)
 *   2. MANUAL (`cuentas_por_pagar.pending_due_dates.due_date`)
 *   3. PURCHASE_ORDER (`issue_date + explicit_credit_days(po.payment_terms)`)
 *   4. SUPPLIER (`issue_date + supplier.credit_days` entre 1 y 3650)
 */
export function resolveEntryDueDateInfo(params: {
  entry: ReconciledInvoiceEntry
  cxpCandidate: ReceiptInvoiceCandidate | undefined
  cxpSummary: InvoiceInboxSummary | undefined
  cxpDueDateRow: CxpReceiptDueDateRow | undefined
  purchaseOrdersById: Map<string, PurchaseOrderPaymentTermsInput>
  suppliersByRut: Map<string, SupplierCreditTermsInput>
}): ResolvedInvoiceDueDateInfo {
  const {
    entry,
    cxpCandidate,
    cxpSummary,
    cxpDueDateRow,
    purchaseOrdersById,
    suppliersByRut,
  } = params

  const baseEmissionDate =
    cxpSummary?.issue_date ??
    entry.dates.siiEmissionDate ??
    entry.dates.receiptDocumentDates[0] ??
    null

  const isSiiCanceled = Boolean(
    entry.siiStatus?.some(s => s.trim().toUpperCase().includes('ANU')),
  )
  const canEditDueDate =
    Boolean(cxpCandidate?.candidate_id && !cxpCandidate.blocked_reason) ||
    Boolean(cxpSummary?.id) ||
    (!isSiiCanceled && entry.bsaleDocumentId !== null)

  // Evaluar términos de OC vinculadas y proveedor para conocer los días de crédito aplicables
  const linkedPos = entry.purchaseOrderIds
    .map(id => purchaseOrdersById.get(id))
    .filter((p): p is PurchaseOrderPaymentTermsInput => Boolean(p))

  let hasAmbiguousPurchaseOrderTerms = false
  const explicitPoDaysSet = new Set<number>()
  const rawPoTermsList: string[] = []

  for (const po of linkedPos) {
    const rawTerm = String(po.payment_terms ?? '').trim()
    if (!rawTerm) continue
    rawPoTermsList.push(rawTerm)
    const parsed = parseExplicitCreditDays(rawTerm)
    if (parsed === null) {
      hasAmbiguousPurchaseOrderTerms = true
    } else {
      explicitPoDaysSet.add(parsed)
    }
  }

  if (explicitPoDaysSet.size > 1) {
    hasAmbiguousPurchaseOrderTerms = true
  }

  const singlePoDays =
    !hasAmbiguousPurchaseOrderTerms && explicitPoDaysSet.size === 1
      ? Array.from(explicitPoDaysSet)[0]
      : null

  const supplier = entry.issuerRutNormalized
    ? suppliersByRut.get(entry.issuerRutNormalized)
    : undefined

  const supplierCreditDays =
    supplier &&
    typeof supplier.credit_days === 'number' &&
    Number.isInteger(supplier.credit_days) &&
    supplier.credit_days >= 1 &&
    supplier.credit_days <= 3650
      ? supplier.credit_days
      : supplier
        ? parseExplicitCreditDays(supplier.payment_terms)
        : null

  const computedSuggestedDays =
    hasAmbiguousPurchaseOrderTerms
      ? null
      : singlePoDays !== null
        ? singlePoDays
        : supplierCreditDays
  const computedSuggestedSource: DueDateSourceKind =
    hasAmbiguousPurchaseOrderTerms
      ? null
      : singlePoDays !== null
        ? 'PURCHASE_ORDER'
        : supplierCreditDays !== null
          ? 'SUPPLIER'
          : null
  const computedSuggestedDate =
    baseEmissionDate && computedSuggestedDays !== null
      ? addCivilDaysToIsoDate(baseEmissionDate, computedSuggestedDays)
      : null

  const rawTermsSummary =
    rawPoTermsList.length > 0
      ? `OC: ${Array.from(new Set(rawPoTermsList)).join(', ')}`
      : supplierCreditDays !== null
        ? `Proveedor: ${supplierCreditDays} días`
        : supplier?.payment_terms
          ? `Proveedor: ${supplier.payment_terms}`
          : null

  // 1. Si existe factura incorporada con due_date confirmado en cuentas_por_pagar.invoices
  if (cxpSummary?.due_date) {
    return {
      dueDate: cxpSummary.due_date,
      suggestedDueDate:
        cxpDueDateRow?.suggested_due_date ?? computedSuggestedDate,
      source: 'SAVED',
      sourceLabel: dueDateSourceShortLabel('SAVED'),
      creditDaysApplied: computedSuggestedDays,
      rawTermsSummary,
      hasAmbiguousPurchaseOrderTerms,
      canEditDueDate,
    }
  }

  // 2. Si public.cxp_receipt_due_dates() devolvió una fecha (SAVED, MANUAL, PURCHASE_ORDER o SUPPLIER)
  //    Recalculamos sobre la fecha oficial de emisión SII cuando la fuente es PURCHASE_ORDER o SUPPLIER
  //    y la fecha digitada en Bodega difería de la emisión SII.
  if (cxpDueDateRow) {
    if (
      cxpDueDateRow.due_date_source === 'SAVED' ||
      cxpDueDateRow.due_date_source === 'MANUAL'
    ) {
      return {
        dueDate: cxpDueDateRow.due_date,
        suggestedDueDate:
          cxpDueDateRow.suggested_due_date ?? computedSuggestedDate,
        source: cxpDueDateRow.due_date_source,
        sourceLabel: dueDateSourceShortLabel(cxpDueDateRow.due_date_source),
        creditDaysApplied: computedSuggestedDays,
        rawTermsSummary,
        hasAmbiguousPurchaseOrderTerms,
        canEditDueDate,
      }
    }
  }

  // 3. Sugerencia calculada desde OC vinculada o días de crédito del proveedor sobre la fecha de emisión SII
  if (computedSuggestedDate && computedSuggestedSource) {
    return {
      dueDate: computedSuggestedDate,
      suggestedDueDate: computedSuggestedDate,
      source: computedSuggestedSource,
      sourceLabel: dueDateSourceShortLabel(computedSuggestedSource),
      creditDaysApplied: computedSuggestedDays,
      rawTermsSummary,
      hasAmbiguousPurchaseOrderTerms,
      canEditDueDate,
    }
  }

  // 4. Fallback a sugerencia de cxp_receipt_due_dates si existiera
  if (cxpDueDateRow?.due_date && cxpDueDateRow.due_date_source) {
    return {
      dueDate: cxpDueDateRow.due_date,
      suggestedDueDate: cxpDueDateRow.suggested_due_date,
      source: cxpDueDateRow.due_date_source,
      sourceLabel: dueDateSourceShortLabel(cxpDueDateRow.due_date_source),
      creditDaysApplied: computedSuggestedDays,
      rawTermsSummary,
      hasAmbiguousPurchaseOrderTerms,
      canEditDueDate,
    }
  }

  return {
    dueDate: null,
    suggestedDueDate: null,
    source: null,
    sourceLabel: dueDateSourceShortLabel(null),
    creditDaysApplied: null,
    rawTermsSummary,
    hasAmbiguousPurchaseOrderTerms,
    canEditDueDate,
  }
}

/**
 * Calcula el estado financiero acreditado, pagos asociados de forma inequívoca y
 * bloqueos de pago para cada entrada del reporte de conciliación Bsale ↔ Bodega.
 *
 * Reglas fundamentales:
 * - Solo acredita saldo cuando la factura está vinculada por identidad documental exacta
 *   `(company_id, issuer_rut_normalized, document_folio)` a un registro `VALIDATED` en
 *   `cuentas_por_pagar.invoices` con `prior_payment_status <> 'UNREVIEWED'`.
 * - Las facturas cuyo estado de pagos históricos aún no se ha acreditado NUNCA se clasifican
 *   como impagas ni exponen `currentBalanceClp = siiTotalAmountClp` (`currentBalanceClp: null`).
 * - Respeta estrictamente el bloqueo de pago ante discrepancias monetarias o documentales no resueltas.
 */
export function buildBsaleBodegaFinancialReconciliationView(params: {
  report: BsaleBodegaReconciliationReport
  cxpCandidates?: ReceiptInvoiceCandidate[]
  cxpSummaries?: InvoiceInboxSummary[]
  cxpDueDates?: CxpReceiptDueDateRow[]
  cxpPaymentsByInvoiceId?: Record<string, InvoicePaymentsHistory>
  historicalPaidExcelMatches?: HistoricalPaidExcelMatchInput[]
  historicalPendingExcelMatches?: HistoricalPendingExcelMatchInput[]
  thirdPartyAdjustmentLinks?: ThirdPartyAdjustmentLinkInput[]
  paymentSchedules?: PaymentScheduleInput[]
  monetaryToleranceClp?: number
  purchaseOrders?: PurchaseOrderPaymentTermsInput[]
  suppliers?: SupplierCreditTermsInput[]
}): BsaleBodegaFinancialReconciliationView {
  const { report } = params
  const monetaryToleranceClp = Math.max(
    0,
    Math.round(Number(params.monetaryToleranceClp ?? 500)),
  )
  const cxpCandidates = params.cxpCandidates ?? []
  const cxpSummaries = params.cxpSummaries ?? []
  const cxpDueDates = params.cxpDueDates ?? []
  const cxpPaymentsByInvoiceId = params.cxpPaymentsByInvoiceId ?? {}

  const historicalExcelByBsaleId = new Map<
    number,
    HistoricalPaidExcelMatchInput
  >()
  for (const row of params.historicalPaidExcelMatches ?? []) {
    if (
      row.sii_match_status === 'EXACT' &&
      row.sii_matches === 1 &&
      row.sii_document_id !== null &&
      row.declared_payment_status === 'FULLY_PAID_PRIOR' &&
      Number(row.declared_pending_balance_clp) === 0
    ) {
      historicalExcelByBsaleId.set(Number(row.sii_document_id), row)
    }
  }

  const historicalPendingExcelByBsaleId = new Map<
    number,
    HistoricalPendingExcelMatchInput
  >()
  for (const row of params.historicalPendingExcelMatches ?? []) {
    if (
      row.sii_match_status === 'EXACT' &&
      row.sii_matches === 1 &&
      row.sii_document_id !== null &&
      row.declared_payment_status === 'HISTORICAL_PENDING_EXCEL' &&
      Number(row.pending_balance_clp) > 0 &&
      !historicalExcelByBsaleId.has(Number(row.sii_document_id))
    ) {
      historicalPendingExcelByBsaleId.set(Number(row.sii_document_id), row)
    }
  }

  const candidateByIdentity = new Map<string, ReceiptInvoiceCandidate>()
  for (const cand of cxpCandidates) {
    const rut = normalizeRutKey(cand.issuer_rut)
    const folio = normalizeFolioKey(cand.folio)
    if (rut && folio) {
      candidateByIdentity.set(`${rut}:${folio}`, cand)
    }
  }

  const summaryByInvoiceId = new Map<string, InvoiceInboxSummary>()
  const summaryByIdentity = new Map<string, InvoiceInboxSummary | 'AMBIGUOUS'>()
  const invoiceDocTypes = new Set(['FA', 'FACTURA', 'INVOICE', '33', '34'])
  for (const sum of cxpSummaries) {
    summaryByInvoiceId.set(sum.id, sum)
    const rut = normalizeRutKey(sum.issuer_rut)
    const folio = normalizeFolioKey(sum.document_folio)
    const docType = String(sum.document_type ?? '')
      .trim()
      .toUpperCase()
    if (rut && folio && invoiceDocTypes.has(docType)) {
      const key = `${rut}:${folio}`
      summaryByIdentity.set(key, summaryByIdentity.has(key) ? 'AMBIGUOUS' : sum)
    }
  }

  const dueByCandidateId = new Map<string, CxpReceiptDueDateRow>()
  const dueByInvoiceId = new Map<string, CxpReceiptDueDateRow>()
  for (const d of cxpDueDates) {
    if (d.candidate_id) dueByCandidateId.set(d.candidate_id, d)
    if (d.invoice_id) dueByInvoiceId.set(d.invoice_id, d)
  }

  const purchaseOrdersById = new Map<string, PurchaseOrderPaymentTermsInput>()
  for (const po of params.purchaseOrders ?? []) {
    purchaseOrdersById.set(po.id, po)
  }

  const suppliersByRut = new Map<string, SupplierCreditTermsInput>()
  for (const sup of params.suppliers ?? []) {
    const rut = normalizeRutKey(sup.rut || sup.rut_normalized)
    if (!rut) continue
    const existing = suppliersByRut.get(rut)
    if (
      !existing ||
      ((existing.credit_days ?? 0) <= 0 && (sup.credit_days ?? 0) > 0)
    ) {
      suppliersByRut.set(rut, sup)
    }
  }

  const paymentSchedulesByBsaleId = new Map<number, PaymentScheduleInput[]>()
  const paymentSchedulesByInvoiceId = new Map<string, PaymentScheduleInput[]>()
  for (const sched of params.paymentSchedules ?? []) {
    if (sched.company_id !== CAYLO_COMPANY_ID) continue
    if (
      sched.bsale_document_id !== null &&
      sched.bsale_document_id !== undefined
    ) {
      const key = Number(sched.bsale_document_id)
      const list = paymentSchedulesByBsaleId.get(key) ?? []
      list.push(sched)
      paymentSchedulesByBsaleId.set(key, list)
    }
    if (sched.invoice_id) {
      const list = paymentSchedulesByInvoiceId.get(sched.invoice_id) ?? []
      list.push(sched)
      paymentSchedulesByInvoiceId.set(sched.invoice_id, list)
    }
  }

  const linkedAdjustmentsByTargetBsaleId = new Map<
    number,
    LinkedThirdPartyAdjustment[]
  >()
  for (const link of params.thirdPartyAdjustmentLinks ?? []) {
    if (
      link.company_id !== CAYLO_COMPANY_ID ||
      link.target_bsale_document_id === null ||
      link.target_bsale_document_id === undefined
    ) {
      continue
    }
    const isCrosschecked = link.evidence_status === 'CROSSCHECKED_EXCEL_BSALE'
    const isVerifiedTax = link.evidence_status === 'VERIFIED_TAX_REFERENCE'
    if (!isCrosschecked && !isVerifiedTax) {
      continue
    }
    const targetBsaleId = Number(link.target_bsale_document_id)
    const codeSii = String(link.adjustment_code_sii ?? '61').trim()
    const adjustmentAmountClp = Math.round(
      Number(link.adjustment_amount_clp ?? 0),
    )
    const allocationAmountClp =
      link.allocation_amount_clp !== null &&
      link.allocation_amount_clp !== undefined
        ? Math.round(Number(link.allocation_amount_clp))
        : null
    const effectiveAmountClp =
      allocationAmountClp !== null && allocationAmountClp > 0
        ? allocationAmountClp
        : adjustmentAmountClp

    const item: LinkedThirdPartyAdjustment = {
      id: link.id,
      adjustmentBsaleDocumentId:
        link.adjustment_bsale_document_id !== null
          ? Number(link.adjustment_bsale_document_id)
          : null,
      adjustmentCodeSii: codeSii,
      adjustmentTypeLabel:
        codeSii === '56' ? 'ND DTE 56' : 'NC DTE 61',
      adjustmentFolio: String(link.adjustment_folio ?? '').trim() || 'S/F',
      adjustmentEmissionDate: link.adjustment_emission_date ?? null,
      adjustmentAmountClp,
      adjustmentPdfUrl: link.adjustment_pdf_url ?? null,
      allocationAmountClp,
      effectiveAmountClp,
      evidenceStatus: link.evidence_status,
      evidenceLabel: isCrosschecked
        ? 'Cotejada Excel ↔ Bsale'
        : 'Referencia tributaria',
      isCrosscheckedExcelBsale: isCrosschecked,
      sourceRow: link.source_row ?? null,
      sourceObservation: link.source_observation ?? null,
    }

    const existing = linkedAdjustmentsByTargetBsaleId.get(targetBsaleId) ?? []
    existing.push(item)
    linkedAdjustmentsByTargetBsaleId.set(targetBsaleId, existing)
  }

  const financialByKey: Record<string, InvoiceFinancialStatusOverlay> = {}
  const dueDateBySource = {
    SAVED: 0,
    MANUAL: 0,
    PURCHASE_ORDER: 0,
    SUPPLIER: 0,
    UNRESOLVED: 0,
  }

  let totalEvaluatedInvoices = 0
  let accreditedBalanceInvoicesCount = 0
  let accreditedFullyPaidCount = 0
  let historicalExcelPaidCount = 0
  let historicalExcelInformedDateCount = 0
  let historicalExcelAssumedDateCount = 0
  let historicalExcelPendingCount = 0
  let historicalExcelPendingTotalClp = 0
  let accreditedPartialBalanceCount = 0
  let accreditedOpenBalanceCount = 0
  let unaccreditedHistoricalPaymentCount = 0
  let blockedByMonetaryOrDocumentaryDiscrepancyCount = 0
  let withEffectiveDueDateCount = 0

  for (const entry of report.entries) {
    const identityKey =
      entry.issuerRutNormalized && entry.documentFolio
        ? `${entry.issuerRutNormalized}:${entry.documentFolio}`
        : null

    const cxpCandidate =
      identityKey && entry.bodegaDocumentType !== 'GD'
        ? candidateByIdentity.get(identityKey)
        : undefined
    const identityLookup =
      !cxpCandidate &&
      identityKey &&
      entry.bsaleDocumentId !== null &&
      (entry.codeSii === '33' || entry.codeSii === '34') &&
      entry.bodegaDocumentType !== 'GD'
        ? summaryByIdentity.get(identityKey)
        : undefined
    const matchedSummaryByIdentity =
      identityLookup &&
      identityLookup !== 'AMBIGUOUS' &&
      (!['33', '34'].includes(
        String(identityLookup.document_type ?? '').trim(),
      ) ||
        String(identityLookup.document_type ?? '').trim() === entry.codeSii)
        ? identityLookup
        : undefined
    const cxpInvoiceId =
      cxpCandidate?.invoice_id ?? matchedSummaryByIdentity?.id ?? null
    const cxpSummary = cxpInvoiceId
      ? (summaryByInvoiceId.get(cxpInvoiceId) ?? matchedSummaryByIdentity)
      : undefined
    const cxpDueDateRow =
      (cxpInvoiceId ? dueByInvoiceId.get(cxpInvoiceId) : undefined) ??
      (cxpCandidate
        ? dueByCandidateId.get(cxpCandidate.candidate_id)
        : undefined)

    const dueDateInfo = resolveEntryDueDateInfo({
      entry,
      cxpCandidate,
      cxpSummary,
      cxpDueDateRow,
      purchaseOrdersById,
      suppliersByRut,
    })

    // Evaluar discrepancias documentales y monetarias
    const hasMonetaryDifference = entry.monetary.status === 'AMOUNT_DIFFERENCE'
    const isWithinToleranceValidated =
      cxpSummary?.validation_status === 'VALIDATED' &&
      cxpSummary?.discrepancy_status !== 'UNRESOLVED' &&
      entry.monetary.absDifferenceClp !== null &&
      entry.monetary.absDifferenceClp <= monetaryToleranceClp
    const isDiscrepancyResolvedInCxp =
      cxpSummary?.validation_status === 'VALIDATED' &&
      (cxpSummary?.discrepancy_status === 'RESOLVED' || isWithinToleranceValidated)

    const hasUnresolvedMonetaryDiscrepancy =
      hasMonetaryDifference && !isDiscrepancyResolvedInCxp

    const hasUnresolvedDateOrReceiptDiscrepancy =
      ((entry.dates.hasInconsistentReceiptDates ||
        entry.dates.hasDocumentDateMismatch) &&
        entry.receiptCount > 0 &&
        cxpSummary?.validation_status !== 'VALIDATED') ||
      cxpSummary?.discrepancy_status === 'UNRESOLVED'

    const hasNoWarehouseReceipt = entry.receptionStatus === 'NO_RECEIPT'
    const hasPendingDocumentaryLink =
      entry.receptionStatus === 'PENDING_DOCUMENT_LINK' ||
      entry.category === 'RECEIPT_WITHOUT_BSALE_INVOICE' ||
      entry.category === 'GD_RECEIPT_WITHOUT_LINKED_INVOICE' ||
      entry.category === 'AMBIGUOUS_DOCUMENT_IDENTITY'

    // Verificar si la factura tiene su saldo acreditado de manera inequívoca en Cuentas por Pagar
    // Durante marcha blanca (CxP-10.3), las discrepancias monetarias o de recepción se muestran
    // como advertencias pero no desactivan una obligación ya validada/reconocida.
    const isValidatedInCxp =
      cxpSummary?.validation_status === 'VALIDATED' &&
      cxpSummary.prior_payment_status !== 'UNREVIEWED' &&
      cxpSummary.total_amount !== null &&
      Number(cxpSummary.total_amount) > 0

    const paymentsHistoryRecord =
      cxpInvoiceId && cxpPaymentsByInvoiceId[cxpInvoiceId]
        ? cxpPaymentsByInvoiceId[cxpInvoiceId]
        : null

    let financialBalance: ResolvedInvoiceFinancialBalance

    if (isValidatedInCxp && cxpSummary) {
      const accreditedTotal = Math.round(Number(cxpSummary.total_amount))
      const creditNoteClp = Math.max(
        0,
        Math.round(Number(cxpSummary.credit_note_amount_clp ?? 0)),
      )
      const debitNoteClp = Math.max(
        0,
        Math.round(Number(cxpSummary.debit_note_amount_clp ?? 0)),
      )
      const netPayableAfterNc = Math.max(
        0,
        accreditedTotal - creditNoteClp + debitNoteClp,
      )
      let initialBalance = netPayableAfterNc
      if (cxpSummary.prior_payment_status === 'PARTIAL_PRIOR_PAYMENTS') {
        initialBalance = Math.min(
          netPayableAfterNc,
          Math.round(
            Number(cxpSummary.historical_initial_balance ?? netPayableAfterNc),
          ),
        )
      } else if (cxpSummary.prior_payment_status === 'FULLY_PAID_PRIOR') {
        initialBalance = 0
      }

      const fallbackPriorPaid = Math.max(0, netPayableAfterNc - initialBalance)
      const resolvedInitialBalance =
        paymentsHistoryRecord?.initial_balance !== null &&
        paymentsHistoryRecord?.initial_balance !== undefined
          ? Math.round(Number(paymentsHistoryRecord.initial_balance))
          : initialBalance
      const priorPaid =
        paymentsHistoryRecord?.prior_paid_amount !== null &&
        paymentsHistoryRecord?.prior_paid_amount !== undefined
          ? Math.round(Number(paymentsHistoryRecord.prior_paid_amount))
          : fallbackPriorPaid
      const modulePaid = paymentsHistoryRecord
        ? Math.round(Number(paymentsHistoryRecord.module_paid_amount))
        : 0
      const totalPaid = paymentsHistoryRecord
        ? Math.round(
            Number(
              paymentsHistoryRecord.total_paid_amount ??
                priorPaid + modulePaid,
            ),
          )
        : priorPaid
      const currentBalance = paymentsHistoryRecord
        ? Math.round(
            Number(
              paymentsHistoryRecord.current_balance ??
                Math.max(0, resolvedInitialBalance - modulePaid),
            ),
          )
        : Math.max(0, resolvedInitialBalance - modulePaid)
      const isFullyPaid = currentBalance === 0
      const reversedCount = paymentsHistoryRecord?.reversed_payment_count ?? 0

      let accreditationStatus: FinancialAccreditationStatus =
        'ACCREDITED_OPEN_BALANCE'
      let accreditationLabel = 'Saldo acreditado'
      let accreditationDetail =
        reversedCount > 0 && totalPaid === 0
          ? `${reversedCount} pago(s) anulado(s) · Saldo disponible`
          : (creditNoteClp > 0 || debitNoteClp > 0) && totalPaid === 0
            ? `Validada · NC $${creditNoteClp.toLocaleString('es-CL')} · ND $${debitNoteClp.toLocaleString('es-CL')}`
            : `Validada · Pagado $${totalPaid.toLocaleString('es-CL')}`

      if (isFullyPaid) {
        accreditationStatus = 'ACCREDITED_PAID'
        accreditationLabel = 'Pagada · Saldo $0'
        accreditationDetail =
          paymentsHistoryRecord && paymentsHistoryRecord.payment_count > 0
            ? `${paymentsHistoryRecord.payment_count} pago(s) registrado(s)`
            : 'Pagada con anterioridad'
      } else if (totalPaid > 0) {
        accreditationStatus = 'ACCREDITED_PARTIAL_BALANCE'
        accreditationLabel = 'Saldo con abonos'
        accreditationDetail = `Abonado $${totalPaid.toLocaleString('es-CL')}`
      }

      financialBalance = {
        accreditationStatus,
        accreditationLabel,
        accreditationDetail,
        isBalanceAccredited: true,
        siiTotalAmountClp: entry.monetary.siiTotalAmountClp,
          accreditedTotalAmountClp: accreditedTotal,
          creditNoteAmountClp: creditNoteClp,
          debitNoteAmountClp: debitNoteClp,
        initialBalanceClp: resolvedInitialBalance,
        priorPaidAmountClp: priorPaid,
        modulePaidAmountClp: modulePaid,
        totalPaidAmountClp: totalPaid,
        currentBalanceClp: currentBalance,
        isFullyPaid,
        activePaymentsCount: paymentsHistoryRecord?.payment_count ?? 0,
        reversedPaymentsCount:
          paymentsHistoryRecord?.reversed_payment_count ?? 0,
        reversedAmountClp: Math.round(
          Number(paymentsHistoryRecord?.reversed_amount ?? 0),
        ),
        paymentsHistory: paymentsHistoryRecord?.payments ?? [],
        historicalExcelEvidence: null,
        historicalPendingExcelEvidence: null,
      }
    } else {
      const candidateExcel =
        entry.bsaleDocumentId !== null &&
        (entry.codeSii === '33' || entry.codeSii === '34')
          ? historicalExcelByBsaleId.get(entry.bsaleDocumentId)
          : undefined

      const isExactHistoricalExcelMatch = Boolean(
        candidateExcel &&
          entry.issuerRutNormalized &&
          entry.documentFolio &&
          candidateExcel.issuer_rut_normalized === entry.issuerRutNormalized &&
          candidateExcel.document_folio === entry.documentFolio,
      )

      const candidatePendingExcel =
        !isExactHistoricalExcelMatch &&
        entry.bsaleDocumentId !== null &&
        (entry.codeSii === '33' || entry.codeSii === '34')
          ? historicalPendingExcelByBsaleId.get(entry.bsaleDocumentId)
          : undefined

      const isExactHistoricalPendingExcelMatch = Boolean(
        candidatePendingExcel &&
          entry.issuerRutNormalized &&
          entry.documentFolio &&
          candidatePendingExcel.issuer_rut_normalized ===
            entry.issuerRutNormalized &&
          candidatePendingExcel.document_folio === entry.documentFolio,
      )

      if (isExactHistoricalExcelMatch && candidateExcel) {
        const basisLabel =
          candidateExcel.payment_date_basis === 'EXCEL_COLUMN_H'
            ? 'Fecha informada en Excel'
            : 'Fecha asumida (emisión doc.)'
        const siiTotal =
          entry.monetary.siiTotalAmountClp ??
          Math.round(Number(candidateExcel.document_total_clp))

        financialBalance = {
          accreditationStatus: 'HISTORICAL_EXCEL_PAID',
          accreditationLabel: 'Pagada',
          accreditationDetail: `Saldo $0 · ${basisLabel}: ${candidateExcel.reference_payment_date}`,
          isBalanceAccredited: true,
          siiTotalAmountClp: entry.monetary.siiTotalAmountClp,
          accreditedTotalAmountClp: null,
          creditNoteAmountClp:
            candidateExcel.credit_note_amount_clp !== null
              ? Math.round(Number(candidateExcel.credit_note_amount_clp))
              : null,
          initialBalanceClp: null,
          priorPaidAmountClp: siiTotal,
          modulePaidAmountClp: 0,
          totalPaidAmountClp: siiTotal,
          currentBalanceClp: 0,
          isFullyPaid: true,
          activePaymentsCount: paymentsHistoryRecord?.payment_count ?? 0,
          reversedPaymentsCount:
            paymentsHistoryRecord?.reversed_payment_count ?? 0,
          reversedAmountClp: Math.round(
            Number(paymentsHistoryRecord?.reversed_amount ?? 0),
          ),
          paymentsHistory: paymentsHistoryRecord?.payments ?? [],
          historicalExcelEvidence: {
            batchId: candidateExcel.batch_id,
            sourceRow: candidateExcel.source_row,
            referencePaymentDate: candidateExcel.reference_payment_date,
            paymentDateBasis: candidateExcel.payment_date_basis,
            paymentDateBasisLabel: basisLabel,
            documentTotalClp: Math.round(
              Number(candidateExcel.document_total_clp),
            ),
            creditNoteAmountClp:
              candidateExcel.credit_note_amount_clp !== null
                ? Math.round(Number(candidateExcel.credit_note_amount_clp))
                : null,
            hasExcelObservation: candidateExcel.has_excel_observation,
            declaredPaymentStatus: 'FULLY_PAID_PRIOR',
            declaredPendingBalanceClp: 0,
          },
          historicalPendingExcelEvidence: null,
        }
      } else if (isExactHistoricalPendingExcelMatch && candidatePendingExcel) {
        const originalClp = Math.round(
          Number(candidatePendingExcel.original_amount_clp),
        )
        const ncClp = Math.round(
          Number(candidatePendingExcel.credit_note_amount_clp ?? 0),
        )
        const pendingClp = Math.round(
          Number(candidatePendingExcel.pending_balance_clp),
        )

        financialBalance = {
          accreditationStatus: 'HISTORICAL_EXCEL_PENDING',
          accreditationLabel: 'Pendiente de pago',
          accreditationDetail:
            ncClp > 0
              ? `Orig. $${originalClp.toLocaleString('es-CL')} − NC $${ncClp.toLocaleString('es-CL')}`
              : 'Pendiente según Excel · Disponible para pago',
          isBalanceAccredited: false,
          siiTotalAmountClp: entry.monetary.siiTotalAmountClp,
          accreditedTotalAmountClp: originalClp,
          creditNoteAmountClp: ncClp,
          initialBalanceClp: pendingClp,
          priorPaidAmountClp: 0,
          modulePaidAmountClp: 0,
          totalPaidAmountClp: 0,
          currentBalanceClp: pendingClp,
          isFullyPaid: false,
          activePaymentsCount: paymentsHistoryRecord?.payment_count ?? 0,
          reversedPaymentsCount:
            paymentsHistoryRecord?.reversed_payment_count ?? 0,
          reversedAmountClp: Math.round(
            Number(paymentsHistoryRecord?.reversed_amount ?? 0),
          ),
          paymentsHistory: paymentsHistoryRecord?.payments ?? [],
          historicalExcelEvidence: null,
          historicalPendingExcelEvidence: {
            batchId: candidatePendingExcel.batch_id,
            sourceRow: candidatePendingExcel.source_row,
            originalAmountClp: originalClp,
            creditNoteAmountClp: ncClp,
            pendingBalanceClp: pendingClp,
            excelObservation: candidatePendingExcel.excel_observation,
            declaredPaymentStatus: 'HISTORICAL_PENDING_EXCEL',
          },
        }
      } else {
        const isBlockedByDiscrepancy = hasPendingDocumentaryLink
        const preservedReversedCount =
          paymentsHistoryRecord?.reversed_payment_count ?? 0
        const preservedReversedAmount = Math.round(
          Number(paymentsHistoryRecord?.reversed_amount ?? 0),
        )
        financialBalance = {
          accreditationStatus: isBlockedByDiscrepancy
            ? 'BLOCKED_BY_DISCREPANCY'
            : 'UNACCREDITED_HISTORICAL_PAYMENT',
          accreditationLabel: isBlockedByDiscrepancy
            ? 'Bloqueada por discrepancia'
            : 'Saldo por acreditar',
          accreditationDetail: isBlockedByDiscrepancy
            ? hasUnresolvedMonetaryDiscrepancy
              ? 'Diferencia SII vs. Bodega sin resolver'
              : 'Vínculo documental pendiente'
            : preservedReversedCount > 0
              ? `Validación reabierta · ${preservedReversedCount} pago(s) anulado(s)`
              : 'Sin clasificación en Excel',
          isBalanceAccredited: false,
          siiTotalAmountClp: entry.monetary.siiTotalAmountClp,
          accreditedTotalAmountClp: null,
          creditNoteAmountClp: null,
          initialBalanceClp: null,
          priorPaidAmountClp: null,
          modulePaidAmountClp: null,
          totalPaidAmountClp: null,
          currentBalanceClp: null,
          isFullyPaid: false,
          activePaymentsCount: paymentsHistoryRecord?.payment_count ?? 0,
          reversedPaymentsCount: preservedReversedCount,
          reversedAmountClp: preservedReversedAmount,
          paymentsHistory: paymentsHistoryRecord?.payments ?? [],
          historicalExcelEvidence: null,
          historicalPendingExcelEvidence: null,
        }
      }
    }

    // Construir bloqueos reales de pago en orden de prioridad.
    // CxP-10.3 (marcha blanca): las obligaciones reconocidas (VALIDADAS en CxP) y las históricas
    // pendientes acreditadas en Excel mantienen visibles sus advertencias de discrepancia/recepción,
    // pero dichas discrepancias no bloquean pagos individuales, agrupados ni abonos.
    const reasons: string[] = []
    let primaryReasonCode: PaymentBlockReasonCode = 'NONE'
    const isDirectPayableHistoricalPending =
      financialBalance.accreditationStatus === 'HISTORICAL_EXCEL_PENDING' &&
      (financialBalance.currentBalanceClp ?? 0) > 0
    const isRecognizedOrHistoricalPayable =
      isValidatedInCxp || isDirectPayableHistoricalPending
    const isServiceExpense = cxpCandidate?.purchase_type === 'SERVICES'
    const isHistoricalUnreconciledDoc = Boolean(
      entry.dates.siiEmissionDate && entry.dates.siiEmissionDate <= '2026-11-20',
    )
    const hasBlockingSiiToken = (entry.siiStatus ?? []).some(tok =>
      ['RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO'].includes(
        tok.trim().toUpperCase(),
      ),
    )
    const linkedAdjustments =
      entry.bsaleDocumentId !== null
        ? (linkedAdjustmentsByTargetBsaleId.get(entry.bsaleDocumentId) ?? [])
        : []
    const historicalCreditSource =
      entry.bsaleDocumentId !== null && (entry.codeSii === '33' || entry.codeSii === '34')
        ? historicalExcelByBsaleId.get(entry.bsaleDocumentId) ??
          historicalPendingExcelByBsaleId.get(entry.bsaleDocumentId)
        : undefined
    const historicalExcelCreditNoteAmountClp =
      historicalCreditSource && entry.issuerRutNormalized && entry.documentFolio &&
      historicalCreditSource.issuer_rut_normalized === entry.issuerRutNormalized &&
      historicalCreditSource.document_folio === entry.documentFolio
        ? Math.max(0, Math.round(Number(historicalCreditSource.credit_note_amount_clp ?? 0)))
        : null
    const linkedNcClp = linkedAdjustments
      .filter(a => a.adjustmentCodeSii === '61')
      .reduce((acc, a) => acc + a.effectiveAmountClp, 0)
    const linkedNdClp = linkedAdjustments
      .filter(a => a.adjustmentCodeSii === '56')
      .reduce((acc, a) => acc + a.effectiveAmountClp, 0)
    const effectiveDirectSiiBalanceClp =
      entry.monetary.siiTotalAmountClp !== null
        ? Math.max(
            0,
            Math.round(entry.monetary.siiTotalAmountClp) -
              linkedNcClp +
              linkedNdClp,
          )
        : null
    const isDirectPayableSiiDocument =
      !isRecognizedOrHistoricalPayable &&
      (!cxpInvoiceId || (paymentsHistoryRecord !== null && paymentsHistoryRecord.payment_count === 0)) &&
      !financialBalance.isFullyPaid &&
      entry.bsaleDocumentId !== null &&
      (entry.codeSii === '33' || entry.codeSii === '34') &&
      !hasPendingDocumentaryLink &&
      !hasBlockingSiiToken &&
      !isHistoricalUnreconciledDoc &&
      (effectiveDirectSiiBalanceClp ?? 0) > 0 &&
      cxpSummary?.validation_status !== 'REJECTED'

    if (hasPendingDocumentaryLink) {
      primaryReasonCode = 'PENDING_DOCUMENTARY_LINK'
      reasons.push(
        entry.category === 'GD_RECEIPT_WITHOUT_LINKED_INVOICE'
          ? 'Recepción con Guía de Despacho (GD) sin factura SII vinculada.'
          : entry.category === 'RECEIPT_WITHOUT_BSALE_INVOICE'
            ? 'Recepción de Bodega sin documento tributario en el espejo Bsale.'
            : 'Identidad documental ambigua o incompleta.',
      )
    }

    if (hasUnresolvedMonetaryDiscrepancy) {
      reasons.push(
        `Diferencia monetaria entre SII y Bodega (${
          (entry.monetary.differenceClp ?? 0) > 0 ? '+' : ''
        }${(entry.monetary.differenceClp ?? 0).toLocaleString('es-CL')} CLP).`,
      )
    }

    if (hasNoWarehouseReceipt) {
      if (isServiceExpense) {
        reasons.push('Servicio u otro gasto sin recepción física: No aplica.')
      } else if (entry.isHistoricalPreErpReceipts || isDirectPayableHistoricalPending) {
        reasons.push(
          'Factura histórica autorizada sin recepción previa en Bodega.',
        )
      } else {
        reasons.push(
          'Factura SII sin recepción vinculada en Bodega (control informativo).',
        )
      }
    }

    if (hasUnresolvedDateOrReceiptDiscrepancy && !hasNoWarehouseReceipt) {
      if (entry.dates.hasInconsistentReceiptDates) {
        reasons.push(
          'Las recepciones consolidadas registran múltiples fechas de documento distintas.',
        )
      } else if (entry.dates.hasDocumentDateMismatch) {
        reasons.push(
          'La fecha de documento digitada en Bodega difiere de la fecha de emisión SII.',
        )
      }
    }

    if (
      !financialBalance.isBalanceAccredited &&
      !isDirectPayableHistoricalPending
    ) {
      if (isDirectPayableSiiDocument) {
        reasons.push(
          'Sin clasificación financiera previa: al programar o pagar se reconocerá la obligación por el total SII.',
        )
      } else {
        if (primaryReasonCode === 'NONE') {
          primaryReasonCode = 'UNACCREDITED_PRIOR_PAYMENTS'
        }
        reasons.push(
          'Sin clasificación financiera acreditada (no se asume impaga ni se habilita para pago).',
        )
      }
    }

    if (
      financialBalance.isBalanceAccredited &&
      financialBalance.isFullyPaid &&
      primaryReasonCode === 'NONE'
    ) {
      primaryReasonCode = 'ALREADY_FULLY_PAID'
      reasons.push('La factura ya se encuentra íntegramente pagada (Saldo $0).')
    }

    const operableAmountClp =
      financialBalance.currentBalanceClp ??
      (isDirectPayableSiiDocument ? effectiveDirectSiiBalanceClp : null) ??
      0

    const canRegisterPayment =
      (financialBalance.isBalanceAccredited ||
        isDirectPayableHistoricalPending ||
        isDirectPayableSiiDocument) &&
      !financialBalance.isFullyPaid &&
      primaryReasonCode === 'NONE' &&
      operableAmountClp > 0

    const isBlocked = !canRegisterPayment && !financialBalance.isFullyPaid

    const primaryReasonLabel =
      primaryReasonCode === 'ALREADY_FULLY_PAID'
        ? 'Factura pagada (Saldo $0)'
        : primaryReasonCode === 'PENDING_DOCUMENTARY_LINK'
          ? 'Pago bloqueado · Sin vínculo documental SII'
          : primaryReasonCode === 'UNACCREDITED_PRIOR_PAYMENTS'
            ? 'Sin clasificar · Excluida de pago'
            : 'Habilitada para registro de pagos'

    const matchedSchedules: PaymentScheduleInput[] = [
      ...(cxpInvoiceId ? (paymentSchedulesByInvoiceId.get(cxpInvoiceId) ?? []) : []),
      ...(entry.bsaleDocumentId !== null
        ? (paymentSchedulesByBsaleId.get(entry.bsaleDocumentId) ?? [])
        : []),
    ]
    const pendingForScheduleClp =
      financialBalance.currentBalanceClp ??
      financialBalance.historicalPendingExcelEvidence?.pendingBalanceClp ??
      (isDirectPayableSiiDocument ? effectiveDirectSiiBalanceClp : null) ??
      0
    const paymentSchedule = resolvePaymentScheduleInfo({
      schedules: matchedSchedules,
      pendingBalanceClp: pendingForScheduleClp,
      isFullyPaid: financialBalance.isFullyPaid,
    })

    let effectivePaymentDate: string | null = null
    if (
      financialBalance.accreditationStatus === 'HISTORICAL_EXCEL_PAID' &&
      financialBalance.historicalExcelEvidence?.referencePaymentDate
    ) {
      effectivePaymentDate =
        financialBalance.historicalExcelEvidence.referencePaymentDate
    } else if (financialBalance.isFullyPaid) {
      const activePaymentDates = financialBalance.paymentsHistory
        .filter(p => !p.is_reversed && Boolean(p.payment_date))
        .map(p => p.payment_date)
        .sort()
      effectivePaymentDate =
        activePaymentDates.length > 0
          ? activePaymentDates[activePaymentDates.length - 1]
          : null
    }

    const overlay: InvoiceFinancialStatusOverlay = {
      reconciliationKey: entry.reconciliationKey,
      cxpCandidateId: cxpCandidate?.candidate_id ?? null,
      cxpInvoiceId,
      cxpValidationStatus: cxpSummary?.validation_status ?? null,
      cxpDiscrepancyStatus: cxpSummary?.discrepancy_status ?? null,
      cxpDiscrepancyResolutionNote: null,
      cxpPriorPaymentStatus: cxpSummary?.prior_payment_status ?? null,
      cxpHistoricalInitialBalance:
        cxpSummary?.historical_initial_balance !== null &&
        cxpSummary?.historical_initial_balance !== undefined
          ? Number(cxpSummary.historical_initial_balance)
          : null,
      cxpHistoricalBalanceCutoffDate:
        cxpSummary?.historical_balance_cutoff_date ?? null,
      cxpValidatedAt: cxpSummary?.validated_at ?? null,
      dueDateInfo,
      financialBalance,
      paymentBlock: {
        isBlocked,
        canRegisterPayment,
        operableBalanceClp: canRegisterPayment ? operableAmountClp : 0,
        primaryReasonCode,
        primaryReasonLabel,
        reasons,
      },
      linkedAdjustments,
      historicalExcelCreditNoteAmountClp,
      paymentSchedule,
      effectivePaymentDate,
      supplierBusinessName:
        (entry.issuerRutNormalized
          ? suppliersByRut.get(entry.issuerRutNormalized)?.business_name
          : null) ?? null,
      supplierFantasyName:
        (entry.issuerRutNormalized
          ? suppliersByRut.get(entry.issuerRutNormalized)?.fantasy_name
          : null) ?? null,
    }

    financialByKey[entry.reconciliationKey] = overlay

    // Contabilizar métricas sobre las 777 facturas SII (33 y 34)
    if (
      entry.bsaleDocumentId !== null &&
      (entry.codeSii === '33' || entry.codeSii === '34')
    ) {
      totalEvaluatedInvoices++
      if (dueDateInfo.dueDate && dueDateInfo.source) {
        withEffectiveDueDateCount++
        dueDateBySource[dueDateInfo.source]++
      } else {
        dueDateBySource.UNRESOLVED++
      }

      if (financialBalance.isBalanceAccredited) {
        accreditedBalanceInvoicesCount++
        if (
          financialBalance.accreditationStatus === 'HISTORICAL_EXCEL_PAID' &&
          financialBalance.historicalExcelEvidence
        ) {
          historicalExcelPaidCount++
          if (
            financialBalance.historicalExcelEvidence.paymentDateBasis ===
            'EXCEL_COLUMN_H'
          ) {
            historicalExcelInformedDateCount++
          } else {
            historicalExcelAssumedDateCount++
          }
        } else if (
          financialBalance.accreditationStatus === 'ACCREDITED_PAID'
        ) {
          accreditedFullyPaidCount++
        } else if (
          financialBalance.accreditationStatus === 'ACCREDITED_PARTIAL_BALANCE'
        ) {
          accreditedPartialBalanceCount++
        } else {
          accreditedOpenBalanceCount++
        }
      } else {
        unaccreditedHistoricalPaymentCount++
        if (
          financialBalance.accreditationStatus === 'HISTORICAL_EXCEL_PENDING' &&
          financialBalance.historicalPendingExcelEvidence
        ) {
          historicalExcelPendingCount++
          historicalExcelPendingTotalClp +=
            financialBalance.historicalPendingExcelEvidence.pendingBalanceClp
        }
        if (
          financialBalance.accreditationStatus === 'BLOCKED_BY_DISCREPANCY'
        ) {
          blockedByMonetaryOrDocumentaryDiscrepancyCount++
        }
      }
    }
  }

  return {
    report,
    financialByKey,
    financialCounts: {
      totalEvaluatedInvoices,
      accreditedBalanceInvoicesCount,
      accreditedFullyPaidCount,
      historicalExcelPaidCount,
      historicalExcelInformedDateCount,
      historicalExcelAssumedDateCount,
      historicalExcelPendingCount,
      historicalExcelPendingTotalClp,
      accreditedPartialBalanceCount,
      accreditedOpenBalanceCount,
      unaccreditedHistoricalPaymentCount,
      blockedByMonetaryOrDocumentaryDiscrepancyCount,
      withEffectiveDueDateCount,
      dueDateBySource,
    },
  }
}
