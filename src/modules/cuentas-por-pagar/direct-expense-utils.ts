import type { ReconciledInvoiceEntry } from './bsale-bodega-reconciliation'
import {
  resolvePaymentScheduleInfo,
  type BsaleFinancialSummaryCounts,
  type InvoiceFinancialStatusOverlay,
  type PaymentScheduleInput,
} from './bsale-financial-balance-resolver'
import type { InvoicePaymentsHistory } from './types'

export type DirectExpenseCategory =
  | 'ARRIENDO'
  | 'SERVICIOS_BASICOS'
  | 'TRANSPORTE_FLETE'
  | 'MANTENCION'
  | 'HONORARIOS'
  | 'INSUMOS_OFICINA'
  | 'IMPUESTOS_TASAS'
  | 'OTROS'
  | 'REMUNERACIONES'
  | 'IMPOSICIONES'
  | 'F29_IMPUESTOS'
  | 'COMISIONES_BANCARIAS'
  | 'INTERESES_FINANCIEROS'
  | 'RETIROS_SOCIOS'
  | 'CAJA_CHICA'
  | 'DEVOLUCIONES'

export type DirectExpenseDocumentType =
  | 'SIN_DOCUMENTO'
  | '33'
  | '34'
  | 'BOLETA'
  | 'BOLETA_HONORARIOS'
  | 'COMPROBANTE'

export const DIRECT_EXPENSE_CATEGORY_OPTIONS: Array<{
  value: DirectExpenseCategory
  label: string
}> = [
  { value: 'ARRIENDO', label: 'Arriendo e inmuebles' },
  { value: 'SERVICIOS_BASICOS', label: 'Servicios básicos' },
  { value: 'TRANSPORTE_FLETE', label: 'Transporte y fletes' },
  { value: 'MANTENCION', label: 'Mantención y reparaciones' },
  { value: 'HONORARIOS', label: 'Honorarios y asesorías' },
  { value: 'INSUMOS_OFICINA', label: 'Insumos y gastos generales' },
  { value: 'IMPUESTOS_TASAS', label: 'Impuestos, patentes y tasas' },
  { value: 'OTROS', label: 'Otros gastos' },
  { value: 'REMUNERACIONES', label: 'Remuneraciones' },
  { value: 'IMPOSICIONES', label: 'Imposiciones' },
  { value: 'F29_IMPUESTOS', label: 'F29 e impuestos' },
  { value: 'COMISIONES_BANCARIAS', label: 'Comisiones bancarias' },
  { value: 'INTERESES_FINANCIEROS', label: 'Intereses financieros' },
  { value: 'RETIROS_SOCIOS', label: 'Retiros de socios' },
  { value: 'CAJA_CHICA', label: 'Caja chica' },
  { value: 'DEVOLUCIONES', label: 'Devoluciones' },
]

export const DIRECT_EXPENSE_CATEGORY_LABELS: Record<string, string> =
  Object.fromEntries(
    DIRECT_EXPENSE_CATEGORY_OPTIONS.map(opt => [opt.value, opt.label]),
  )

export const DIRECT_EXPENSE_DOCUMENT_TYPE_OPTIONS: Array<{
  value: DirectExpenseDocumentType
  label: string
  requiresFolio: boolean
}> = [
  {
    value: 'SIN_DOCUMENTO',
    label: 'Sin documento tributario',
    requiresFolio: false,
  },
  {
    value: '33',
    label: 'Factura Electrónica (DTE 33)',
    requiresFolio: true,
  },
  {
    value: '34',
    label: 'Factura Exenta (DTE 34)',
    requiresFolio: true,
  },
  {
    value: 'BOLETA',
    label: 'Boleta de Ventas / Servicios',
    requiresFolio: true,
  },
  {
    value: 'BOLETA_HONORARIOS',
    label: 'Boleta de Honorarios',
    requiresFolio: true,
  },
  {
    value: 'COMPROBANTE',
    label: 'Comprobante / Recibo interno',
    requiresFolio: true,
  },
]

export const DIRECT_EXPENSE_DOCUMENT_TYPE_LABELS: Record<string, string> =
  Object.fromEntries(
    DIRECT_EXPENSE_DOCUMENT_TYPE_OPTIONS.map(opt => [opt.value, opt.label]),
  )

export interface DirectExpenseInvoiceDetailContract {
  invoice: {
    id: string
    company_id: string
    supplier_id?: string | null
    issuer_rut?: string | null
    beneficiary_name?: string | null
    document_type: string
    document_folio?: string | null
    issue_date: string
    due_date?: string | null
    total_amount?: number | string | null
    validation_status: string
    service_description?: string | null
    expense_category?: string | null
    expense_notes?: string | null
    is_direct_expense?: boolean | null
    validated_at?: string | null
  }
  supplier?: {
    business_name?: string | null
    fantasy_name?: string | null
  } | null
  documents?: Array<{
    id?: string | null
    has_file?: boolean | null
  }>
}

export interface DirectExpenseInvoiceRow {
  id: string
  company_id: string
  supplier_id: string | null
  issuer_rut: string | null
  beneficiary_name?: string | null
  document_type: string
  document_folio: string | null
  issue_date: string
  due_date: string | null
  total_amount: number | string
  validation_status: string
  service_description: string | null
  expense_category: string | null
  expense_notes: string | null
  attachment_storage_path: string | null
  validated_at: string | null
}

export function buildDirectExpenseRowFromInvoiceDetail(
  detail: DirectExpenseInvoiceDetailContract,
): { row: DirectExpenseInvoiceRow; supplierName: string | null } | null {
  const inv = detail?.invoice
  if (!inv || inv.is_direct_expense !== true) return null
  const hasAttachment = (detail.documents ?? []).some(
    doc => doc.id === inv.id && doc.has_file === true,
  )
  const supplierName = inv.supplier_id
    ? detail.supplier?.business_name?.trim() ||
      detail.supplier?.fantasy_name?.trim() ||
      null
    : null
  return {
    row: {
      id: inv.id,
      company_id: inv.company_id,
      supplier_id: inv.supplier_id ?? null,
      issuer_rut: inv.issuer_rut ?? null,
      beneficiary_name: inv.beneficiary_name ?? null,
      document_type: inv.document_type,
      document_folio: inv.document_folio ?? null,
      issue_date: inv.issue_date,
      due_date: inv.due_date ?? null,
      total_amount: inv.total_amount ?? 0,
      validation_status: inv.validation_status,
      service_description: inv.service_description ?? null,
      expense_category: inv.expense_category ?? null,
      expense_notes: inv.expense_notes ?? null,
      attachment_storage_path: hasAttachment ? 'direct-expense-attachment' : null,
      validated_at: inv.validated_at ?? null,
    },
    supplierName,
  }
}

export function buildDirectExpenseReconciliationItem(params: {
  row: DirectExpenseInvoiceRow
  supplierName: string | null
  paymentsHistory?: InvoicePaymentsHistory
  paymentSchedules?: PaymentScheduleInput[]
}): {
  entry: ReconciledInvoiceEntry
  overlay: InvoiceFinancialStatusOverlay
} {
  const { row, supplierName, paymentsHistory } = params
  const displayBeneficiary =
    supplierName?.trim() ||
    row.beneficiary_name?.trim() ||
    'Gasto directo'
  const reconciliationKey = `DIRECT_EXPENSE:${row.id}`
  const totalClp = Math.round(Number(row.total_amount ?? 0))
  const historyRecords = paymentsHistory?.payments ?? []
  const activePayments = historyRecords.filter(p => !p.is_reversed)
  const reversedPayments = historyRecords.filter(p => p.is_reversed)
  const modulePaidClp = Math.round(
    paymentsHistory?.module_paid_amount ??
      activePayments.reduce((acc, p) => acc + Number(p.amount ?? 0), 0),
  )
  const reversedAmountClp = Math.round(
    reversedPayments.reduce((acc, p) => acc + Number(p.amount ?? 0), 0),
  )
  const currentBalanceClp = Math.max(totalClp - modulePaidClp, 0)
  const isFullyPaid = totalClp > 0 && currentBalanceClp === 0
  const category = row.expense_category ?? 'OTROS'
  const categoryLabel = DIRECT_EXPENSE_CATEGORY_LABELS[category] ?? category
  const latestActivePaymentDate =
    activePayments
      .map(p => p.payment_date)
      .filter((d): d is string => Boolean(d))
      .sort()
      .at(-1) ?? null

  const entry: ReconciledInvoiceEntry = {
    reconciliationKey,
    category: 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL',
    companyId: row.company_id,
    issuerRutNormalized: row.issuer_rut ?? null,
    supplierId: row.supplier_id ?? null,
    bsaleSupplierName: displayBeneficiary,
    bodegaSupplierName: displayBeneficiary,
    codeSii:
      row.document_type === '33' || row.document_type === '34'
        ? row.document_type
        : null,
    bodegaDocumentType: row.document_type,
    documentFolio: row.document_folio ?? null,
    bsaleDocumentId: null,
    siiStatus: null,
    hasBsalePdf: false,
    hasBsaleXml: false,
    hasBodegaAttachment: Boolean(row.attachment_storage_path),
    monetary: {
      status: 'UNCOMPARABLE',
      siiExemptAmount: null,
      siiNetAmount: null,
      siiTaxAmount: null,
      siiSpecificTaxAmount: null,
      siiTotalAmountClp: totalClp,
      receivedNetAmountExact: null,
      receivedTaxAmountExact: null,
      receivedGrossAmountExact: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      absDifferenceClp: null,
      differenceExact: null,
      hasSubPesoRoundingOnly: false,
    },
    receptionStatus: 'NO_RECEIPT',
    dates: {
      siiEmissionDate: row.issue_date,
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
      maxReceptionLagDays: null,
      receivedAfterSiiEmission: false,
    },
    isHistoricalPreErpReceipts: false,
    hasCrossSupplierFolioCollision: false,
    collidingSupplierRuts: [],
    ambiguityReason: null,
    receiptCount: 0,
    purchaseOrderCount: 0,
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    purchaseOrderReceiptStatuses: [],
    receipts: [],
    directExpense: {
      invoiceId: row.id,
      category,
      categoryLabel,
      concept: row.service_description ?? 'Gasto directo',
      beneficiaryName: row.beneficiary_name ?? null,
      documentType: row.document_type,
      notes: row.expense_notes ?? null,
      hasAttachment: Boolean(row.attachment_storage_path),
    },
  }

  const accreditationStatus = isFullyPaid
    ? 'ACCREDITED_PAID'
    : modulePaidClp > 0
      ? 'ACCREDITED_PARTIAL_BALANCE'
      : 'ACCREDITED_OPEN_BALANCE'

  const overlay: InvoiceFinancialStatusOverlay = {
    reconciliationKey,
    cxpCandidateId: null,
    cxpInvoiceId: row.id,
    cxpValidationStatus:
      row.validation_status === 'VALIDATED' ? 'VALIDATED' : 'PENDING',
    cxpDiscrepancyStatus: 'NONE',
    cxpDiscrepancyResolutionNote: null,
    cxpPriorPaymentStatus: 'NO_PRIOR_PAYMENTS',
    cxpHistoricalInitialBalance: null,
    cxpHistoricalBalanceCutoffDate: null,
    cxpValidatedAt: row.validated_at,
    dueDateInfo: {
      dueDate: row.due_date,
      source: row.due_date ? 'SAVED' : null,
      sourceLabel: row.due_date ? 'Gasto directo' : 'Sin vencimiento',
      suggestedDueDate: row.due_date,
      creditDaysApplied: null,
      rawTermsSummary: null,
      hasAmbiguousPurchaseOrderTerms: false,
      canEditDueDate: row.validation_status === 'VALIDATED',
    },
    financialBalance: {
      accreditationStatus,
      accreditationLabel: isFullyPaid
        ? 'Pagada · Saldo $0'
        : modulePaidClp > 0
          ? 'Saldo con abonos'
          : 'Gasto por pagar',
      accreditationDetail: `Gasto directo · ${categoryLabel}`,
      isBalanceAccredited: true,
      siiTotalAmountClp: totalClp,
      accreditedTotalAmountClp: totalClp,
      creditNoteAmountClp: 0,
      initialBalanceClp: totalClp,
      priorPaidAmountClp: 0,
      modulePaidAmountClp: modulePaidClp,
      totalPaidAmountClp: modulePaidClp,
      currentBalanceClp,
      isFullyPaid,
      activePaymentsCount: activePayments.length,
      reversedPaymentsCount: reversedPayments.length,
      reversedAmountClp,
      paymentsHistory: historyRecords,
      historicalExcelEvidence: null,
      historicalPendingExcelEvidence: null,
    },
    paymentBlock: {
      isBlocked: isFullyPaid,
      canRegisterPayment: !isFullyPaid && row.validation_status === 'VALIDATED',
      primaryReasonCode: isFullyPaid ? 'ALREADY_FULLY_PAID' : 'NONE',
      primaryReasonLabel: isFullyPaid
        ? 'Gasto pagado íntegramente'
        : 'Disponible para pago',
      reasons: [],
    },
    linkedAdjustments: [],
    paymentSchedule: resolvePaymentScheduleInfo({
      schedules: params.paymentSchedules ?? [],
      pendingBalanceClp: currentBalanceClp,
      isFullyPaid,
    }),
    effectivePaymentDate: isFullyPaid ? latestActivePaymentDate : null,
  }

  return { entry, overlay }
}

export function applyDirectExpenseToCounts(
  counts: BsaleFinancialSummaryCounts,
  overlay: InvoiceFinancialStatusOverlay,
): void {
  counts.totalEvaluatedInvoices += 1
  counts.accreditedBalanceInvoicesCount += 1
  if (overlay.financialBalance.accreditationStatus === 'ACCREDITED_PAID') {
    counts.accreditedFullyPaidCount += 1
  } else if (
    overlay.financialBalance.accreditationStatus === 'ACCREDITED_PARTIAL_BALANCE'
  ) {
    counts.accreditedPartialBalanceCount += 1
  } else {
    counts.accreditedOpenBalanceCount += 1
  }
  if (overlay.dueDateInfo.dueDate) {
    counts.withEffectiveDueDateCount += 1
    counts.dueDateBySource.SAVED += 1
  } else {
    counts.dueDateBySource.UNRESOLVED += 1
  }
}
