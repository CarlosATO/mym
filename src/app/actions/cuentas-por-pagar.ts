'use server'

import { createHash, randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { getActiveCompanyId } from '@/app/actions/companies'
import { todayInSantiago } from '@/lib/datetime'
import { createClient } from '@/lib/supabase/server'
import { ensureBsaleSyncQueueRuntimeRegistered } from '@/lib/integraciones/bsale-sync-queue-runtime'
import {
  enqueueManualCxpThirdPartySync,
  getCxpBsaleSyncStatus,
  type CxpBsaleSyncStatusSummary,
} from '@/modules/cuentas-por-pagar/cxp-bsale-sync-service'
import {
  applyDirectExpenseToCounts,
  buildDirectExpenseReconciliationItem,
  buildDirectExpenseRowFromInvoiceDetail,
  type DirectExpenseInvoiceDetailContract,
  type DirectExpenseInvoiceRow,
} from '@/modules/cuentas-por-pagar/direct-expense-utils'
import type {
  CreateServiceInvoiceResult,
  GetInvoicePaymentsResult,
  InvoiceDetail,
  InvoiceInboxSummary,
  InvoicePaymentBalanceSummary,
  InboxDocument,
  PaymentOriginAccount,
  ReceiptDocumentSignedLink,
  ReceiptInvoiceCandidate,
  RegisterInvoicePaymentInput,
  RegisterInvoicePaymentResult,
  ReopenInvoiceValidationInput,
  ReopenInvoiceValidationResult,
  ReverseInvoicePaymentInput,
  ReverseInvoicePaymentResult,
  SaveInvoiceValidationInput,
  SaveInvoiceValidationResult,
  ServiceDeliveryStatus,
  ServiceInvoiceRow,
  ServiceSupplierOption,
} from '@/modules/cuentas-por-pagar/types'
import {
  classifyThrownPaymentError,
  executeEnableHistoricalPreBodegaInvoice,
  executeRegisterInvoicePayment,
  executeReopenInvoiceValidation,
  executeReverseInvoicePayment,
  fetchInvoicePayments,
  type EnableHistoricalPreBodegaResult,
} from '@/modules/cuentas-por-pagar/payment-service'
import {
  executeConfirmInvoiceFromPanel,
  type ConfirmInvoiceFromPanelInput,
  type ConfirmInvoiceFromPanelResult,
} from '@/modules/cuentas-por-pagar/financial-detail-model'
import {
  classifyAndFilterReceiptCandidates,
  type PurchaseOrderClassificationRow,
  type ReceiptClassificationRow,
} from '@/modules/cuentas-por-pagar/classification'
import {
  ALLOWED_SERVICE_ATTACHMENT_MIME_TYPES,
  MAX_SERVICE_ATTACHMENT_BYTES,
  normalizeNumericFolio,
  validateQuickSupplierDraft,
} from '@/modules/cuentas-por-pagar/service-rules'
import { inboxDocumentMimeType } from '@/modules/cuentas-por-pagar/document-security'
import {
  fetchAndReconcileBsaleBodegaForCaylo,
  type BsaleBodegaReconciliationReport,
  type ReconciledInvoiceEntry,
} from '@/modules/cuentas-por-pagar/bsale-bodega-reconciliation'
import {
  buildBsaleBodegaFinancialReconciliationView,
  type BsaleFinancialSummaryCounts,
  type HistoricalPaidExcelMatchInput,
  type HistoricalPendingExcelMatchInput,
  type InvoiceFinancialStatusOverlay,
  type PaymentScheduleInput,
  type PurchaseOrderPaymentTermsInput,
  type SupplierCreditTermsInput,
  type ThirdPartyAdjustmentLinkInput,
} from '@/modules/cuentas-por-pagar/bsale-financial-balance-resolver'
import type { InvoicePaymentsHistory } from '@/modules/cuentas-por-pagar/types'
import {
  validateDirectExpenseEntryDraft,
  type DirectExpenseEntryStatus,
} from '@/modules/cuentas-por-pagar/direct-expense-entry-model'

const CAYLO = 'd1000000-0000-0000-0000-000000000001'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const RECEIPT_DOCUMENT_BUCKET = 'recepciones'
const SERVICE_DOCUMENT_BUCKET = 'cuentas-por-pagar'
const ALLOWED_DOCUMENT_BUCKETS = new Set([RECEIPT_DOCUMENT_BUCKET, SERVICE_DOCUMENT_BUCKET])
const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
const MIME_TO_EXTENSION: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}
const ALLOWED_PRIOR_PAYMENT_STATUSES = new Set([
  'UNREVIEWED',
  'NO_PRIOR_PAYMENTS',
  'PARTIAL_PRIOR_PAYMENTS',
  'FULLY_PAID_PRIOR',
])

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

function inferMimeType(fileName: string | null, storagePath: string): string | null {
  const extension = (fileName || storagePath).split('.').pop()?.toLowerCase()
  return extension === 'pdf' ? 'application/pdf'
    : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg'
      : extension === 'png' ? 'image/png'
        : extension === 'webp' ? 'image/webp'
          : null
}

function storageAdminClient() {
  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function extractSafeRpcError(
  error: { code?: string | null; message?: string | null },
  fallback: string,
): string {
  if (error.code === '42501') return 'No tiene acceso autorizado a Cuentas por Pagar.'
  if (error.code === 'P0001' && error.message) return error.message
  return fallback
}

async function authorizedClient() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || await getActiveCompanyId(user) !== CAYLO) {
    throw new Error('Seleccione Caylo y acceda con un usuario autorizado.')
  }
  return supabase.schema('public')
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

async function enrichAndFilterReceiptCandidates(
  candidates: ReceiptInvoiceCandidate[],
): Promise<ReceiptInvoiceCandidate[]> {
  if (candidates.length === 0) return []

  const allReceiptIds = Array.from(
    new Set(candidates.flatMap(candidate => candidate.receipt_ids ?? []).filter(isUuid)),
  )
  if (allReceiptIds.length === 0) return []

  const admin = storageAdminClient()
  const receiptsById = new Map<string, ReceiptClassificationRow>()
  const poIds = new Set<string>()

  for (const batch of chunkArray(allReceiptIds, 200)) {
    const { data, error } = await admin
      .schema('logistica')
      .from('purchase_receipts')
      .select('id, purchase_order_id, status, document_type, document_number, receiving_type')
      .eq('company_id', CAYLO)
      .in('id', batch)

    if (error) throw new Error('No se pudo consultar el estado de recepciones asociadas.')
    for (const row of (data ?? []) as ReceiptClassificationRow[]) {
      receiptsById.set(row.id, row)
      if (row.purchase_order_id) poIds.add(row.purchase_order_id)
    }
  }

  const purchaseOrdersById = new Map<string, PurchaseOrderClassificationRow>()
  for (const batch of chunkArray(Array.from(poIds), 200)) {
    const { data, error } = await admin
      .schema('adquisiciones')
      .from('purchase_orders')
      .select('id, correlative, po_type, status, receipt_status, is_active')
      .eq('company_id', CAYLO)
      .in('id', batch)

    if (error) throw new Error('No se pudo consultar el estado de órdenes de compra asociadas.')
    for (const row of (data ?? []) as PurchaseOrderClassificationRow[]) {
      purchaseOrdersById.set(row.id, row)
    }
  }

  return classifyAndFilterReceiptCandidates(candidates, receiptsById, purchaseOrdersById)
}

export async function getReceiptInvoiceCandidates(): Promise<ReceiptInvoiceCandidate[]> {
  const db = await authorizedClient()
  const rows: ReceiptInvoiceCandidate[] = []
  const pageSize = 1000
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.rpc('cxp_receipt_candidates').range(offset, offset + pageSize - 1)
    if (error) throw new Error('No se pudo cargar la bandeja de facturas o no tiene acceso.')
    const page = (data ?? []) as ReceiptInvoiceCandidate[]
    rows.push(...page)
    if (page.length < pageSize) break
  }
  return enrichAndFilterReceiptCandidates(rows)
}

export async function getInvoiceSummaries(): Promise<InvoiceInboxSummary[]> {
  const db = await authorizedClient()
  const rows: InvoiceInboxSummary[] = []
  const pageSize = 1000
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.rpc('cxp_invoice_summaries').range(offset, offset + pageSize - 1)
    if (error) throw new Error('No se pudieron cargar los estados de validación de facturas.')
    const page = (data ?? []) as InvoiceInboxSummary[]
    rows.push(...page)
    if (page.length < pageSize) return rows
  }
}

export async function getReceiptInvoiceDueDates(): Promise<Array<{
  candidate_id: string
  invoice_id: string | null
  due_date: string | null
  suggested_due_date: string | null
  due_date_source: 'SAVED' | 'MANUAL' | 'PURCHASE_ORDER' | 'SUPPLIER' | null
}>> {
  const db = await authorizedClient()
  const rows: Array<{
    candidate_id: string
    invoice_id: string | null
    due_date: string | null
    suggested_due_date: string | null
    due_date_source: 'SAVED' | 'MANUAL' | 'PURCHASE_ORDER' | 'SUPPLIER' | null
  }> = []
  const pageSize = 1000
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.rpc('cxp_receipt_due_dates').range(offset, offset + pageSize - 1)
    if (error) throw new Error(extractSafeRpcError(error, 'No se pudieron consultar los vencimientos.'))
    const page = (data ?? []) as typeof rows
    rows.push(...page)
    if (page.length < pageSize) return rows
  }
}

export async function setInvoiceDueDate(input: {
  candidateId?: string
  invoiceId?: string
  bsaleDocumentId?: number
  dueDate: string | null
}): Promise<{ ok: true; data: { candidate_id: string | null; invoice_id: string | null; due_date: string | null; validation_status?: string } } | { ok: false; error: string }> {
  const hasCandidate = input?.candidateId !== undefined
  const hasInvoice = input?.invoiceId !== undefined
  const hasBsale = input?.bsaleDocumentId !== undefined
  if (!input || (!hasCandidate && !hasInvoice && !hasBsale) ||
      (input.candidateId !== undefined && !isUuid(input.candidateId)) || (input.invoiceId !== undefined && !isUuid(input.invoiceId)) ||
      (input.bsaleDocumentId !== undefined && (!Number.isInteger(input.bsaleDocumentId) || input.bsaleDocumentId <= 0)) ||
      (input.dueDate !== null && (typeof input.dueDate !== 'string' || !CIVIL_DATE_RE.test(input.dueDate)))) {
    return { ok: false, error: 'Factura o fecha de vencimiento inválida.' }
  }
  try {
    const db = await authorizedClient()
    const rpcArgs = {
      p_candidate_id: input.candidateId ?? null,
      p_invoice_id: input.invoiceId ?? null,
      p_due_date: input.dueDate,
      ...(hasBsale ? { p_bsale_document_id: input.bsaleDocumentId ?? null } : {}),
    }
    const { data, error } = await db.rpc('cxp_set_due_date', rpcArgs)
    if (error || !data) return { ok: false, error: extractSafeRpcError(error ?? {}, 'No se pudo guardar el vencimiento.') }
    revalidatePath('/dashboard/cuentas-por-pagar')
    return { ok: true, data }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'No se pudo guardar el vencimiento.' }
  }
}

export async function incorporateReceiptInvoices(ids: string[]): Promise<{ count: number }> {
  const db = await authorizedClient()
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some(id => !isUuid(id))) {
    throw new Error('Seleccione entre 1 y 100 facturas válidas.')
  }
  const eligible = await getReceiptInvoiceCandidates()
  const eligibleIds = new Set(eligible.filter(c => !c.blocked_reason).map(c => c.candidate_id))
  if (ids.some(id => !eligibleIds.has(id))) {
    throw new Error('La selección incluye facturas no elegibles para incorporación. Actualice la bandeja.')
  }
  const { data, error } = await db.rpc('cxp_incorporate_receipts', { p_candidate_ids: ids })
  if (error) throw new Error('No se pudieron incorporar las facturas. Actualice la bandeja y revise los datos.')
  revalidatePath('/dashboard/cuentas-por-pagar')
  return { count: Number(data) }
}

export async function enableHistoricalPreBodegaInvoice(
  bsaleDocumentId: number,
): Promise<EnableHistoricalPreBodegaResult> {
  if (!Number.isInteger(bsaleDocumentId) || bsaleDocumentId <= 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: 'Identificador de documento Bsale inválido.',
    }
  }

  try {
    const db = await authorizedClient()
    const result = await executeEnableHistoricalPreBodegaInvoice(db, bsaleDocumentId)
    if (result.ok) {
      revalidatePath('/dashboard/cuentas-por-pagar')
    }
    return result
  } catch (error) {
    const classified = classifyThrownPaymentError(
      error,
      'No se pudo habilitar la factura histórica pre-Bodega.',
    )
    return {
      ok: false,
      code: classified.code,
      error: classified.error,
    }
  }
}

export async function getInvoiceValidationDetail(
  invoiceId: string,
): Promise<{ ok: true; data: InvoiceDetail } | { ok: false; error: string }> {
  if (!isUuid(invoiceId)) {
    return { ok: false, error: 'Identificador de factura inválido.' }
  }
  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_invoice_detail', { p_invoice_id: invoiceId })
    if (error || !data) {
      return {
        ok: false,
        error: extractSafeRpcError(error ?? {}, 'No se pudo cargar el detalle de la factura o no tiene acceso.'),
      }
    }
    return { ok: true, data: data as InvoiceDetail }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'No se pudo cargar el detalle de la factura.',
    }
  }
}

export async function saveInvoiceValidation(
  input: SaveInvoiceValidationInput,
): Promise<{ ok: true; data: SaveInvoiceValidationResult } | { ok: false; error: string }> {
  if (!input || !isUuid(input.invoiceId)) {
    return { ok: false, error: 'Identificador de factura inválido.' }
  }
  if (!input.issueDate || !CIVIL_DATE_RE.test(input.issueDate)) {
    return { ok: false, error: 'La fecha de emisión es obligatoria y debe tener formato válido.' }
  }
  if (input.dueDate !== null && !CIVIL_DATE_RE.test(input.dueDate)) {
    return { ok: false, error: 'La fecha de vencimiento no tiene un formato válido.' }
  }
  if (input.historicalBalanceCutoffDate !== null && !CIVIL_DATE_RE.test(input.historicalBalanceCutoffDate)) {
    return { ok: false, error: 'La fecha de corte del saldo inicial no tiene un formato válido.' }
  }
  if (!ALLOWED_PRIOR_PAYMENT_STATUSES.has(input.priorPaymentStatus)) {
    return { ok: false, error: 'Situación de pagos anteriores inválida.' }
  }
  for (const numericValue of [input.netAmount, input.taxAmount, input.totalAmount, input.historicalInitialBalance]) {
    if (numericValue !== null && (typeof numericValue !== 'number' || !Number.isFinite(numericValue))) {
      return { ok: false, error: 'Uno de los montos ingresados no es válido.' }
    }
  }

  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_save_invoice_validation', {
      p_invoice_id: input.invoiceId,
      p_issue_date: input.issueDate,
      p_due_date: input.dueDate,
      p_net_amount: input.netAmount,
      p_tax_amount: input.taxAmount,
      p_total_amount: input.totalAmount,
      p_prior_payment_status: input.priorPaymentStatus,
      p_historical_initial_balance: input.historicalInitialBalance,
      p_historical_balance_cutoff_date: input.historicalBalanceCutoffDate,
      p_resolve_discrepancy: Boolean(input.resolveDiscrepancy),
      p_discrepancy_resolution_note: input.discrepancyResolutionNote,
      p_confirm_validation: Boolean(input.confirmValidation),
    })

    if (error || !data) {
      return {
        ok: false,
        error: extractSafeRpcError(error ?? {}, 'No se pudo guardar la validación de la factura.'),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    return { ok: true, data: data as SaveInvoiceValidationResult }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'No se pudo guardar la validación de la factura.',
    }
  }
}

export async function getCxpReceiptDocumentSignedUrl(
  invoiceId: string,
  documentId: string,
): Promise<ReceiptDocumentSignedLink | { error: string }> {
  if (!isUuid(invoiceId) || !isUuid(documentId)) {
    return { error: 'Identificador de factura o documento inválido.' }
  }

  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_receipt_document_for_invoice', {
      p_invoice_id: invoiceId,
      p_document_id: documentId,
    })

    if (error) {
      return { error: extractSafeRpcError(error, 'No se pudo validar el respaldo adjunto.') }
    }

    const doc = (Array.isArray(data) ? data[0] : data) as {
      id: string
      document_number: string | null
      storage_bucket: string | null
      storage_path: string | null
      file_name: string | null
      mime_type: string | null
    } | undefined

    if (!doc) return { error: 'Documento no encontrado o no vinculado a esta factura.' }
    if (!doc.storage_path) return { error: 'Este respaldo no tiene un archivo adjunto disponible.' }
    const bucket = doc.storage_bucket || RECEIPT_DOCUMENT_BUCKET
    if (!ALLOWED_DOCUMENT_BUCKETS.has(bucket)) {
      return { error: 'El respaldo no pertenece al almacenamiento autorizado.' }
    }

    const expectedPrefix = `${CAYLO}/`
    if (
      !doc.storage_path.startsWith(expectedPrefix) ||
      doc.storage_path.includes('..') ||
      doc.storage_path.includes('//')
    ) {
      return { error: 'Ruta de almacenamiento inválida.' }
    }

    const mimeType = doc.mime_type || inferMimeType(doc.file_name, doc.storage_path)
    if (!mimeType || !ALLOWED_MIME_TYPES.has(mimeType)) {
      return { error: 'Tipo de archivo no permitido para previsualización.' }
    }

    const storage = storageAdminClient().storage.from(bucket)
    const expiresIn = 300
    const [{ data: signedData, error: signedError }, { data: downloadData, error: downloadError }] = await Promise.all([
      storage.createSignedUrl(doc.storage_path, expiresIn),
      storage.createSignedUrl(doc.storage_path, expiresIn, { download: doc.file_name || true }),
    ])

    if (signedError || downloadError || !signedData?.signedUrl || !downloadData?.signedUrl) {
      return { error: 'No se pudo generar el enlace temporal del documento.' }
    }

    return {
      signedUrl: signedData.signedUrl,
      downloadUrl: downloadData.signedUrl,
      fileName: doc.file_name || `factura-${doc.id}`,
      mimeType,
      expiresIn,
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'No se pudo obtener el enlace temporal del documento.',
    }
  }
}

type InboxDocumentRecord = {
  id: string
  file_name: string | null
  mime_type: string | null
  storage_bucket: string
  storage_path: string
}

/** The bulk query returns only one availability flag per invoice. */
export async function getCxpInboxDocumentStatus(): Promise<Record<string, boolean>> {
  const db = await authorizedClient()
  const documents: Record<string, boolean> = {}
  const pageSize = 1000
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.rpc('cxp_inbox_document_status').range(offset, offset + pageSize - 1)
    if (error) throw new Error('No se pudieron consultar los respaldos de la bandeja.')
    const page = (data ?? []) as { candidate_key: string; has_file: boolean }[]
    for (const doc of page) documents[doc.candidate_key] = doc.has_file
    if (page.length < pageSize) return documents
  }
}

function inboxDocumentTarget(candidateKey: unknown) {
  if (typeof candidateKey !== 'string') return null
  const isService = candidateKey.startsWith('service:')
  const id = isService ? candidateKey.slice('service:'.length) : candidateKey
  return isUuid(id) ? { p_candidate_id: isService ? null : id, p_service_invoice_id: isService ? id : null } : null
}

export async function getCxpInboxDocuments(candidateKey: string): Promise<{ documents: InboxDocument[] } | { error: string }> {
  const target = inboxDocumentTarget(candidateKey)
  if (!target) return { error: 'Identificador de factura inválido.' }
  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_inbox_documents', target)
    if (error) return { error: extractSafeRpcError(error, 'No se pudieron consultar los respaldos.') }
    return { documents: (data ?? []) as InboxDocument[] }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'No se pudieron consultar los respaldos.' }
  }
}

export async function getCxpInboxDocumentSignedUrl(
  candidateKey: string,
  documentId: string,
): Promise<ReceiptDocumentSignedLink | { error: string }> {
  const target = inboxDocumentTarget(candidateKey)
  if (!target || !isUuid(documentId)) return { error: 'Identificador de respaldo inválido.' }

  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_inbox_document_storage', { ...target, p_document_id: documentId })
    if (error) return { error: extractSafeRpcError(error, 'No se pudo validar el respaldo.') }
    const doc = ((data ?? []) as InboxDocumentRecord[]).find(item => item.id === documentId)
    if (!doc) return { error: 'Documento no disponible o no vinculado a esta factura.' }
    const mimeType = inboxDocumentMimeType(doc, CAYLO)
    if (!mimeType) return { error: 'Tipo de archivo no permitido.' }
    const storage = storageAdminClient().storage.from(doc.storage_bucket)
    const expiresIn = 300
    const [{ data: preview, error: previewError }, { data: download, error: downloadError }] = await Promise.all([
      storage.createSignedUrl(doc.storage_path, expiresIn),
      storage.createSignedUrl(doc.storage_path, expiresIn, { download: doc.file_name || true }),
    ])
    if (previewError || downloadError || !preview?.signedUrl || !download?.signedUrl) {
      return { error: 'No se pudo generar el enlace temporal del documento.' }
    }
    return { signedUrl: preview.signedUrl, downloadUrl: download.signedUrl, fileName: doc.file_name || `factura-${doc.id}`, mimeType, expiresIn }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'No se pudo obtener el respaldo.' }
  }
}

export async function getServiceSuppliers(): Promise<ServiceSupplierOption[]> {
  const db = await authorizedClient()
  const { data, error } = await db.rpc('cxp_service_suppliers')
  if (!error && Array.isArray(data)) {
    return data as ServiceSupplierOption[]
  }
  // Fallback read-only si la migración de servicios aún está pendiente en la base conectada.
  const admin = storageAdminClient()
  const { data: fallback, error: fallbackError } = await admin
    .schema('adquisiciones')
    .from('suppliers')
    .select('id, business_name, fantasy_name, rut, rut_normalized, payment_terms, credit_days')
    .or(`company_id.is.null,company_id.eq.${CAYLO}`)
    .eq('supplier_kind', 'REAL')
    .eq('is_active', true)
    .eq('status', 'ACTIVE')
    .order('business_name')
    .range(0, 1999)

  if (fallbackError) throw new Error('No se pudo cargar el catálogo de proveedores.')
  return (fallback ?? []).map(row => ({
    id: row.id as string,
    business_name: row.business_name as string,
    fantasy_name: (row.fantasy_name as string | null) ?? null,
    rut: (row.rut as string | null) || (row.rut_normalized as string | null) || null,
    payment_terms: (row.payment_terms as string | null) ?? null,
    credit_days: (row.credit_days as number | null) ?? null,
  }))
}

export async function createQuickServiceSupplier(input: {
  rut: string
  businessName: string
  contactEmail?: string | null
  contactPhone?: string | null
}): Promise<{ ok: true; data: ServiceSupplierOption } | { ok: false; error: string }> {
  const errors = validateQuickSupplierDraft(input)
  if (errors.length > 0) {
    return { ok: false, error: errors[0] }
  }

  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_create_service_supplier', {
      p_rut: input.rut.trim(),
      p_business_name: input.businessName.trim(),
      p_contact_email: input.contactEmail?.trim() || null,
      p_contact_phone: input.contactPhone?.trim() || null,
    })

    if (error || !data) {
      return {
        ok: false,
        error: extractSafeRpcError(error ?? {}, 'No se pudo crear el proveedor.'),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar/ingreso-servicios')
    return { ok: true, data: data as ServiceSupplierOption }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'No se pudo crear el proveedor.',
    }
  }
}

export async function getServiceInvoices(): Promise<ServiceInvoiceRow[]> {
  const db = await authorizedClient()
  const rows: ServiceInvoiceRow[] = []
  const pageSize = 1000
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.rpc('cxp_service_invoices').range(offset, offset + pageSize - 1)
    if (error) throw new Error('No se pudieron cargar las facturas de servicios.')
    const page = (data ?? []) as ServiceInvoiceRow[]
    rows.push(...page)
    if (page.length < pageSize) return rows
  }
}

export async function createServiceInvoice(
  formData: FormData,
): Promise<{ ok: true; data: CreateServiceInvoiceResult } | { ok: false; error: string }> {
  const supplierId = String(formData.get('supplierId') ?? '').trim()
  const rawFolio = String(formData.get('folio') ?? '').trim()
  const serviceDescription = String(formData.get('serviceDescription') ?? '').trim()
  const issueDate = String(formData.get('issueDate') ?? '').trim()
  const dueDate = String(formData.get('dueDate') ?? '').trim()
  const netAmount = Number(formData.get('netAmount'))
  const taxAmount = Number(formData.get('taxAmount'))
  const totalAmount = Number(formData.get('totalAmount'))
  const serviceDeliveryStatus = String(formData.get('serviceDeliveryStatus') ?? '').trim() as ServiceDeliveryStatus
  const attachmentEntry = formData.get('attachment')
  const attachmentFile = attachmentEntry instanceof File && attachmentEntry.size > 0 ? attachmentEntry : null

  if (!isUuid(supplierId)) return { ok: false, error: 'Debe seleccionar un proveedor válido del catálogo.' }
  const normalizedFolio = normalizeNumericFolio(rawFolio)
  if (!normalizedFolio) return { ok: false, error: 'El folio debe contener solo dígitos numéricos.' }
  if (serviceDescription.length < 3) {
    return { ok: false, error: 'La descripción del servicio es obligatoria (mínimo 3 caracteres).' }
  }
  if (!CIVIL_DATE_RE.test(issueDate) || !CIVIL_DATE_RE.test(dueDate)) {
    return { ok: false, error: 'Las fechas de emisión y vencimiento son obligatorias.' }
  }
  if (dueDate < issueDate) {
    return { ok: false, error: 'La fecha de vencimiento no puede ser anterior a la emisión.' }
  }
  if (
    !Number.isFinite(totalAmount) ||
    totalAmount <= 0 ||
    !Number.isFinite(netAmount) ||
    netAmount < 0 ||
    !Number.isFinite(taxAmount) ||
    taxAmount < 0 ||
    Math.round((netAmount + taxAmount) * 100) !== Math.round(totalAmount * 100)
  ) {
    return { ok: false, error: 'Neto, IVA y Total deben ser consistentes y mayores a 0.' }
  }
  if (serviceDeliveryStatus !== 'DELIVERED' && serviceDeliveryStatus !== 'PENDING') {
    return { ok: false, error: 'Estado de prestación inválido.' }
  }
  if (!attachmentFile) {
    return { ok: false, error: 'Debe adjuntar un archivo PDF o imagen de respaldo para registrar la factura de servicio.' }
  }

  let uploadedPath: string | null = null
  let attachmentName: string | null = null
  let attachmentMime: string | null = null

  try {
    const db = await authorizedClient()

    if (attachmentFile.size > MAX_SERVICE_ATTACHMENT_BYTES) {
      return { ok: false, error: 'El archivo adjunto supera el límite de 20 MB.' }
    }
    const mimeType = attachmentFile.type || inferMimeType(attachmentFile.name, attachmentFile.name)
    if (!mimeType || !ALLOWED_SERVICE_ATTACHMENT_MIME_TYPES.has(mimeType)) {
      return { ok: false, error: 'Formato de respaldo no permitido. Use PDF, JPG, PNG o WEBP.' }
    }
    const ext = MIME_TO_EXTENSION[mimeType]
    if (!ext) {
      return { ok: false, error: 'Extensión de archivo no permitida.' }
    }
    uploadedPath = `${CAYLO}/services/${randomUUID()}.${ext}`
    attachmentName = attachmentFile.name.replace(/[^\w.\-\s()]/g, '_').slice(0, 180) || `factura-servicio.${ext}`
    attachmentMime = mimeType

    const buffer = Buffer.from(await attachmentFile.arrayBuffer())
    const { error: uploadError } = await storageAdminClient()
      .storage.from(SERVICE_DOCUMENT_BUCKET)
      .upload(uploadedPath, buffer, {
        contentType: mimeType,
        upsert: false,
      })

    if (uploadError) {
      uploadedPath = null
      return { ok: false, error: 'No se pudo almacenar el archivo adjunto de la factura.' }
    }

    const { data, error } = await db.rpc('cxp_create_service_invoice', {
      p_supplier_id: supplierId,
      p_document_folio: normalizedFolio,
      p_service_description: serviceDescription,
      p_issue_date: issueDate,
      p_due_date: dueDate,
      p_net_amount: netAmount,
      p_tax_amount: taxAmount,
      p_total_amount: totalAmount,
      p_service_delivery_status: serviceDeliveryStatus,
      p_attachment_storage_path: uploadedPath,
      p_attachment_file_name: attachmentName,
      p_attachment_mime_type: attachmentMime,
    })

    if (error || !data) {
      if (uploadedPath) {
        await storageAdminClient().storage.from(SERVICE_DOCUMENT_BUCKET).remove([uploadedPath]).catch(() => undefined)
      }
      return {
        ok: false,
        error: extractSafeRpcError(error ?? {}, 'No se pudo registrar la factura de servicio.'),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    return { ok: true, data: data as CreateServiceInvoiceResult }
  } catch (error) {
    if (uploadedPath) {
      await storageAdminClient().storage.from(SERVICE_DOCUMENT_BUCKET).remove([uploadedPath]).catch(() => undefined)
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'No se pudo registrar la factura de servicio.',
    }
  }
}

export async function createDirectExpense(formData: FormData): Promise<
  | {
      ok: true
      data: {
        invoiceId: string
        status: DirectExpenseEntryStatus
        dueDate: string | null
        totalAmount: number
        beneficiaryName: string | null
        balance: InvoicePaymentBalanceSummary
        payment: Record<string, unknown> | null
        idempotentReplay: boolean
      }
    }
  | { ok: false; error: string }
> {
  const operationId = String(formData.get('operationId') ?? '').trim()
  const status = String(formData.get('status') ?? 'PENDING').trim()
  const supplierId = String(formData.get('supplierId') ?? '').trim()
  const beneficiaryName = String(formData.get('beneficiaryName') ?? '').trim()
  const concept = String(formData.get('concept') ?? '').trim()
  const expenseCategory = String(formData.get('expenseCategory') ?? '').trim()
  const issueDate = String(formData.get('issueDate') ?? '').trim()
  const dueDate = String(formData.get('dueDate') ?? '').trim()
  const totalAmount = String(formData.get('totalAmount') ?? '').trim()
  const notes = String(formData.get('notes') ?? '').trim()
  const confirmUnpaid = String(formData.get('confirmUnpaid') ?? '') === 'true'
  const paymentDate = String(formData.get('paymentDate') ?? '').trim()
  const originAccountId = String(formData.get('originAccountId') ?? '').trim()
  const paymentMethod = String(formData.get('paymentMethod') ?? '').trim()
  const attachmentEntry = formData.get('attachment')
  const attachmentFile =
    attachmentEntry instanceof File && attachmentEntry.size > 0
      ? attachmentEntry
      : null

  if (!isUuid(operationId)) {
    return {
      ok: false,
      error: 'Identificador de operación idempotente inválido.',
    }
  }

  const validation = validateDirectExpenseEntryDraft(
    {
      status,
      issueDate,
      dueDate,
      expenseCategory,
      concept,
      totalAmount,
      beneficiaryName,
      supplierId,
      notes,
      confirmUnpaid,
      paymentDate,
      originAccountId,
      paymentMethod,
    },
    { todaySantiago: todayInSantiago() },
  )
  if (!validation.ok) {
    return { ok: false, error: validation.error }
  }
  const validated = validation.data

  let uploadedPath: string | null = null
  let attachmentName: string | null = null
  let attachmentMime: string | null = null

  try {
    const db = await authorizedClient()

    if (attachmentFile) {
      if (attachmentFile.size > MAX_SERVICE_ATTACHMENT_BYTES) {
        return {
          ok: false,
          error: 'El archivo adjunto supera el límite de 20 MB.',
        }
      }
      const mimeType =
        attachmentFile.type ||
        inferMimeType(attachmentFile.name, attachmentFile.name)
      if (!mimeType || !ALLOWED_SERVICE_ATTACHMENT_MIME_TYPES.has(mimeType)) {
        return {
          ok: false,
          error: 'Formato de comprobante no permitido. Use PDF, JPG, PNG o WEBP.',
        }
      }
      const ext = MIME_TO_EXTENSION[mimeType]
      if (!ext) {
        return { ok: false, error: 'Extensión de archivo no permitida.' }
      }
      const safeName =
        attachmentFile.name.replace(/[^\w.\-\s()]/g, '_').slice(0, 180) ||
        `gasto-directo.${ext}`
      const bytes = new Uint8Array(await attachmentFile.arrayBuffer())
      const fileHash = createHash('sha256')
        .update(bytes)
        .digest('hex')
        .slice(0, 16)
      // Ruta determinística por operationId + contenido: un reintento idempotente
      // del mismo comprobante reutiliza la misma ruta sin duplicar almacenamiento.
      const objectPath = `${CAYLO}/direct-expenses/${operationId}-${fileHash}.${ext}`
      const admin = storageAdminClient()
      const { error: uploadError } = await admin.storage
        .from(SERVICE_DOCUMENT_BUCKET)
        .upload(objectPath, bytes, { contentType: mimeType, upsert: true })
      if (uploadError) {
        return {
          ok: false,
          error: 'No se pudo subir el comprobante al almacenamiento privado.',
        }
      }
      uploadedPath = objectPath
      attachmentName = safeName
      attachmentMime = mimeType
    }

    const { data, error } = await db.rpc('cxp_create_direct_expense', {
      p_supplier_id: validated.supplierId,
      p_concept: validated.concept,
      p_expense_category: validated.expenseCategory,
      p_document_type: 'SIN_DOCUMENTO',
      p_document_folio: null,
      p_issue_date: validated.issueDate,
      p_due_date: validated.dueDate,
      p_total_amount: validated.totalAmount,
      p_notes: validated.notes,
      p_attachment_storage_path: uploadedPath,
      p_attachment_file_name: attachmentName,
      p_attachment_mime_type: attachmentMime,
      p_operation_id: operationId,
      p_confirm_unpaid: validated.status === 'PENDING',
      p_beneficiary_name: validated.beneficiaryName,
      p_status: validated.status,
      p_payment_date: validated.paymentDate,
      p_origin_account_id: validated.originAccountId,
      p_payment_method: validated.paymentMethod,
      p_payment_operation_id:
        validated.status === 'PAID' ? operationId : null,
      p_payment_reference: null,
      p_payment_bank_reference: null,
      p_payment_voucher_storage_path: null,
      p_payment_voucher_file_name: null,
      p_payment_voucher_mime_type: null,
    })

    if (error || !data || typeof data !== 'object') {
      const errorMessage = extractSafeRpcError(
        error ?? {},
        'No se pudo registrar el gasto directo.',
      )
      if (
        uploadedPath &&
        !errorMessage.toLowerCase().includes('identificador de operación')
      ) {
        await storageAdminClient()
          .storage.from(SERVICE_DOCUMENT_BUCKET)
          .remove([uploadedPath])
          .catch(() => undefined)
      }
      return { ok: false, error: errorMessage }
    }

    const payload = data as {
      invoice_id: string
      status?: string
      due_date?: string | null
      total_amount: number
      beneficiary_name?: string | null
      balance: InvoicePaymentBalanceSummary
      payment?: Record<string, unknown> | null
      idempotent_replay?: boolean
    }
    revalidatePath('/dashboard/cuentas-por-pagar')
    return {
      ok: true,
      data: {
        invoiceId: payload.invoice_id,
        status: payload.status === 'PAID' ? 'PAID' : 'PENDING',
        dueDate: payload.due_date ?? null,
        totalAmount: Number(payload.total_amount),
        beneficiaryName:
          payload.beneficiary_name ?? validated.beneficiaryName ?? null,
        balance: payload.balance,
        payment:
          payload.payment && typeof payload.payment === 'object'
            ? payload.payment
            : null,
        idempotentReplay: Boolean(payload.idempotent_replay),
      },
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo registrar el gasto directo.',
    }
  }
}

export async function recognizeBsaleServiceInvoice(input: {
  bsaleDocumentId: number
  serviceDescription: string
  dueDate: string
  confirmServiceDelivered: boolean
  confirmUnpaid: boolean
}): Promise<
  | {
      ok: true
      data: {
        invoiceId: string
        dueDate: string
        balance: InvoicePaymentBalanceSummary
      }
    }
  | { ok: false; code?: 'SUPPLIER_NOT_FOUND' | 'ERROR'; error: string }
> {
  const bsaleDocumentId = Number(input?.bsaleDocumentId)
  const serviceDescription = String(input?.serviceDescription ?? '').trim()
  const dueDate = String(input?.dueDate ?? '').trim()

  if (!Number.isSafeInteger(bsaleDocumentId) || bsaleDocumentId <= 0) {
    return { ok: false, code: 'ERROR', error: 'Documento Bsale inválido.' }
  }
  if (serviceDescription.length < 3) {
    return {
      ok: false,
      code: 'ERROR',
      error: 'La descripción breve del servicio es obligatoria (mínimo 3 caracteres).',
    }
  }
  if (!CIVIL_DATE_RE.test(dueDate)) {
    return {
      ok: false,
      code: 'ERROR',
      error: 'Debe ingresar una fecha de vencimiento válida (AAAA-MM-DD).',
    }
  }
  if (!input?.confirmServiceDelivered) {
    return {
      ok: false,
      code: 'ERROR',
      error: 'Debe confirmar que el servicio fue prestado.',
    }
  }
  if (!input?.confirmUnpaid) {
    return {
      ok: false,
      code: 'ERROR',
      error: 'Debe confirmar que el monto reconocido está pendiente de pago.',
    }
  }

  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_recognize_bsale_service_invoice', {
      p_bsale_document_id: bsaleDocumentId,
      p_service_description: serviceDescription,
      p_due_date: dueDate,
      p_confirm_service_delivered: true,
      p_confirm_unpaid: true,
    })

    if (error || !data || typeof data !== 'object') {
      const msg = extractSafeRpcError(
        error ?? {},
        'No se pudo reconocer la factura como servicio.',
      )
      const isSupplierMissing =
        msg.includes('SUPPLIER_NOT_FOUND') ||
        msg.toLowerCase().includes('no existe un proveedor activo con rut')
      return {
        ok: false,
        code: isSupplierMissing ? 'SUPPLIER_NOT_FOUND' : 'ERROR',
        error: msg.replace(/^SUPPLIER_NOT_FOUND:\s*/i, ''),
      }
    }

    const row = data as {
      invoice_id?: string
      due_date?: string
      balance?: InvoicePaymentBalanceSummary
    }
    if (!row.invoice_id || !row.balance) {
      return {
        ok: false,
        code: 'ERROR',
        error: 'Respuesta incompleta al reconocer la factura de servicio.',
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    return {
      ok: true,
      data: {
        invoiceId: row.invoice_id,
        dueDate: row.due_date ?? dueDate,
        balance: row.balance,
      },
    }
  } catch (error) {
    return {
      ok: false,
      code: 'ERROR',
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo reconocer la factura como servicio.',
    }
  }
}

export async function getInvoicePayments(
  invoiceId: string,
): Promise<GetInvoicePaymentsResult> {
  try {
    const db = await authorizedClient()
    return await fetchInvoicePayments(db, invoiceId)
  } catch (error) {
    const classified = classifyThrownPaymentError(
      error,
      'Error de conexión al consultar los pagos de la factura.',
    )
    return { ok: false, ...classified }
  }
}

export async function registerInvoicePayment(
  input: RegisterInvoicePaymentInput,
): Promise<RegisterInvoicePaymentResult> {
  const operationId = typeof input?.operationId === 'string' ? input.operationId : ''
  try {
    const db = await authorizedClient()
    const result = await executeRegisterInvoicePayment(db, input)
    if (result.ok) {
      revalidatePath('/dashboard/cuentas-por-pagar')
    }
    return result
  } catch (error) {
    const classified = classifyThrownPaymentError(
      error,
      'Error de conexión o resultado desconocido al registrar el pago. Conserve el mismo operationId si reintenta.',
    )
    return {
      ok: false,
      ...classified,
      operationId,
    }
  }
}

export async function reverseInvoicePayment(
  input: ReverseInvoicePaymentInput,
): Promise<ReverseInvoicePaymentResult> {
  const operationId = typeof input?.operationId === 'string' ? input.operationId : ''
  try {
    const db = await authorizedClient()
    const result = await executeReverseInvoicePayment(db, input)
    if (result.ok) {
      revalidatePath('/dashboard/cuentas-por-pagar')
    }
    return result
  } catch (error) {
    const classified = classifyThrownPaymentError(
      error,
      'Error de conexión o resultado desconocido al reversar el pago. Conserve el mismo operationId si reintenta.',
    )
    return {
      ok: false,
      ...classified,
      operationId,
    }
  }
}

export async function reopenInvoiceValidation(
  input: ReopenInvoiceValidationInput,
): Promise<ReopenInvoiceValidationResult> {
  const operationId =
    typeof input?.operationId === 'string' ? input.operationId : ''
  try {
    const db = await authorizedClient()
    const result = await executeReopenInvoiceValidation(db, input)
    if (result.ok) {
      revalidatePath('/dashboard/cuentas-por-pagar')
    }
    return result
  } catch (error) {
    const classified = classifyThrownPaymentError(
      error,
      'Error de conexión o resultado desconocido al reabrir la validación. Conserve el mismo operationId si reintenta.',
    )
    return {
      ok: false,
      ...classified,
      operationId,
    }
  }
}

export async function confirmInvoiceFromFinancialPanel(
  input: ConfirmInvoiceFromPanelInput,
): Promise<ConfirmInvoiceFromPanelResult> {
  if (
    !input ||
    (typeof input.candidateId !== 'string' || !input.candidateId.trim()) ||
    (input.invoiceId !== null && !isUuid(input.invoiceId))
  ) {
    return {
      ok: false,
      error: 'Identificador de factura o candidato inválido.',
      incorporatedInvoiceId: null,
      validationStatus: null,
    }
  }

  try {
    return await executeConfirmInvoiceFromPanel(
      {
        incorporateCandidate: async (candidateId: string) => {
          if (!isUuid(candidateId)) {
            return { ok: false, error: 'Identificador de candidato de recepción inválido.' }
          }
          const db = await authorizedClient()
          const candidates = await getReceiptInvoiceCandidates()
          const current = candidates.find(c => c.candidate_id === candidateId)
          if (!current) {
            return {
              ok: false,
              error: 'El candidato de recepción no se encontró en la bandeja. Actualice la página.',
            }
          }
          if (current.invoice_id && isUuid(current.invoice_id)) {
            return { ok: true, invoiceId: current.invoice_id, wasIncorporated: false }
          }
          if (current.blocked_reason) {
            return { ok: false, error: current.blocked_reason }
          }

          const { error: incError } = await db.rpc('cxp_incorporate_receipts', {
            p_candidate_ids: [candidateId],
          })
          if (incError) {
            return {
              ok: false,
              error: extractSafeRpcError(
                incError,
                'No se pudo incorporar la factura desde recepciones.',
              ),
            }
          }

          const refreshedCandidates = await getReceiptInvoiceCandidates()
          const incorporated = refreshedCandidates.find(c => c.candidate_id === candidateId)
          if (!incorporated?.invoice_id || !isUuid(incorporated.invoice_id)) {
            return {
              ok: false,
              error:
                'La factura fue incorporada pero no se pudo resolver su identificador. Actualice la bandeja.',
            }
          }
          revalidatePath('/dashboard/cuentas-por-pagar')
          return { ok: true, invoiceId: incorporated.invoice_id, wasIncorporated: true }
        },
        saveValidation: async valInput => saveInvoiceValidation(valInput),
        loadDetail: async invoiceId => getInvoiceValidationDetail(invoiceId),
        loadPayments: async invoiceId => getInvoicePayments(invoiceId),
      },
      input,
    )
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo confirmar la factura.',
      incorporatedInvoiceId: input.invoiceId,
      validationStatus: input.invoiceId ? 'PENDING' : null,
    }
  }
}

async function fetchHistoricalPaidExcelExactMatchesForCaylo(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<HistoricalPaidExcelMatchInput[]> {
  try {
    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_historical_paid_excel_sii_matches')

    if (error || !Array.isArray(data)) {
      return []
    }
    return data as HistoricalPaidExcelMatchInput[]
  } catch {
    return []
  }
}

async function fetchHistoricalPendingExcelExactMatchesForCaylo(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<HistoricalPendingExcelMatchInput[]> {
  try {
    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_historical_pending_excel_sii_matches')

    if (error || !Array.isArray(data)) {
      return []
    }
    return data as HistoricalPendingExcelMatchInput[]
  } catch {
    return []
  }
}

async function fetchThirdPartyAdjustmentLinksForCaylo(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<ThirdPartyAdjustmentLinkInput[]> {
  try {
    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_third_party_adjustment_links')

    if (error || !Array.isArray(data)) {
      return []
    }
    return data as ThirdPartyAdjustmentLinkInput[]
  } catch {
    return []
  }
}

async function fetchAutoRecognitionToleranceForCaylo(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<number> {
  try {
    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_auto_recognition_settings')

    if (error || !Array.isArray(data) || data.length === 0) {
      return 500
    }
    const raw = Number((data[0] as { monetary_tolerance_clp?: unknown }).monetary_tolerance_clp)
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 500
  } catch {
    return 500
  }
}

async function fetchPaymentSchedulesForCaylo(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<PaymentScheduleInput[]> {
  try {
    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_payment_schedules')

    if (error || !Array.isArray(data)) {
      return []
    }
    return data as PaymentScheduleInput[]
  } catch {
    return []
  }
}

export async function saveCxpObligationPaymentSchedules(input: {
  invoiceId?: string | null
  bsaleDocumentId?: number | null
  items: Array<{
    id?: string | null
    scheduledPaymentDate: string
    scheduledAmount: number
  }>
  operationId?: string | null
}): Promise<
  | { ok: true; schedules: PaymentScheduleInput[]; idempotentReplay: boolean }
  | { ok: false; error: string }
> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const invoiceId =
      typeof input?.invoiceId === 'string' && input.invoiceId.trim().length > 0
        ? input.invoiceId.trim()
        : null
    const bsaleDocumentId =
      typeof input?.bsaleDocumentId === 'number' &&
      Number.isSafeInteger(input.bsaleDocumentId) &&
      input.bsaleDocumentId > 0
        ? input.bsaleDocumentId
        : null

    if (!invoiceId && !bsaleDocumentId) {
      return {
        ok: false,
        error: 'Debe indicar una obligación financiera válida.',
      }
    }

    const rawItems = Array.isArray(input?.items) ? input.items : []
    const cleanItems: Array<{
      id: string | null
      scheduled_payment_date: string
      scheduled_amount: number
    }> = []

    for (const item of rawItems) {
      const dateStr = String(item?.scheduledPaymentDate ?? '').trim()
      if (!CIVIL_DATE_RE.test(dateStr)) {
        return {
          ok: false,
          error: 'Todas las programaciones deben tener una fecha válida (AAAA-MM-DD).',
        }
      }
      const amount = Number(item?.scheduledAmount)
      if (!Number.isFinite(amount) || amount <= 0) {
        return {
          ok: false,
          error: 'Todos los montos programados deben ser mayores a 0.',
        }
      }
      const roundedAmount = Math.round(amount * 100) / 100
      if (Math.abs(amount - roundedAmount) > 0.0001) {
        return {
          ok: false,
          error: 'Los montos programados no pueden tener más de 2 decimales.',
        }
      }
      cleanItems.push({
        id:
          typeof item?.id === 'string' && item.id.trim().length > 0
            ? item.id.trim()
            : null,
        scheduled_payment_date: dateStr,
        scheduled_amount: roundedAmount,
      })
    }

    const operationId =
      typeof input?.operationId === 'string' && input.operationId.trim().length > 0
        ? input.operationId.trim()
        : null

    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_save_obligation_payment_schedules', {
        p_invoice_id: invoiceId,
        p_bsale_document_id: bsaleDocumentId,
        p_items: cleanItems,
        p_operation_id: operationId,
      })

    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo guardar la programación de pago.',
        ),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    const payload = (data ?? {}) as {
      schedules?: PaymentScheduleInput[]
      idempotent_replay?: boolean
    }
    return {
      ok: true,
      schedules: Array.isArray(payload.schedules) ? payload.schedules : [],
      idempotentReplay: Boolean(payload.idempotent_replay),
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo guardar la programación de pago.',
    }
  }
}

export async function bulkCxpPaymentSchedules(input: {
  scheduledPaymentDate: string
  items: Array<{
    invoiceId?: string | null
    bsaleDocumentId?: number | null
    scheduledAmount: number
  }>
  operationId?: string | null
}): Promise<
  | { ok: true; schedules: PaymentScheduleInput[]; idempotentReplay: boolean }
  | { ok: false; error: string }
> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const scheduledDate = String(input?.scheduledPaymentDate ?? '').trim()
    if (!CIVIL_DATE_RE.test(scheduledDate)) {
      return {
        ok: false,
        error: 'Debe ingresar una fecha programada válida (AAAA-MM-DD).',
      }
    }

    const rawItems = Array.isArray(input?.items) ? input.items : []
    if (rawItems.length === 0) {
      return {
        ok: false,
        error: 'Debe seleccionar al menos una obligación para programar.',
      }
    }

    const cleanItems: Array<{
      invoice_id: string | null
      bsale_document_id: number | null
      scheduled_amount: number
    }> = []

    for (const item of rawItems) {
      const invoiceId =
        typeof item?.invoiceId === 'string' && item.invoiceId.trim().length > 0
          ? item.invoiceId.trim()
          : null
      const bsaleDocumentId =
        typeof item?.bsaleDocumentId === 'number' &&
        Number.isSafeInteger(item.bsaleDocumentId) &&
        item.bsaleDocumentId > 0
          ? item.bsaleDocumentId
          : null

      if (!invoiceId && !bsaleDocumentId) {
        return {
          ok: false,
          error: 'Todas las obligaciones seleccionadas deben tener una identidad válida.',
        }
      }

      const amount = Number(item?.scheduledAmount)
      if (!Number.isFinite(amount) || amount <= 0) {
        return {
          ok: false,
          error: 'Todos los montos programados deben ser mayores a 0.',
        }
      }
      const roundedAmount = Math.round(amount * 100) / 100
      cleanItems.push({
        invoice_id: invoiceId,
        bsale_document_id: bsaleDocumentId,
        scheduled_amount: roundedAmount,
      })
    }

    const operationId =
      typeof input?.operationId === 'string' && input.operationId.trim().length > 0
        ? input.operationId.trim()
        : null

    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_bulk_schedule_payment_obligations', {
        p_scheduled_payment_date: scheduledDate,
        p_items: cleanItems,
        p_operation_id: operationId,
      })

    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo guardar la programación múltiple.',
        ),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    const payload = (data ?? {}) as {
      schedules?: PaymentScheduleInput[]
      idempotent_replay?: boolean
    }
    return {
      ok: true,
      schedules: Array.isArray(payload.schedules) ? payload.schedules : [],
      idempotentReplay: Boolean(payload.idempotent_replay),
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo guardar la programación múltiple.',
    }
  }
}

export async function cancelCxpPaymentScheduleById(input: {
  scheduleId: string
  reason?: string | null
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const scheduleId = String(input?.scheduleId ?? '').trim()
    if (!scheduleId) {
      return {
        ok: false,
        error: 'Debe indicar una programación válida para cancelar.',
      }
    }

    const { error } = await supabase
      .schema('public')
      .rpc('cxp_cancel_payment_schedule_by_id', {
        p_schedule_id: scheduleId,
        p_reason: input?.reason?.trim() || null,
      })

    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo cancelar la programación de pago.',
        ),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo cancelar la programación de pago.',
    }
  }
}

export async function getCxpPaymentOriginAccounts(): Promise<
  | { ok: true; accounts: PaymentOriginAccount[] }
  | { ok: false; error: string }
> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_payment_origin_accounts')

    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudieron cargar las cuentas de origen.',
        ),
      }
    }
    return {
      ok: true,
      accounts: Array.isArray(data) ? (data as PaymentOriginAccount[]) : [],
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudieron cargar las cuentas de origen.',
    }
  }
}

export async function registerGroupedCxpPayment(formData: FormData): Promise<
  | {
      ok: true
      idempotentReplay: boolean
      batch: Record<string, unknown>
      payments: Array<Record<string, unknown>>
    }
  | { ok: false; error: string; uncertainOutcome?: boolean }
> {
  const operationId = String(formData.get('operationId') ?? '').trim()
  const supplierId = String(formData.get('supplierId') ?? '').trim()
  const paymentDate = String(formData.get('paymentDate') ?? '').trim()
  const originAccountId = String(formData.get('originAccountId') ?? '').trim()
  const paymentMethod = String(formData.get('paymentMethod') ?? '').trim()
  const bankReference = String(formData.get('bankReference') ?? '').trim() || null
  const notes = String(formData.get('notes') ?? '').trim() || null
  const distributionsRaw = String(formData.get('distributions') ?? '[]')
  const voucherEntry = formData.get('voucherFile')
  const voucherFile =
    voucherEntry instanceof File && voucherEntry.size > 0 ? voucherEntry : null

  if (!operationId || !supplierId || !originAccountId || !paymentMethod) {
    return {
      ok: false,
      error: 'Complete beneficiario, fecha, cuenta de origen y medio de pago.',
    }
  }
  if (!CIVIL_DATE_RE.test(paymentDate)) {
    return {
      ok: false,
      error: 'La fecha efectiva del pago es obligatoria (AAAA-MM-DD).',
    }
  }

  let parsedDistributions: unknown
  try {
    parsedDistributions = JSON.parse(distributionsRaw)
  } catch {
    return {
      ok: false,
      error: 'El detalle de distribución de obligaciones no es válido.',
    }
  }
  if (!Array.isArray(parsedDistributions) || parsedDistributions.length === 0) {
    return {
      ok: false,
      error: 'Debe incluir al menos una obligación con monto mayor a 0.',
    }
  }

  let uploadedPath: string | null = null
  let voucherName: string | null = null
  let voucherMime: string | null = null

  try {
    const supabase = await verifyCxpCayloUserAccess()

    if (voucherFile) {
      if (voucherFile.size > MAX_SERVICE_ATTACHMENT_BYTES) {
        return {
          ok: false,
          error: 'El comprobante adjunto supera el límite de 20 MB.',
        }
      }
      const mime =
        voucherFile.type || inferMimeType(voucherFile.name, voucherFile.name)
      if (!mime || !ALLOWED_SERVICE_ATTACHMENT_MIME_TYPES.has(mime)) {
        return {
          ok: false,
          error: 'El comprobante debe ser PDF, JPG, PNG o WEBP.',
        }
      }
      const safeName = voucherFile.name
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 120)
      const path = `${CAYLO}/payment-vouchers/${operationId}/${safeName || 'comprobante'}`
      const bytes = new Uint8Array(await voucherFile.arrayBuffer())
      const { error: uploadError } = await storageAdminClient()
        .storage.from(SERVICE_DOCUMENT_BUCKET)
        .upload(path, bytes, { contentType: mime, upsert: true })

      if (uploadError) {
        return {
          ok: false,
          error: 'No se pudo subir el comprobante al almacenamiento privado.',
        }
      }
      uploadedPath = path
      voucherName = voucherFile.name
      voucherMime = mime
    }

    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_register_grouped_payment', {
        p_supplier_id: supplierId,
        p_payment_date: paymentDate,
        p_origin_account_id: originAccountId,
        p_payment_method: paymentMethod,
        p_distributions: parsedDistributions,
        p_operation_id: operationId,
        p_bank_reference: bankReference,
        p_notes: notes,
        p_voucher_storage_path: uploadedPath,
        p_voucher_file_name: voucherName,
        p_voucher_mime_type: voucherMime,
      })

    if (error) {
      const deterministicRejectionCodes = new Set([
        'P0001',
        'P0002',
        '42501',
        '22023',
        '23514',
      ])
      if (uploadedPath && error.code && deterministicRejectionCodes.has(error.code)) {
        await storageAdminClient()
          .storage.from(SERVICE_DOCUMENT_BUCKET)
          .remove([uploadedPath])
          .catch(() => undefined)
      }
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo registrar el pago.',
        ),
        uncertainOutcome: !error.code && !error.message,
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    const payload = (data ?? {}) as {
      idempotent_replay?: boolean
      batch?: Record<string, unknown>
      payments?: Array<Record<string, unknown>>
    }
    return {
      ok: true,
      idempotentReplay: Boolean(payload.idempotent_replay),
      batch: payload.batch ?? {},
      payments: Array.isArray(payload.payments) ? payload.payments : [],
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo registrar el pago.',
      uncertainOutcome: true,
    }
  }
}

export async function upsertCxpPaymentSchedules(input: {
  bsaleDocumentIds: number[]
  scheduledPaymentDate: string
}): Promise<
  | { ok: true; data: PaymentScheduleInput[] }
  | { ok: false; error: string }
> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const scheduledDate = String(input?.scheduledPaymentDate ?? '').trim()
    if (!CIVIL_DATE_RE.test(scheduledDate)) {
      return {
        ok: false,
        error: 'Debe ingresar una fecha programada válida (AAAA-MM-DD).',
      }
    }

    const cleanIds = Array.from(
      new Set(
        (input?.bsaleDocumentIds ?? []).filter(
          id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
        ),
      ),
    )
    if (cleanIds.length === 0) {
      return {
        ok: false,
        error: 'Debe seleccionar al menos una factura válida para programar.',
      }
    }

    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_upsert_payment_schedules', {
        p_bsale_document_ids: cleanIds,
        p_scheduled_payment_date: scheduledDate,
      })

    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo guardar la programación de pago.',
        ),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    return {
      ok: true,
      data: Array.isArray(data) ? (data as PaymentScheduleInput[]) : [],
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo guardar la programación de pago.',
    }
  }
}

export async function cancelCxpPaymentSchedules(input: {
  bsaleDocumentIds: number[]
}): Promise<{ ok: true; cancelledCount: number } | { ok: false; error: string }> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const cleanIds = Array.from(
      new Set(
        (input?.bsaleDocumentIds ?? []).filter(
          id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
        ),
      ),
    )
    if (cleanIds.length === 0) {
      return {
        ok: false,
        error: 'Debe seleccionar al menos una factura programada para cancelar.',
      }
    }

    const { data, error } = await supabase
      .schema('public')
      .rpc('cxp_cancel_payment_schedules', {
        p_bsale_document_ids: cleanIds,
      })

    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo cancelar la programación de pago.',
        ),
      }
    }

    revalidatePath('/dashboard/cuentas-por-pagar')
    return {
      ok: true,
      cancelledCount: Array.isArray(data) ? data.length : 0,
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo cancelar la programación de pago.',
    }
  }
}

async function enrichPaymentHistoriesWithBatchMeta(
  admin: ReturnType<typeof storageAdminClient>,
  histories: Record<string, InvoicePaymentsHistory>,
): Promise<void> {
  const paymentIds: string[] = []
  for (const h of Object.values(histories)) {
    for (const p of h.payments ?? []) {
      if (p.id) paymentIds.push(p.id)
    }
  }
  if (paymentIds.length === 0) return

  const { data: metaRows } = await admin
    .schema('cuentas_por_pagar')
    .from('invoice_payments')
    .select(
      'id, payment_batch_id, origin_account_id, payment_method, bank_reference, voucher_storage_path, voucher_file_name',
    )
    .eq('company_id', CAYLO)
    .in('id', paymentIds)

  if (!Array.isArray(metaRows) || metaRows.length === 0) return

  const batchIds = Array.from(
    new Set(
      metaRows
        .map(r => r.payment_batch_id as string | null)
        .filter((id): id is string => Boolean(id)),
    ),
  )
  const accountIds = Array.from(
    new Set(
      metaRows
        .map(r => r.origin_account_id as string | null)
        .filter((id): id is string => Boolean(id)),
    ),
  )

  const [batchesRes, accountsRes] = await Promise.all([
    batchIds.length > 0
      ? admin
          .schema('cuentas_por_pagar')
          .from('payment_batches')
          .select('id, total_amount')
          .eq('company_id', CAYLO)
          .in('id', batchIds)
      : Promise.resolve({ data: [] as Array<{ id: string; total_amount: number | string }> }),
    accountIds.length > 0
      ? admin
          .schema('cuentas_por_pagar')
          .from('payment_origin_accounts')
          .select('id, name')
          .eq('company_id', CAYLO)
          .in('id', accountIds)
      : Promise.resolve({ data: [] as Array<{ id: string; name: string }> }),
  ])

  const batchTotalById = new Map<string, number>()
  for (const b of (batchesRes.data ?? []) as Array<{
    id: string
    total_amount: number | string
  }>) {
    batchTotalById.set(b.id, Number(b.total_amount))
  }

  const accountNameById = new Map<string, string>()
  for (const a of (accountsRes.data ?? []) as Array<{ id: string; name: string }>) {
    accountNameById.set(a.id, a.name)
  }

  const metaByPaymentId = new Map<
    string,
    {
      payment_batch_id: string | null
      batch_total_amount: number | null
      origin_account_id: string | null
      origin_account_name: string | null
      payment_method: string | null
      bank_reference: string | null
      voucher_storage_path: string | null
      voucher_file_name: string | null
    }
  >()

  for (const row of metaRows as Array<{
    id: string
    payment_batch_id: string | null
    origin_account_id: string | null
    payment_method: string | null
    bank_reference: string | null
    voucher_storage_path: string | null
    voucher_file_name: string | null
  }>) {
    metaByPaymentId.set(row.id, {
      payment_batch_id: row.payment_batch_id,
      batch_total_amount: row.payment_batch_id
        ? (batchTotalById.get(row.payment_batch_id) ?? null)
        : null,
      origin_account_id: row.origin_account_id,
      origin_account_name: row.origin_account_id
        ? (accountNameById.get(row.origin_account_id) ?? null)
        : null,
      payment_method: row.payment_method,
      bank_reference: row.bank_reference,
      voucher_storage_path: row.voucher_storage_path,
      voucher_file_name: row.voucher_file_name,
    })
  }

  for (const history of Object.values(histories)) {
    history.payments = history.payments.map(p => {
      const meta = metaByPaymentId.get(p.id)
      return meta ? { ...p, ...meta } : p
    })
  }
}

export async function getCxpPaymentVoucherSignedUrl(
  voucherPath: string,
): Promise<{ url: string } | { error: string }> {
  try {
    await verifyCxpCayloUserAccess()
    const cleanPath = String(voucherPath ?? '').trim()
    if (!cleanPath.startsWith(`${CAYLO}/payment-vouchers/`) || cleanPath.includes('..')) {
      return { error: 'Ruta de comprobante no autorizada.' }
    }
    const { data, error } = await storageAdminClient()
      .storage.from(SERVICE_DOCUMENT_BUCKET)
      .createSignedUrl(cleanPath, 300)
    if (error || !data?.signedUrl) {
      return { error: 'No se pudo generar el enlace del comprobante.' }
    }
    return { url: data.signedUrl }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo abrir el comprobante.',
    }
  }
}

async function verifyCxpCayloUserAccess() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user || (await getActiveCompanyId(user)) !== CAYLO) {
    throw new Error('Seleccione Caylo y acceda con un usuario autorizado.')
  }

  const { error } = await supabase
    .schema('integraciones')
    .rpc('get_bsale_third_party_document_signed_links', {
      p_company_id: CAYLO,
      p_bsale_document_id: -1,
    })

  if (error) {
    throw new Error(
      extractSafeRpcError(
        error,
        'No tiene acceso autorizado a Cuentas por Pagar de Caylo.',
      ),
    )
  }

  return supabase
}

/**
 * Contrato de lectura focalizado para refrescar un gasto directo afectado:
 * consulta solo `cxp_invoice_detail`, `cxp_invoice_payments` y programaciones de la
 * obligación indicada, y reutiliza el constructor financiero existente.
 */
export async function getCxpDirectExpenseInboxEntry(invoiceId: string): Promise<
  | {
      ok: true
      data: {
        entry: ReconciledInvoiceEntry
        overlay: InvoiceFinancialStatusOverlay
      }
    }
  | { ok: false; error: string }
> {
  if (!isUuid(invoiceId)) {
    return { ok: false, error: 'Identificador de gasto directo inválido.' }
  }
  try {
    const db = await authorizedClient()
    const { data: detailData, error: detailError } = await db.rpc(
      'cxp_invoice_detail',
      { p_invoice_id: invoiceId },
    )
    if (detailError || !detailData || typeof detailData !== 'object') {
      return {
        ok: false,
        error: extractSafeRpcError(
          detailError ?? {},
          'No se pudo leer el gasto directo o no tiene acceso.',
        ),
      }
    }
    const built = buildDirectExpenseRowFromInvoiceDetail(
      detailData as unknown as DirectExpenseInvoiceDetailContract,
    )
    if (!built) {
      return {
        ok: false,
        error: 'La obligación indicada no corresponde a un gasto directo.',
      }
    }
    const paymentsResult = await fetchInvoicePayments(db, invoiceId)
    if (!paymentsResult.ok) {
      return { ok: false, error: paymentsResult.error }
    }

    let paymentSchedules: PaymentScheduleInput[] = []
    try {
      const { data: scheduleRows, error: scheduleError } = await db.rpc(
        'cxp_payment_schedules',
      )
      if (!scheduleError && Array.isArray(scheduleRows)) {
        paymentSchedules = (scheduleRows as PaymentScheduleInput[]).filter(
          schedule =>
            schedule.company_id === CAYLO &&
            schedule.invoice_id === invoiceId,
        )
      }
    } catch {
      paymentSchedules = []
    }

    const { entry, overlay } = buildDirectExpenseReconciliationItem({
      row: built.row,
      supplierName: built.supplierName,
      paymentsHistory: paymentsResult.data,
      paymentSchedules,
    })
    return { ok: true, data: { entry, overlay } }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo leer el gasto directo.',
    }
  }
}

/**
 * Obtiene el resultado del motor de conciliación de lectura entre el espejo Bsale
 * (`integraciones.bsale_third_party_documents`) y las recepciones de Bodega de Caylo,
 * enriquecido con vencimientos disponibles, saldos acreditados y bloqueos de pago
 * desde las fuentes existentes de Cuentas por Pagar y Adquisiciones.
 *
 * Verifica permisos de Cuentas por Pagar Caylo antes de consultar y nunca expone
 * `service_role`, `raw_json` ni enlaces firmados (`url_pdf` / `url_xml`) en la respuesta masiva.
 */
export async function getCxpBsaleBodegaReconciliation(): Promise<
  | {
      ok: true
      data: BsaleBodegaReconciliationReport
      financialByKey: Record<string, InvoiceFinancialStatusOverlay>
      financialCounts: BsaleFinancialSummaryCounts
      syncStatus: CxpBsaleSyncStatusSummary
    }
  | { ok: false; error: string }
> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const admin = storageAdminClient()

    const [
      report,
      cxpCandidates,
      cxpSummaries,
      cxpDueDates,
      posRes,
      suppliersRes,
      historicalPaidExcelMatches,
      historicalPendingExcelMatches,
      thirdPartyAdjustmentLinks,
      paymentSchedules,
      monetaryToleranceClp,
      syncStatus,
    ] = await Promise.all([
      fetchAndReconcileBsaleBodegaForCaylo(admin),
      getReceiptInvoiceCandidates().catch(() => []),
      getInvoiceSummaries().catch(() => []),
      getReceiptInvoiceDueDates().catch(() => []),
      admin
        .schema('adquisiciones')
        .from('purchase_orders')
        .select('id, correlative, payment_terms')
        .eq('company_id', CAYLO),
      admin
        .schema('adquisiciones')
        .from('suppliers')
        .select('id, business_name, fantasy_name, rut, rut_normalized, payment_terms, credit_days'),
      fetchHistoricalPaidExcelExactMatchesForCaylo(supabase),
      fetchHistoricalPendingExcelExactMatchesForCaylo(supabase),
      fetchThirdPartyAdjustmentLinksForCaylo(supabase),
      fetchPaymentSchedulesForCaylo(supabase),
      fetchAutoRecognitionToleranceForCaylo(supabase),
      getCxpBsaleSyncStatus(admin).catch(
        (): CxpBsaleSyncStatusSummary => ({
          lastSuccessfulSyncAt: null,
          activeStatus: null,
          lastErrorMessage: null,
          lastErrorAt: null,
          isStaleOver2Hours: true,
        }),
      ),
    ])

    const candidateInvoiceIds = new Set(
      cxpCandidates
        .map(c => c.invoice_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    )

    const incorporatedInvoiceIds = cxpSummaries.map(s => s.id)
    const orphanSummaryIds = incorporatedInvoiceIds.filter(
      id => !candidateInvoiceIds.has(id),
    )

    const cxpPaymentsByInvoiceId: Record<string, InvoicePaymentsHistory> = {}
    const enrichedSummaries = [...cxpSummaries]
    const directExpenseRows: DirectExpenseInvoiceRow[] = []

    if (incorporatedInvoiceIds.length > 0) {
      const [paymentResults, detailResults] = await Promise.all([
        Promise.all(
          incorporatedInvoiceIds.map(async invoiceId => {
            const res = await getInvoicePayments(invoiceId)
            return { invoiceId, res }
          }),
        ),
        Promise.all(
          orphanSummaryIds.map(async invoiceId => {
            const res = await getInvoiceValidationDetail(invoiceId)
            return { invoiceId, res }
          }),
        ),
      ])

      for (const item of paymentResults) {
        if (item.res.ok) {
          cxpPaymentsByInvoiceId[item.invoiceId] = item.res.data
        }
      }

      const detailByInvoiceId = new Map<
        string,
        { issuer_rut: string; document_type: string; document_folio: string }
      >()
      for (const item of detailResults) {
        if (item.res.ok && item.res.data?.invoice) {
          detailByInvoiceId.set(item.invoiceId, {
            issuer_rut: item.res.data.invoice.issuer_rut,
            document_type: item.res.data.invoice.document_type,
            document_folio: item.res.data.invoice.document_folio,
          })
          const directExpense = buildDirectExpenseRowFromInvoiceDetail(
            item.res.data as unknown as DirectExpenseInvoiceDetailContract,
          )
          if (directExpense) {
            directExpenseRows.push(directExpense.row)
          }
        }
      }

      for (let i = 0; i < enrichedSummaries.length; i++) {
        const meta = detailByInvoiceId.get(enrichedSummaries[i].id)
        if (meta) {
          enrichedSummaries[i] = {
            ...enrichedSummaries[i],
            issuer_rut: meta.issuer_rut,
            document_type: meta.document_type,
            document_folio: meta.document_folio,
          }
        }
      }
      await enrichPaymentHistoriesWithBatchMeta(admin, cxpPaymentsByInvoiceId)
    }

    const financialView = buildBsaleBodegaFinancialReconciliationView({
      report,
      cxpCandidates,
      cxpSummaries: enrichedSummaries,
      cxpDueDates,
      cxpPaymentsByInvoiceId,
      historicalPaidExcelMatches,
      historicalPendingExcelMatches,
      thirdPartyAdjustmentLinks,
      paymentSchedules,
      monetaryToleranceClp,
      purchaseOrders: (posRes.data ?? []) as PurchaseOrderPaymentTermsInput[],
      suppliers: (suppliersRes.data ?? []) as SupplierCreditTermsInput[],
    })

    // Incorporar gastos directos usando el contrato de lectura vigente (cxp_invoice_detail)
    // ya consultado para las obligaciones no vinculadas a candidatos de recepción.
    if (directExpenseRows.length > 0) {
      const supplierNameById = new Map<string, string>()
      for (const s of (suppliersRes.data ?? []) as Array<{
        id: string
        business_name?: string | null
      }>) {
        if (s.id && s.business_name) supplierNameById.set(s.id, s.business_name)
      }

      const missingPaymentIds = directExpenseRows
        .map(r => r.id as string)
        .filter(id => !cxpPaymentsByInvoiceId[id])
      if (missingPaymentIds.length > 0) {
        const extraPayments = await Promise.all(
          missingPaymentIds.map(async invoiceId => ({
            invoiceId,
            res: await getInvoicePayments(invoiceId),
          })),
        )
        const extraMap: Record<string, InvoicePaymentsHistory> = {}
        for (const item of extraPayments) {
          if (item.res.ok) {
            extraMap[item.invoiceId] = item.res.data
            cxpPaymentsByInvoiceId[item.invoiceId] = item.res.data
          }
        }
        await enrichPaymentHistoriesWithBatchMeta(admin, extraMap)
      }

      const alreadyRenderedInvoiceIds = new Set(
        Object.values(financialView.financialByKey)
          .map(f => f.cxpInvoiceId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      )

      const schedulesByInvoiceId = new Map<string, PaymentScheduleInput[]>()
      for (const sched of paymentSchedules) {
        if (sched.invoice_id) {
          const list = schedulesByInvoiceId.get(sched.invoice_id) ?? []
          list.push(sched)
          schedulesByInvoiceId.set(sched.invoice_id, list)
        }
      }

      for (const raw of directExpenseRows as DirectExpenseInvoiceRow[]) {
        if (alreadyRenderedInvoiceIds.has(raw.id)) {
          continue
        }
        const { entry, overlay } = buildDirectExpenseReconciliationItem({
          row: raw,
          supplierName: raw.supplier_id
            ? supplierNameById.get(raw.supplier_id) ?? null
            : null,
          paymentsHistory: cxpPaymentsByInvoiceId[raw.id],
          paymentSchedules: schedulesByInvoiceId.get(raw.id) ?? [],
        })
        report.entries.push(entry)
        financialView.financialByKey[entry.reconciliationKey] = overlay
        applyDirectExpenseToCounts(financialView.financialCounts, overlay)
      }
    }

    return {
      ok: true,
      data: report,
      financialByKey: financialView.financialByKey,
      financialCounts: financialView.financialCounts,
      syncStatus,
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo cargar la conciliación de facturas Bsale con Bodega.',
    }
  }
}

/**
 * Resuelve de forma controlada y unitaria el enlace firmado al PDF de Bsale para un
 * documento tributario específico, respetando `cuentas_por_pagar.can_access(CAYLO)`.
 */
export async function getCxpBsaleDocumentSignedUrl(
  bsaleDocumentId: number,
): Promise<ReceiptDocumentSignedLink | { error: string }> {
  if (
    typeof bsaleDocumentId !== 'number' ||
    !Number.isSafeInteger(bsaleDocumentId) ||
    bsaleDocumentId <= 0
  ) {
    return { error: 'Identificador de documento Bsale inválido.' }
  }

  try {
    const supabase = await verifyCxpCayloUserAccess()
    const { data, error } = await supabase
      .schema('integraciones')
      .rpc('get_bsale_third_party_document_signed_links', {
        p_company_id: CAYLO,
        p_bsale_document_id: bsaleDocumentId,
      })

    if (error) {
      return {
        error: extractSafeRpcError(
          error,
          'No se pudo obtener el enlace del documento tributario desde Bsale.',
        ),
      }
    }

    const payload = (data ?? null) as {
      bsale_document_id?: number
      code_sii?: string
      document_folio?: string
      url_pdf?: string | null
    } | null

    if (!payload) {
      return { error: 'Documento tributario no encontrado en el espejo de Caylo.' }
    }

    const urlPdf = typeof payload.url_pdf === 'string' ? payload.url_pdf.trim() : ''
    if (!urlPdf) {
      return { error: 'Este documento no cuenta con un PDF disponible en Bsale.' }
    }

    const codeSii = payload.code_sii || 'DTE'
    const folio = payload.document_folio || String(bsaleDocumentId)
    return {
      signedUrl: urlPdf,
      downloadUrl: urlPdf,
      fileName: `Bsale-DTE-${codeSii}-${folio}.pdf`,
      mimeType: 'application/pdf',
      expiresIn: 300,
    }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo consultar el PDF de Bsale.',
    }
  }
}

/**
 * Lista los documentos adjuntos en Bodega (`logistica.receipt_documents`) para un conjunto
 * de recepciones vinculadas, sin revelar rutas de almacenamiento (`storage_path`).
 */
export async function getCxpWarehouseReceiptDocuments(
  receiptIds: string[],
): Promise<{ documents: InboxDocument[] } | { error: string }> {
  if (
    !Array.isArray(receiptIds) ||
    receiptIds.length === 0 ||
    receiptIds.length > 25 ||
    receiptIds.some(id => !isUuid(id))
  ) {
    return { error: 'Identificadores de recepción inválidos.' }
  }

  try {
    await verifyCxpCayloUserAccess()
    const uniqueIds = Array.from(new Set(receiptIds))
    const admin = storageAdminClient()
    const { data, error } = await admin
      .schema('logistica')
      .from('receipt_documents')
      .select('id, receipt_id, document_type, document_number, file_name, mime_type, storage_bucket, storage_path')
      .eq('company_id', CAYLO)
      .in('receipt_id', uniqueIds)
      .order('created_at', { ascending: true })

    if (error) {
      return { error: 'No se pudieron consultar los respaldos de recepción en Bodega.' }
    }

    const documents: InboxDocument[] = []
    for (const row of (data ?? []) as Array<{
      id: string
      receipt_id: string
      document_type: string | null
      document_number: string | null
      file_name: string | null
      mime_type: string | null
      storage_bucket: string | null
      storage_path: string | null
    }>) {
      const storageBucket = row.storage_bucket || RECEIPT_DOCUMENT_BUCKET
      const storagePath = row.storage_path || ''
      const mimeType = storagePath
        ? inboxDocumentMimeType(
            {
              file_name: row.file_name,
              mime_type: row.mime_type,
              storage_bucket: storageBucket,
              storage_path: storagePath,
            },
            CAYLO,
          )
        : null
      const hasFile = Boolean(mimeType)
      documents.push({
        id: row.id,
        document_number: row.document_number
          ? `${row.document_type || 'DOC'} ${row.document_number}`
          : row.document_type || 'Respaldo Bodega',
        file_name: row.file_name,
        mime_type: mimeType ?? row.mime_type,
        has_file: hasFile,
      })
    }

    return { documents }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'No se pudieron consultar los respaldos de recepción.',
    }
  }
}

/**
 * Genera un enlace temporal firmado (300 s) para visualizar un respaldo de recepción
 * de Bodega (`logistica.receipt_documents`), verificando permisos de Cuentas por Pagar Caylo.
 */
export async function getCxpWarehouseReceiptDocumentSignedUrl(
  receiptIds: string[],
  documentId: string,
): Promise<ReceiptDocumentSignedLink | { error: string }> {
  if (
    !Array.isArray(receiptIds) ||
    receiptIds.length === 0 ||
    receiptIds.length > 25 ||
    receiptIds.some(id => !isUuid(id)) ||
    !isUuid(documentId)
  ) {
    return { error: 'Identificador de recepción o respaldo inválido.' }
  }

  try {
    await verifyCxpCayloUserAccess()
    const uniqueIds = Array.from(new Set(receiptIds))
    const admin = storageAdminClient()
    const { data, error } = await admin
      .schema('logistica')
      .from('receipt_documents')
      .select('id, receipt_id, document_number, file_name, mime_type, storage_bucket, storage_path')
      .eq('company_id', CAYLO)
      .in('receipt_id', uniqueIds)
      .eq('id', documentId)
      .maybeSingle()

    if (error || !data) {
      return { error: 'Respaldo de recepción no encontrado o no vinculado.' }
    }

    const storageBucket = (data.storage_bucket as string | null) || RECEIPT_DOCUMENT_BUCKET
    const storagePath = (data.storage_path as string | null) || ''
    if (!storagePath) {
      return { error: 'Este respaldo no tiene un archivo adjunto disponible.' }
    }

    const mimeType = inboxDocumentMimeType(
      {
        file_name: (data.file_name as string | null) ?? null,
        mime_type: (data.mime_type as string | null) ?? null,
        storage_bucket: storageBucket,
        storage_path: storagePath,
      },
      CAYLO,
    )
    if (!mimeType) {
      return { error: 'Ruta o tipo de archivo no permitido para previsualización.' }
    }

    const storage = admin.storage.from(storageBucket)
    const expiresIn = 300
    const [
      { data: preview, error: previewError },
      { data: download, error: downloadError },
    ] = await Promise.all([
      storage.createSignedUrl(storagePath, expiresIn),
      storage.createSignedUrl(storagePath, expiresIn, {
        download: (data.file_name as string | null) || true,
      }),
    ])

    if (previewError || downloadError || !preview?.signedUrl || !download?.signedUrl) {
      return { error: 'No se pudo generar el enlace temporal del respaldo de Bodega.' }
    }

    return {
      signedUrl: preview.signedUrl,
      downloadUrl: download.signedUrl,
      fileName: (data.file_name as string | null) || `recepcion-${data.id}`,
      mimeType,
      expiresIn,
    }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo obtener el respaldo de Bodega.',
    }
  }
}

export async function getCxpBsaleSyncStatusAction(): Promise<
  | { ok: true; syncStatus: CxpBsaleSyncStatusSummary }
  | { ok: false; error: string }
> {
  try {
    await verifyCxpCayloUserAccess()
    const admin = storageAdminClient()
    const syncStatus = await getCxpBsaleSyncStatus(admin)
    return { ok: true, syncStatus }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo consultar el estado de sincronización Bsale.',
    }
  }
}

export async function syncCxpBsaleThirdPartyDocumentsAction(): Promise<
  | {
      ok: true
      enqueueStatus: string
      syncStatus: CxpBsaleSyncStatusSummary
    }
  | { ok: false; error: string }
> {
  try {
    const supabase = await verifyCxpCayloUserAccess()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return { ok: false, error: 'Sesión no válida.' }
    }

    const manager = ensureBsaleSyncQueueRuntimeRegistered()
    const enqueueRes = await enqueueManualCxpThirdPartySync({
      manager,
      userId: user.id,
    })

    const admin = storageAdminClient()
    const syncStatus = await getCxpBsaleSyncStatus(admin)

    return {
      ok: true,
      enqueueStatus: enqueueRes.status,
      syncStatus,
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo encolar la sincronización de Bsale.',
    }
  }
}

export async function recognizeManualDebts(
  bsaleDocumentIds: number[],
): Promise<
  | {
      ok: true
      data: {
        recognized_count: number
        already_recognized_count: number
        total_processed: number
        invoice_ids: string[]
      }
    }
  | { ok: false; error: string }
> {
  if (!Array.isArray(bsaleDocumentIds) || bsaleDocumentIds.length === 0) {
    return { ok: false, error: 'Seleccione al menos una factura para reconocer.' }
  }
  const uniqueIds = Array.from(
    new Set(
      bsaleDocumentIds.filter(
        id => typeof id === 'number' && Number.isInteger(id) && id > 0,
      ),
    ),
  )
  if (uniqueIds.length === 0) {
    return { ok: false, error: 'Las facturas seleccionadas no poseen documento Bsale válido.' }
  }
  if (uniqueIds.length > 100) {
    return { ok: false, error: 'Puede reconocer como máximo 100 facturas por operación.' }
  }
  try {
    const db = await authorizedClient()
    const { data, error } = await db.rpc('cxp_recognize_manual_obligations', {
      p_bsale_document_ids: uniqueIds,
    })
    if (error || !data) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error ?? {},
          'No se pudo reconocer la deuda seleccionada.',
        ),
      }
    }
    revalidatePath('/dashboard/cuentas-por-pagar')
    return {
      ok: true,
      data: {
        recognized_count: Number(data.recognized_count ?? 0),
        already_recognized_count: Number(data.already_recognized_count ?? 0),
        total_processed: Number(data.total_processed ?? uniqueIds.length),
        invoice_ids: Array.isArray(data.invoice_ids)
          ? (data.invoice_ids as string[])
          : [],
      },
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'No se pudo reconocer la deuda seleccionada.',
    }
  }
}
