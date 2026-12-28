'use server'

import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { BsaleApiError, bsaleFetchAllForCompany, bsaleFetchResourceForCompany } from '@/lib/bsale/client'
import { bsaleWriteForCompany } from '@/lib/bsale/write-client'
import {
  chileDateToBsaleEpoch,
  chileToday,
  formatBsaleRejection,
} from '@/lib/integraciones/invoice-emission-contract'
import {
  mapBsaleDocument,
  mapBsaleDocumentDetails,
  type BsaleDocumentPayload,
} from '@/lib/integraciones/bsale-document-hydration'
import {
  mapCreditNoteReturnDetailPayload,
  mapCreditNoteReturnPayload,
  upsertCreditNoteReturn,
  upsertCreditNoteReturnDetails,
  type BsaleCreditNoteReturnDetailPayload,
  type BsaleCreditNoteReturnPayload,
} from '@/lib/integraciones/bsale-historical-cogs'
import { requirePreparationV2Access, type PreparationV2Access } from './sales-order-preparation-v2'

const CREDIT_NOTE_DOCUMENT_TYPE_ID = 2
const INVOICE_DOCUMENT_TYPE_ID = 5
const NC_CONFIRMATION_TIMEOUT_MS = 20_000

export type EmitSalesOrderCreditNoteV2Input = {
  cardId: string
  motive: string
  returnStock: boolean
}

export type EmitSalesOrderCreditNoteV2Status =
  | 'CONFIRMED'
  | 'FAILED_RETRYABLE'
  | 'UNKNOWN'
  | 'RECONCILIATION_REQUIRED'
  | 'PREVALIDATION_FAILED'
  | 'ALREADY_CANCELLED'
  | 'IN_PROGRESS'
  | 'UNAUTHORIZED'
  | 'ERROR'

export type EmitSalesOrderCreditNoteV2Result = {
  ok: boolean
  status: EmitSalesOrderCreditNoteV2Status
  error: string | null
  cardId: string
  attemptId: string | null
  invoiceBsaleId: number | null
  invoiceNumber: string | null
  creditNoteId: number | null
  creditNoteNumber: string | null
  returnId: number | null
  pdfUrl: string | null
  publicViewUrl: string | null
  xmlUrl: string | null
}

type CardRow = {
  id: string
  company_id: string
  status: string
  current_bsale_nv_id: number | null
  bsale_nv_id: number | null
  canonical_bsale_token: string | null
  bsale_nv_folio: string | null
}

type InvoiceAttemptRow = {
  id: string
  status: string
  sales_id: string | null
  fingerprint: string | null
  bsale_invoice_id: number | null
  bsale_invoice_number: string | null
  current_bsale_nv_id: number | null
  nv_snapshot: Record<string, unknown> | null
  detail_snapshots: unknown
}

type InvoiceDetailLine = {
  id: number
  quantity: number
  relatedDetailId: number
  variantId: number | null
  netAmount: number
  totalAmount: number
}

function textOrNull(value: unknown): string | null {
  if (typeof value === 'string') {
    const text = value.trim()
    return text.length > 0 ? text : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'bigint') return value.toString()
  return null
}

function positiveIntOrNull(value: unknown): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function finiteNumberOrNull(value: unknown): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function relationId(value: unknown): number | null {
  if (isRecord(value)) {
    const direct = positiveIntOrNull(value.id)
    if (direct != null) return direct
    const href = textOrNull(value.href)
    const match = href?.match(/\/(\d+)(?:\.json)?$/)
    return match ? positiveIntOrNull(match[1]) : null
  }
  return positiveIntOrNull(value)
}

function extractRelationItems(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter(isRecord)
  if (isRecord(value) && Array.isArray(value.items)) return value.items.filter(isRecord)
  return []
}

function epochToDateOnly(value: unknown): string | null {
  const epoch = finiteNumberOrNull(value)
  if (epoch == null || epoch <= 0) return null
  const date = new Date(epoch * 1000)
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
}

function baseResult(
  cardId: string,
  status: EmitSalesOrderCreditNoteV2Status,
  error: string | null,
  extra: Partial<EmitSalesOrderCreditNoteV2Result> = {},
): EmitSalesOrderCreditNoteV2Result {
  return {
    ok: status === 'CONFIRMED',
    status,
    error,
    cardId,
    attemptId: null,
    invoiceBsaleId: null,
    invoiceNumber: null,
    creditNoteId: null,
    creditNoteNumber: null,
    returnId: null,
    pdfUrl: null,
    publicViewUrl: null,
    xmlUrl: null,
    ...extra,
  }
}

function formatBsaleError(error: unknown): string {
  if (error instanceof BsaleApiError) {
    return formatBsaleRejection({ status: error.status, message: error.message, body: error.body })
  }
  if (error instanceof Error) {
    return `BSALE_REJECTED|message=${error.message}`
  }
  return 'BSALE_REJECTED|message=UNKNOWN_ERROR'
}

function isDefinitiveClientRejection(error: unknown): boolean {
  if (!(error instanceof BsaleApiError)) return false
  const status = Number(error.status)
  return Number.isFinite(status) && status >= 400 && status < 500 && status !== 408
}

async function updateCreditNoteAttempt(
  admin: ReturnType<typeof createAdminClient>,
  attemptId: string,
  companyId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await admin
    .schema('logistica')
    .from('sales_order_credit_note_attempts')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', attemptId)
    .eq('company_id', companyId)
  if (error) {
    console.error('[emitSalesOrderCreditNoteV2] attempt update error:', error)
  }
}

function buildClientPayload(client: Record<string, unknown>): Record<string, string> | null {
  const payload: Record<string, string> = {}
  const fields: Array<[string, string]> = [
    ['code', 'code'],
    ['company', 'company'],
    ['firstName', 'firstName'],
    ['lastName', 'lastName'],
    ['email', 'email'],
    ['address', 'address'],
    ['city', 'city'],
    ['municipality', 'municipality'],
    ['activity', 'activity'],
  ]
  for (const [target, source] of fields) {
    const value = textOrNull(client[source])
    if (value) payload[target] = value
  }
  if (!payload.company) {
    const names = [payload.firstName, payload.lastName].filter(Boolean).join(' ').trim()
    if (names) payload.company = names
  }
  const required = ['code', 'company', 'address', 'city', 'municipality', 'activity']
  if (required.some(key => !payload[key])) return null
  return payload
}

async function upsertCreditNoteReferences(params: {
  admin: ReturnType<typeof createAdminClient>
  companyId: string
  creditNoteId: number
  returnId: number
  invoiceId: number
  invoiceNumber: string
  motive: string
  referenceDate: string
  apiReferences: Array<Record<string, unknown>>
}): Promise<void> {
  const { admin, companyId, creditNoteId, returnId, invoiceId, invoiceNumber, motive, referenceDate, apiReferences } = params
  const nowIso = new Date().toISOString()

  if (apiReferences.length === 1) {
    const reference = apiReferences[0]
    const refId = positiveIntOrNull(reference.id) ?? 1
    const rows = [{
      company_id: companyId,
      bsale_id: refId,
      source_key: `CREDIT_NOTE:${creditNoteId}:${refId}`,
      bsale_document_id: creditNoteId,
      line_number: 1,
      referenced_document_id: positiveIntOrNull(reference.referenceDocumentId ?? reference.referenced_document_id) ?? invoiceId,
      referenced_document_number: textOrNull(reference.number ?? reference.referencedDocumentNumber) ?? invoiceNumber,
      referenced_document_type_id: positiveIntOrNull(reference.referenceDocumentTypeId ?? reference.referenced_document_type_id) ?? INVOICE_DOCUMENT_TYPE_ID,
      referenced_document_type: textOrNull(reference.referenced_document_type) ?? '33',
      reference_code: textOrNull(reference.referenceCode ?? reference.reference_code) ?? '1',
      reference_reason: textOrNull(reference.reason ?? reference.referenceReason) ?? motive,
      reference_date: epochToDateOnly(reference.referenceDate) ?? referenceDate,
      raw_json: reference,
      synced_at: nowIso,
      updated_at: nowIso,
    }]
    const { error } = await admin
      .schema('integraciones')
      .from('bsale_document_references')
      .upsert(rows, { onConflict: 'company_id,source_key', ignoreDuplicates: false })
    if (error) throw new Error(`No se pudieron guardar las referencias de la NC: ${error.message}`)
    return
  }

  const sourceKey = `PREPARATION_V2_NC:${creditNoteId}:${returnId}`
  const { error } = await admin
    .schema('integraciones')
    .from('bsale_document_references')
    .upsert({
      company_id: companyId,
      bsale_id: null,
      source_key: sourceKey,
      bsale_document_id: creditNoteId,
      line_number: 1,
      referenced_document_id: invoiceId,
      referenced_document_number: invoiceNumber,
      referenced_document_type_id: INVOICE_DOCUMENT_TYPE_ID,
      referenced_document_type: '33',
      reference_code: '1',
      reference_reason: motive,
      reference_date: referenceDate,
      raw_json: {
        source: 'PREPARATION_V2_RETURN',
        return_id: returnId,
        credit_note_id: creditNoteId,
        reference_document_id: invoiceId,
        reference_code: '1',
        reason: motive,
      },
      synced_at: nowIso,
      updated_at: nowIso,
    }, { onConflict: 'company_id,source_key', ignoreDuplicates: false })
  if (error) throw new Error(`No se pudo guardar la referencia NC → factura: ${error.message}`)
}

export async function emitSalesOrderCreditNoteV2(
  input: EmitSalesOrderCreditNoteV2Input,
): Promise<EmitSalesOrderCreditNoteV2Result> {
  const cardId = typeof input?.cardId === 'string' ? input.cardId.trim() : ''
  const motive = typeof input?.motive === 'string' ? input.motive.replace(/\s+/g, ' ').trim() : ''
  const returnStock = input?.returnStock

  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return baseResult(cardId, 'UNAUTHORIZED', error instanceof Error ? error.message : 'No autorizado')
  }
  if (access.isOperatorBodega || !access.canManagePreparation) {
    return baseResult(cardId, 'UNAUTHORIZED', 'No autorizado para emitir Notas de Crédito.')
  }
  if (!cardId) {
    return baseResult(cardId, 'PREVALIDATION_FAILED', 'Tarjeta inválida.')
  }
  if (!motive) {
    return baseResult(cardId, 'PREVALIDATION_FAILED', 'El motivo de anulación es obligatorio.')
  }
  if (motive.length > 200) {
    return baseResult(cardId, 'PREVALIDATION_FAILED', 'El motivo de anulación no puede superar 200 caracteres.')
  }
  if (typeof returnStock !== 'boolean') {
    return baseResult(cardId, 'PREVALIDATION_FAILED', 'Debes elegir explícitamente si la Nota de Crédito devuelve stock o no.')
  }

  try {
    const admin = createAdminClient()
    const { data: cardData, error: cardError } = await admin
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .select('id, company_id, status, current_bsale_nv_id, bsale_nv_id, canonical_bsale_token, bsale_nv_folio')
      .eq('id', cardId)
      .maybeSingle()
    if (cardError || !cardData) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', cardError?.message ?? 'Tarjeta no encontrada.')
    }
    const card = cardData as CardRow
    if (access.companyId && card.company_id !== access.companyId) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'Tarjeta no disponible.')
    }
    if (card.status !== 'INVOICED_READY_FOR_ROUTE') {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'La tarjeta debe estar en estado Facturado para emitir una Nota de Crédito.')
    }

    const { data: invoiceAttemptData, error: invoiceAttemptError } = await admin
      .schema('logistica')
      .from('sales_order_invoice_attempts')
      .select('id, status, sales_id, fingerprint, bsale_invoice_id, bsale_invoice_number, current_bsale_nv_id, nv_snapshot, detail_snapshots')
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('status', 'CONFIRMED')
      .not('bsale_invoice_id', 'is', null)
      .order('confirmed_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (invoiceAttemptError || !invoiceAttemptData) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', invoiceAttemptError?.message ?? 'No se encontró un intento de facturación CONFIRMED para la tarjeta.')
    }
    const invoiceAttempt = invoiceAttemptData as InvoiceAttemptRow
    const invoiceId = positiveIntOrNull(invoiceAttempt.bsale_invoice_id)
    const invoiceNumber = textOrNull(invoiceAttempt.bsale_invoice_number)
    if (invoiceId == null || !invoiceNumber) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'El intento de facturación confirmado no tiene factura Bsale válida.')
    }

    const base = {
      invoiceBsaleId: invoiceId,
      invoiceNumber,
    }

    // Equivalente al JOIN route_guide_items ↔ route_guides: bloquea NC si la factura
    // pertenece a una guía activa (DRAFT/DISPATCHED) con ítem VALID, por ID o folio legado.
    const [{ data: guideItemsById, error: guideItemsByIdError }, { data: guideItemsByNumber, error: guideItemsByNumberError }] = await Promise.all([
      admin
        .schema('logistica')
        .from('route_guide_items')
        .select('route_guide_id')
        .eq('company_id', card.company_id)
        .eq('validation_status', 'VALID')
        .eq('invoice_bsale_id', invoiceId)
        .limit(20),
      admin
        .schema('logistica')
        .from('route_guide_items')
        .select('route_guide_id')
        .eq('company_id', card.company_id)
        .eq('validation_status', 'VALID')
        .is('invoice_bsale_id', null)
        .eq('invoice_number', invoiceNumber)
        .limit(20),
    ])
    if (guideItemsByIdError || guideItemsByNumberError) {
      return baseResult(
        cardId,
        'PREVALIDATION_FAILED',
        `No se pudo verificar si la factura está en una Guía de Ruta activa: ${guideItemsByIdError?.message ?? guideItemsByNumberError?.message ?? 'error desconocido'}`,
        base,
      )
    }
    const activeGuideCandidateIds = [...new Set(
      [...(guideItemsById ?? []), ...(guideItemsByNumber ?? [])]
        .map(row => String((row as { route_guide_id?: unknown }).route_guide_id ?? ''))
        .filter(Boolean),
    )]
    if (activeGuideCandidateIds.length > 0) {
      const { data: activeGuides, error: activeGuidesError } = await admin
        .schema('logistica')
        .from('route_guides')
        .select('id, guide_number, status')
        .eq('company_id', card.company_id)
        .in('id', activeGuideCandidateIds)
        .in('status', ['DRAFT', 'DISPATCHED'])
        .order('guide_number', { ascending: false })
        .limit(1)
      if (activeGuidesError) {
        return baseResult(cardId, 'PREVALIDATION_FAILED', `No se pudo verificar la Guía de Ruta activa de la factura: ${activeGuidesError.message}`, base)
      }
      const activeGuide = (activeGuides ?? [])[0] as { guide_number?: unknown; status?: unknown } | undefined
      if (activeGuide) {
        const guideNumber = textOrNull(activeGuide.guide_number) ?? 'sin folio'
        const guideStatus = textOrNull(activeGuide.status) ?? 'desconocido'
        return baseResult(
          cardId,
          'PREVALIDATION_FAILED',
          `No se puede emitir Nota de Crédito porque la factura está asignada a una Guía de Ruta activa (${guideNumber}/${guideStatus}). Retírala o anula la guía primero.`,
          base,
        )
      }
    }

    const { data: cancelledData, error: cancelledError } = await admin
      .schema('logistica')
      .rpc('invoice_fully_cancelled_by_credit_note', {
        p_company_id: card.company_id,
        p_invoice_id: invoiceId,
      })
    if (cancelledError) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', `No se pudo verificar si la factura ya está anulada: ${cancelledError.message}`, base)
    }
    if (cancelledData === true) {
      return baseResult(cardId, 'ALREADY_CANCELLED', 'La factura ya está anulada con Nota de Crédito.', base)
    }

    const { data: existingAttemptData, error: existingAttemptError } = await admin
      .schema('logistica')
      .from('sales_order_credit_note_attempts')
      .select('id, status, retry_count, bsale_return_id, bsale_credit_note_id, bsale_credit_note_number, last_error')
      .eq('company_id', card.company_id)
      .eq('invoice_bsale_id', invoiceId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (existingAttemptError) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', `No se pudo revisar el estado de Notas de Crédito: ${existingAttemptError.message}`, base)
    }
    const existingAttempt = existingAttemptData as {
      id: string
      status: string
      retry_count: number | null
      bsale_return_id: number | null
      bsale_credit_note_id: number | null
      bsale_credit_note_number: string | null
      last_error: string | null
    } | null
    if (existingAttempt) {
      if (existingAttempt.status === 'CONFIRMED') {
        return baseResult(cardId, 'ALREADY_CANCELLED', 'Ya existe una Nota de Crédito confirmada para esta factura.', {
          ...base,
          attemptId: existingAttempt.id,
          creditNoteId: positiveIntOrNull(existingAttempt.bsale_credit_note_id),
          creditNoteNumber: existingAttempt.bsale_credit_note_number,
          returnId: positiveIntOrNull(existingAttempt.bsale_return_id),
        })
      }
      if (existingAttempt.status === 'SUBMITTING') {
        return baseResult(cardId, 'IN_PROGRESS', 'Ya existe una emisión de Nota de Crédito en curso para esta factura.', {
          ...base,
          attemptId: existingAttempt.id,
        })
      }
      if (existingAttempt.status === 'UNKNOWN' || existingAttempt.status === 'RECONCILIATION_REQUIRED') {
        return baseResult(cardId, 'RECONCILIATION_REQUIRED', `Existe un intento de Nota de Crédito en estado ${existingAttempt.status}. No se reintentó automáticamente; requiere reconciliación.`, {
          ...base,
          attemptId: existingAttempt.id,
          creditNoteId: positiveIntOrNull(existingAttempt.bsale_credit_note_id),
          creditNoteNumber: existingAttempt.bsale_credit_note_number,
          returnId: positiveIntOrNull(existingAttempt.bsale_return_id),
        })
      }
    }

    const [existingReturnsResult, existingReferencesResult] = await Promise.all([
      admin
        .schema('integraciones')
        .from('bsale_credit_note_returns')
        .select('bsale_return_id')
        .eq('company_id', card.company_id)
        .eq('referenced_document_id', invoiceId)
        .limit(1),
      admin
        .schema('integraciones')
        .from('bsale_document_references')
        .select('id')
        .eq('company_id', card.company_id)
        .eq('referenced_document_id', invoiceId)
        .limit(1),
    ])
    if (existingReturnsResult.error || existingReferencesResult.error) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', existingReturnsResult.error?.message ?? existingReferencesResult.error?.message ?? 'No se pudo revisar Notas de Crédito existentes.', base)
    }
    if ((existingReturnsResult.data?.length ?? 0) > 0 || (existingReferencesResult.data?.length ?? 0) > 0) {
      return baseResult(cardId, 'ALREADY_CANCELLED', 'La factura ya tiene una Nota de Crédito o devolución asociada.', base)
    }

    let invoice: Record<string, unknown>
    try {
      invoice = await bsaleFetchResourceForCompany<Record<string, unknown>>({
        companyId: card.company_id,
        path: `/documents/${invoiceId}.json`,
        params: { expand: 'details,payments,references' },
        signal: AbortSignal.timeout(NC_CONFIRMATION_TIMEOUT_MS),
      })
    } catch (error) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', `No se pudo validar la factura viva en Bsale: ${formatBsaleError(error)}`, base)
    }

    const invoiceTypeId = relationId(invoice.document_type) ?? positiveIntOrNull(invoice.documentTypeId)
    const invoiceState = finiteNumberOrNull(invoice.state)
    const invoiceCancellationStatus = finiteNumberOrNull(invoice.cancellationStatus ?? 0)
    if (
      positiveIntOrNull(invoice.id) !== invoiceId
      || invoiceTypeId !== INVOICE_DOCUMENT_TYPE_ID
      || invoiceState !== 0
      || invoiceCancellationStatus !== 0
    ) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'La factura en Bsale no está viva (tipo 5, estado activo y sin anulación).', base)
    }
    if (textOrNull(invoice.number) !== invoiceNumber) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'El folio vivo de la factura no coincide con el intento confirmado.', base)
    }
    const expectedSalesId = textOrNull(invoiceAttempt.sales_id)
    if (expectedSalesId && textOrNull(invoice.salesId) !== expectedSalesId) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'El salesId vivo de la factura no coincide con el intento confirmado.', base)
    }

    const totals = isRecord(invoiceAttempt.nv_snapshot?.totals) ? invoiceAttempt.nv_snapshot.totals : null
    const expectedNet = finiteNumberOrNull(totals?.net)
    const expectedTax = finiteNumberOrNull(totals?.tax)
    const expectedTotal = finiteNumberOrNull(totals?.total)
    const liveNet = finiteNumberOrNull(invoice.netAmount)
    const liveTax = finiteNumberOrNull(invoice.taxAmount)
    const liveTotal = finiteNumberOrNull(invoice.totalAmount)
    if (
      expectedNet == null || expectedTax == null || expectedTotal == null
      || liveNet == null || liveTax == null || liveTotal == null
      || Math.abs(expectedNet - liveNet) > 0.01
      || Math.abs(expectedTax - liveTax) > 0.01
      || Math.abs(expectedTotal - liveTotal) > 0.01
    ) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'Los montos vivos de la factura no coinciden con el intento confirmado.', base)
    }

    const rawInvoiceDetails = extractRelationItems(invoice.details)
    if (rawInvoiceDetails.length === 0) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'La factura viva en Bsale no tiene líneas para anular.', base)
    }
    const invoiceDetails: InvoiceDetailLine[] = []
    for (const detail of rawInvoiceDetails) {
      const detailId = positiveIntOrNull(detail.id)
      const quantity = finiteNumberOrNull(detail.quantity)
      const relatedDetailId = positiveIntOrNull(detail.relatedDetailId)
      const variantId = relationId(detail.variant) ?? positiveIntOrNull(detail.variantId)
      const netAmount = finiteNumberOrNull(detail.netAmount) ?? 0
      const totalAmount = finiteNumberOrNull(detail.totalAmount) ?? 0
      if (detailId == null || quantity == null || quantity <= 0 || relatedDetailId == null) {
        return baseResult(cardId, 'PREVALIDATION_FAILED', 'La factura viva tiene una línea incompleta para anular.', base)
      }
      invoiceDetails.push({ id: detailId, quantity, relatedDetailId, variantId, netAmount, totalAmount })
    }

    const detailSnapshots = Array.isArray(invoiceAttempt.detail_snapshots)
      ? invoiceAttempt.detail_snapshots.filter(isRecord)
      : []
    if (detailSnapshots.length === 0) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'El intento confirmado no conserva el snapshot de líneas para validar la Nota de Crédito.', base)
    }
    const expectedByNvDetail = new Map<number, { quantity: number; variantId: number | null }>()
    for (const snapshot of detailSnapshots) {
      const detailId = positiveIntOrNull(snapshot.detail_id)
      const expectedQuantity = finiteNumberOrNull(snapshot.billable_quantity ?? snapshot.quantity)
      if (detailId == null || expectedQuantity == null || expectedQuantity <= 0) {
        return baseResult(cardId, 'PREVALIDATION_FAILED', 'El snapshot de facturación tiene una línea inválida para anular.', base)
      }
      expectedByNvDetail.set(detailId, {
        quantity: expectedQuantity,
        variantId: positiveIntOrNull(snapshot.variant_id),
      })
    }
    const groupedInvoiceQuantities = new Map<number, number>()
    for (const detail of invoiceDetails) {
      const expected = expectedByNvDetail.get(detail.relatedDetailId)
      if (!expected) {
        return baseResult(cardId, 'PREVALIDATION_FAILED', 'La factura viva contiene una línea que no corresponde a la NV facturada.', base)
      }
      if (expected.variantId != null && detail.variantId != null && expected.variantId !== detail.variantId) {
        return baseResult(cardId, 'PREVALIDATION_FAILED', 'La variante de la factura viva no coincide con la NV facturada.', base)
      }
      groupedInvoiceQuantities.set(
        detail.relatedDetailId,
        (groupedInvoiceQuantities.get(detail.relatedDetailId) ?? 0) + detail.quantity,
      )
    }
    if (groupedInvoiceQuantities.size !== expectedByNvDetail.size || [...expectedByNvDetail.entries()].some(([detailId, expected]) => (
      groupedInvoiceQuantities.get(detailId) !== expected.quantity
    ))) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'Las cantidades de la factura viva no coinciden exactamente con las líneas facturadas.', base)
    }

    const clientId = relationId(invoice.client) ?? positiveIntOrNull(invoice.clientId)
    if (clientId == null) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'La factura viva no tiene cliente válido para la Nota de Crédito.', base)
    }
    let client: Record<string, unknown>
    try {
      client = await bsaleFetchResourceForCompany<Record<string, unknown>>({
        companyId: card.company_id,
        path: `/clients/${clientId}.json`,
        signal: AbortSignal.timeout(NC_CONFIRMATION_TIMEOUT_MS),
      })
    } catch (error) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', `No se pudo leer el cliente de la factura en Bsale: ${formatBsaleError(error)}`, base)
    }
    if (positiveIntOrNull(client.id) !== clientId) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'El cliente devuelto por Bsale no coincide con el de la factura.', base)
    }
    const clientPayload = buildClientPayload(client)
    if (!clientPayload) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'La ficha del cliente en Bsale está incompleta para emitir la Nota de Crédito.', base)
    }

    const officeId = relationId(invoice.office) ?? positiveIntOrNull(invoice.officeId)
    if (officeId == null) {
      return baseResult(cardId, 'PREVALIDATION_FAILED', 'La factura viva no tiene oficina válida para la Nota de Crédito.', base)
    }

    const emissionDate = chileDateToBsaleEpoch(chileToday())
    const payload: Record<string, unknown> = {
      documentTypeId: CREDIT_NOTE_DOCUMENT_TYPE_ID,
      officeId,
      referenceDocumentId: invoiceId,
      emissionDate,
      expirationDate: emissionDate,
      motive,
      declareSii: 1,
      priceAdjustment: 0,
      editTexts: 0,
      type: 3,
      client: clientPayload,
      details: invoiceDetails.map(detail => ({
        documentDetailId: detail.id,
        quantity: detail.quantity,
        unitValue: 0,
        quantityDevStock: returnStock ? detail.quantity : 0,
      })),
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({
      company_id: card.company_id,
      card_id: card.id,
      invoice_attempt_id: invoiceAttempt.id,
      invoice_bsale_id: invoiceId,
      payload,
    })).digest('hex')
    const nowIso = new Date().toISOString()

    let creditNoteAttemptId: string
    if (existingAttempt?.status === 'FAILED_RETRYABLE') {
      const { data: updatedAttempt, error: updateError } = await admin
        .schema('logistica')
        .from('sales_order_credit_note_attempts')
        .update({
          fingerprint,
          status: 'SUBMITTING',
          payload_snapshot: payload,
          last_error: null,
          retry_count: Number(existingAttempt.retry_count ?? 0) + 1,
          submitted_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', existingAttempt.id)
        .eq('company_id', card.company_id)
        .eq('status', 'FAILED_RETRYABLE')
        .select('id')
        .maybeSingle()
      if (updateError || !updatedAttempt) {
        return baseResult(cardId, 'ERROR', updateError?.message ?? 'No se pudo preparar el reintento de Nota de Crédito.', base)
      }
      creditNoteAttemptId = String((updatedAttempt as { id: string }).id)
    } else {
      const { data: insertedAttempt, error: insertError } = await admin
        .schema('logistica')
        .from('sales_order_credit_note_attempts')
        .insert({
          company_id: card.company_id,
          card_id: card.id,
          invoice_attempt_id: invoiceAttempt.id,
          invoice_bsale_id: invoiceId,
          fingerprint,
          status: 'SUBMITTING',
          payload_snapshot: payload,
          retry_count: 0,
          submitted_at: nowIso,
          updated_at: nowIso,
        })
        .select('id')
        .single()
      if (insertError || !insertedAttempt) {
        if ((insertError as { code?: string } | null)?.code === '23505') {
          return baseResult(cardId, 'IN_PROGRESS', 'Ya existe otro intento activo de Nota de Crédito para esta factura.', base)
        }
        return baseResult(cardId, 'ERROR', insertError?.message ?? 'No se pudo registrar el intento de Nota de Crédito.', base)
      }
      creditNoteAttemptId = String((insertedAttempt as { id: string }).id)
    }

    const resultBase = { ...base, attemptId: creditNoteAttemptId }
    let postResponse: Record<string, unknown>
    try {
      postResponse = await bsaleWriteForCompany<Record<string, unknown>>({
        companyId: card.company_id,
        path: '/returns.json',
        body: payload,
        timeoutMs: NC_CONFIRMATION_TIMEOUT_MS,
      })
    } catch (error) {
      const rejection = formatBsaleError(error)
      if (isDefinitiveClientRejection(error)) {
        await updateCreditNoteAttempt(admin, creditNoteAttemptId, card.company_id, {
          status: 'FAILED_RETRYABLE',
          last_error: rejection,
        })
        return baseResult(cardId, 'FAILED_RETRYABLE', rejection, resultBase)
      }
      await updateCreditNoteAttempt(admin, creditNoteAttemptId, card.company_id, {
        status: 'UNKNOWN',
        last_error: rejection,
      })
      return baseResult(cardId, 'UNKNOWN', `No se pudo confirmar si Bsale emitió la Nota de Crédito: ${rejection}. No se reintentó automáticamente.`, resultBase)
    }

    const returnId = positiveIntOrNull(postResponse.id)
    const postCreditNote = isRecord(postResponse.credit_note) ? postResponse.credit_note : null
    const creditNoteId = positiveIntOrNull(postCreditNote?.id)
    if (returnId == null || creditNoteId == null) {
      const ambiguous = `BSALE_RESPONSE_AMBIGUOUS|payload=${JSON.stringify(postResponse).slice(0, 600)}`
      await updateCreditNoteAttempt(admin, creditNoteAttemptId, card.company_id, {
        status: 'UNKNOWN',
        last_error: ambiguous,
      })
      return baseResult(cardId, 'UNKNOWN', 'Bsale respondió sin identificadores completos de retorno/Nota de Crédito. Requiere reconciliación manual.', resultBase)
    }

    await updateCreditNoteAttempt(admin, creditNoteAttemptId, card.company_id, {
      bsale_return_id: returnId,
      bsale_credit_note_id: creditNoteId,
    })

    try {
      const timeoutSignal = AbortSignal.timeout(NC_CONFIRMATION_TIMEOUT_MS)
      const [ncDocumentRaw, ncDetailsRaw, returnDocumentRaw, returnDetailsRaw, apiReferences] = await Promise.all([
        bsaleFetchResourceForCompany<Record<string, unknown>>({
          companyId: card.company_id,
          path: `/documents/${creditNoteId}.json`,
          params: { expand: 'details,payments,references' },
          signal: timeoutSignal,
        }),
        bsaleFetchAllForCompany<Record<string, unknown>>({
          companyId: card.company_id,
          path: `/documents/${creditNoteId}/details.json`,
          signal: timeoutSignal,
        }),
        bsaleFetchResourceForCompany<Record<string, unknown>>({
          companyId: card.company_id,
          path: `/returns/${returnId}.json`,
          signal: timeoutSignal,
        }),
        bsaleFetchAllForCompany<Record<string, unknown>>({
          companyId: card.company_id,
          path: `/returns/${returnId}/details.json`,
          signal: timeoutSignal,
        }),
        bsaleFetchAllForCompany<Record<string, unknown>>({
          companyId: card.company_id,
          path: `/documents/${creditNoteId}/references.json`,
          signal: timeoutSignal,
        }).catch(() => [] as Array<Record<string, unknown>>),
      ])

      if (positiveIntOrNull(ncDocumentRaw.id) !== creditNoteId) {
        throw new Error('La Nota de Crédito releída de Bsale no coincide con el ID recién creado.')
      }
      const ncTypeId = relationId(ncDocumentRaw.document_type) ?? positiveIntOrNull(ncDocumentRaw.documentTypeId)
      const ncState = finiteNumberOrNull(ncDocumentRaw.state)
      const ncCancellationStatus = finiteNumberOrNull(ncDocumentRaw.cancellationStatus ?? 0)
      const ncTotal = finiteNumberOrNull(ncDocumentRaw.totalAmount)
      if (
        ncTypeId !== CREDIT_NOTE_DOCUMENT_TYPE_ID
        || ncState !== 0
        || ncCancellationStatus !== 0
        || ncTotal == null
        || Math.abs(ncTotal - liveTotal) > 0.01
      ) {
        throw new Error('La Nota de Crédito releída de Bsale no es válida o no coincide con el total de la factura.')
      }
      const ncNumber = textOrNull(ncDocumentRaw.number)
      if (!ncNumber || ncDetailsRaw.length === 0) {
        throw new Error('La Nota de Crédito releída no tiene folio o detalles completos.')
      }
      if (positiveIntOrNull(returnDocumentRaw.id) !== returnId) {
        throw new Error('El retorno releído de Bsale no coincide con el ID recién creado.')
      }
      const returnCreditNoteId = relationId(returnDocumentRaw.credit_note)
      if (returnCreditNoteId != null && returnCreditNoteId !== creditNoteId) {
        throw new Error('El retorno de Bsale apunta a una Nota de Crédito distinta.')
      }
      const returnReferenceId = relationId(returnDocumentRaw.reference_document)
      if (returnReferenceId != null && returnReferenceId !== invoiceId) {
        throw new Error('El retorno de Bsale apunta a una factura distinta.')
      }
      if (returnDetailsRaw.length === 0) {
        throw new Error('El retorno de Bsale no tiene detalles completos.')
      }

      const nowConfirmed = new Date().toISOString()
      const documentRow = {
        ...mapBsaleDocument(card.company_id, null, ncDocumentRaw as unknown as BsaleDocumentPayload),
        updated_at: nowConfirmed,
      }
      const { error: documentUpsertError } = await admin
        .schema('integraciones')
        .from('bsale_documents')
        .upsert(documentRow, { onConflict: 'company_id,bsale_id', ignoreDuplicates: false })
      if (documentUpsertError) throw new Error(`No se pudo guardar la NC en bsale_documents: ${documentUpsertError.message}`)

      const detailRows = mapBsaleDocumentDetails(
        card.company_id,
        null,
        creditNoteId,
        ncDetailsRaw as unknown as Parameters<typeof mapBsaleDocumentDetails>[3],
      ).map(row => ({ ...row, updated_at: nowConfirmed }))
      if (detailRows.length > 0) {
        const { error: detailsUpsertError } = await admin
          .schema('integraciones')
          .from('bsale_document_details')
          .upsert(detailRows, { onConflict: 'company_id,bsale_id', ignoreDuplicates: false })
        if (detailsUpsertError) throw new Error(`No se pudieron guardar los detalles de la NC: ${detailsUpsertError.message}`)
      }

      const mappedReturn = mapCreditNoteReturnPayload(
        card.company_id,
        returnDocumentRaw as unknown as BsaleCreditNoteReturnPayload,
        { creditNoteId },
      )
      await upsertCreditNoteReturn(card.company_id, mappedReturn, admin as unknown as SupabaseClient)
      const mappedReturnDetails = returnDetailsRaw.map(detail => mapCreditNoteReturnDetailPayload(
        card.company_id,
        returnId,
        detail as unknown as BsaleCreditNoteReturnDetailPayload,
      ))
      await upsertCreditNoteReturnDetails(card.company_id, mappedReturnDetails, admin as unknown as SupabaseClient)

      const referenceDate = epochToDateOnly(ncDocumentRaw.emissionDate) ?? chileToday()
      await upsertCreditNoteReferences({
        admin,
        companyId: card.company_id,
        creditNoteId,
        returnId,
        invoiceId,
        invoiceNumber,
        motive,
        referenceDate,
        apiReferences,
      })

      const { error: movementError } = await admin
        .schema('logistica')
        .from('sales_order_preparation_movements')
        .insert({
          company_id: card.company_id,
          card_id: card.id,
          from_status: card.status,
          to_status: card.status,
          moved_by: access.user.id,
          movement_source: 'USER',
          observation: `Nota de Crédito N° ${ncNumber} emitida para anular la Factura N° ${invoiceNumber}.`,
          metadata: {
            event: 'CREDIT_NOTE_CONFIRMED',
            source: 'PREPARATION_V2',
            invoice_id: invoiceId,
            invoice_number: invoiceNumber,
            nc_id: creditNoteId,
            nc_number: ncNumber,
            return_id: returnId,
            motivo: motive,
            devuelve_stock: returnStock,
          },
          created_at: nowConfirmed,
        })
      if (movementError) throw new Error(`No se pudo registrar el movimiento CREDIT_NOTE_CONFIRMED: ${movementError.message}`)

      const { data: cancelledAfter, error: cancelledAfterError } = await admin
        .schema('logistica')
        .rpc('invoice_fully_cancelled_by_credit_note', {
          p_company_id: card.company_id,
          p_invoice_id: invoiceId,
        })
      if (cancelledAfterError || cancelledAfter !== true) {
        throw new Error(`No se pudo demostrar la anulación total en el espejo (${cancelledAfterError?.message ?? String(cancelledAfter)}).`)
      }

      const pdfUrl = textOrNull(ncDocumentRaw.urlPdf)
      const publicViewUrl = textOrNull(ncDocumentRaw.urlPublicView) ?? textOrNull(ncDocumentRaw.urlPublicViewOriginal)
      const xmlUrl = textOrNull(ncDocumentRaw.urlXml)
      const { error: confirmAttemptError } = await admin
        .schema('logistica')
        .from('sales_order_credit_note_attempts')
        .update({
          status: 'CONFIRMED',
          bsale_return_id: returnId,
          bsale_credit_note_id: creditNoteId,
          bsale_credit_note_number: ncNumber,
          last_error: null,
          confirmed_at: nowConfirmed,
          updated_at: nowConfirmed,
        })
        .eq('id', creditNoteAttemptId)
        .eq('company_id', card.company_id)
      if (confirmAttemptError) {
        throw new Error(`No se pudo confirmar el intento de Nota de Crédito: ${confirmAttemptError.message}`)
      }

      return baseResult(cardId, 'CONFIRMED', null, {
        ...resultBase,
        creditNoteId,
        creditNoteNumber: ncNumber,
        returnId,
        pdfUrl,
        publicViewUrl,
        xmlUrl,
      })
    } catch (postConfirmError) {
      const detail = postConfirmError instanceof Error ? postConfirmError.message : String(postConfirmError)
      await updateCreditNoteAttempt(admin, creditNoteAttemptId, card.company_id, {
        status: 'RECONCILIATION_REQUIRED',
        last_error: `POST_CONFIRM_FAILED:${detail}`,
      })
      return baseResult(
        cardId,
        'RECONCILIATION_REQUIRED',
        `La Nota de Crédito fue creada en Bsale (ID ${creditNoteId}), pero no se pudo completar el espejo local: ${detail}`,
        { ...resultBase, creditNoteId, returnId },
      )
    }
  } catch (error) {
    console.error('[emitSalesOrderCreditNoteV2] unexpected error:', error)
    return baseResult(cardId, 'ERROR', error instanceof Error ? error.message : 'No se pudo emitir la Nota de Crédito.')
  }
}
