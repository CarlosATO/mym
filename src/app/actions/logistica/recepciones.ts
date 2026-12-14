'use server'

/* Supabase's generated query types cannot represent the permission-dependent projections below. */
/* eslint-disable @typescript-eslint/no-explicit-any */

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { hasWmsPermission, requireWmsPermission, type WmsAuthorization } from './authorization'
import { getPurchaseReceiptOperation, getPurchaseReceiptSyncSettings, reconcilePurchaseReceiptOperation, syncPurchaseReceipt } from '@/lib/integraciones/bsale-purchase-receipt-orchestrator'
import { enrichReceiptItemsWithProducts } from '@/lib/logistica/receipt-display'
import { isCommercialPurchaseOrder, projectPurchaseOrderReceiptData } from '@/lib/logistica/receipt-economics'
import {
  isValidUuid,
  normalizeDteCode,
  normalizeReceiptDocumentFolio,
  redactGuideCandidateAmounts,
  redactInvoiceCandidateAmounts,
  validatePostReceiptLinkInputs,
  validateUnlinkReason,
  type LinkableGuideCandidate,
  type LinkableInvoiceCandidate,
  type ReceiptDocumentLinkInput,
  type ReceiptLinkedGuideInfo,
  type ReceiptLinkedInvoiceInfo,
} from '@/lib/logistica/receipt-document-links'

const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!

function logDb() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    db: { schema: 'logistica' }, auth: { autoRefreshToken: false, persistSession: false },
  })
}

function adqDb() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    db: { schema: 'adquisiciones' }, auth: { autoRefreshToken: false, persistSession: false },
  })
}

function coreDb() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    db: { schema: 'core' }, auth: { autoRefreshToken: false, persistSession: false },
  })
}

export interface PurchaseOrderPending {
  id: string
  correlative: string
  issue_date: string
  supplier_name: string
  supplier_rut: string | null
  warehouse_name: string | null
  po_type: string
  grand_total: number
  receipt_status: string
  status: string
  qty_ordered: number
  qty_received: number
  qty_pending: number
  amount_received: number
  receipt_numbers: string[]
  latest_receipt_number: string | null
  latest_receipt_date: string | null
  latest_receipt_doc: string | null
  receipt_documents: ReceiptDocumentSummary[]
}

export interface ReceiptDocumentSummary {
  id: string
  receipt_ids: string[]
  receipt_numbers: string[]
  document_type: string | null
  document_number: string | null
  file_name: string | null
  has_file: boolean
}

export interface ReceiptDocumentAttachment {
  id: string
  document_type: string
  document_number: string | null
  file_name: string | null
  mime_type: string | null
  has_file: boolean
}

export interface ReceiptInvoiceSummary {
  id: string
  receipt_id?: string
  receipt_number?: string | null
  document_type: 'FA' | 'GD'
  document_number: string | null
  file_name: string | null
  has_file: boolean
  received_at: string | null
  purchase_order_item_ids: string[]
  received_quantities: Record<string, number>
  received_amounts?: Record<string, number>
  receipt_document_count: number
  receipt_total_net?: number | null
  receipt_total_tax?: number | null
  receipt_total_gross?: number | null
  linked_invoice?: ReceiptLinkedInvoiceInfo | null
  linked_guides?: ReceiptLinkedGuideInfo[]
}

export interface ReceiptWarehouseOption {
  id: string
  name: string
}

const PO_OPERATIONAL_FIELDS = 'id, company_id, correlative, issue_date, required_date, supplier_id, source_type, warehouse_id, po_type, requested_by, notes, status, receipt_status, invoice_status, cancel_reason, commercial_draft_revision, created_at, updated_at'
const PO_ECONOMIC_FIELDS = 'net_total, discount_total, tax_total, exempt_total, grand_total'
const PO_ITEM_OPERATIONAL_FIELDS = 'id, po_id, line_number, item_type, product_id, product_description, unit, quantity, warehouse_id, required_date, notes, quantity_received, lot_number, expiration_date, purchase_unit_snapshot, purchase_unit_factor_snapshot'
const PO_ITEM_ECONOMIC_FIELDS = 'unit_price, discount_percent, discount_unit_amount, discount_amount, tax_rate, tax_amount, line_total'
const PO_ITEM_RECEIPT_AMOUNT_FIELDS = 'unit_price, discount_percent, discount_unit_amount, discount_amount, tax_rate'
const PO_ITEM_COMMERCIAL_ECONOMIC_FIELDS = 'commercial_unit_price_snapshot, commercial_gross_amount_snapshot'
const RECEIPT_OPERATIONAL_FIELDS = 'id, company_id, purchase_order_id, receipt_number, receiving_type, warehouse_id, status, document_type, document_number, received_at, received_by, notes, created_by, created_at'
const RECEIPT_ECONOMIC_FIELDS = 'receipt_total_net, receipt_total_tax, receipt_total_gross'
const RECEIPT_DOCUMENT_BUCKET = 'recepciones'
const RECEIPT_DOCUMENT_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])

function inferReceiptDocumentMimeType(fileName: string | null, storagePath: string): string | null {
  const extension = (fileName || storagePath).split('.').pop()?.toLowerCase()
  return extension === 'pdf' ? 'application/pdf'
    : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg'
      : extension === 'png' ? 'image/png'
        : extension === 'webp' ? 'image/webp'
          : null
}

async function authorizeReception(): Promise<{ authorization: WmsAuthorization; canViewEconomics: boolean }> {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const canViewEconomics = await hasWmsPermission(authorization.user.id, 'adquisiciones.po.view')
  return { authorization, canViewEconomics }
}

async function authorizeReceiptForm(): Promise<{ authorization: WmsAuthorization; canViewEconomics: boolean; canViewReceiptAmounts: boolean }> {
  const { authorization, canViewEconomics } = await authorizeReception()
  const canViewReceiptAmounts = canViewEconomics || await hasWmsPermission(authorization.user.id, 'logistica.receptions.amounts.view')
  return { authorization, canViewEconomics, canViewReceiptAmounts }
}

export async function getActiveReceiptWarehouses(): Promise<ReceiptWarehouseOption[]> {
  const { authorization } = await authorizeReception()
  const { data, error } = await adqDb()
    .from('warehouses')
    .select('id, name')
    .eq('company_id', authorization.companyId)
    .eq('is_active', true)
    .order('name')
  if (error) throw new Error('No se pudieron cargar las bodegas activas.')
  return (data ?? []) as ReceiptWarehouseOption[]
}

function redactBsaleStatus<T extends { payload?: unknown }>(status: T, canViewEconomics: boolean) {
  return canViewEconomics ? status : { ...status, payload: null }
}

function isMissingLinkMigrationError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  const code = String(error.code || '')
  const msg = String(error.message || '')
  return (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    msg.includes('receipt_document_links') ||
    msg.includes('search_linkable_') ||
    msg.includes('link_receipt_documents') ||
    msg.includes('create_purchase_receipt_with_links_db')
  )
}

async function userLogisticaClient() {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    db: { schema: 'logistica' },
    global: {
      headers: {
        Authorization: `Bearer ${session?.access_token}`,
      },
    },
  })
}

async function receiptBelongsToCompany(receiptId: string, companyId: string) {
  const { data, error } = await logDb()
    .from('purchase_receipts')
    .select('id')
    .eq('id', receiptId)
    .eq('company_id', companyId)
    .maybeSingle()
  return !error && Boolean(data)
}

export async function getPendingReceivablePOs(): Promise<PurchaseOrderPending[]> {
  if (process.env.NODE_ENV === 'development') console.time('getPendingReceivablePOs')
  const { authorization, canViewEconomics } = await authorizeReception()
  const supabase = await createClient()
  if (!authorization.user) {
    if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs')
    return []
  }

  const companyId = authorization.companyId

  const db = adqDb()
  if (process.env.NODE_ENV === 'development') console.time('getPendingReceivablePOs:base')
  const pendingOrdersQuery: any = db
    .from('purchase_orders')
    .select(`id, correlative, issue_date, po_type, status, receipt_status, supplier_id, warehouse_id${canViewEconomics ? ', grand_total' : ''}`)
    .eq('company_id', companyId)
    .in('status', ['CONFIRMADA', 'RECEPCION_PARCIAL', 'RECEPCION_TOTAL'])
    .order('created_at', { ascending: false })
    .limit(200)
  const { data, error } = await pendingOrdersQuery
  if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs:base')

  if (error) {
    console.error('getPendingReceivablePOs error:', error)
    if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs')
    return []
  }

  if (!data || data.length === 0) {
    if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs')
    return []
  }

  // Fetch supplier names and warehouse names in parallel
  const supplierIds = Array.from(new Set(data.map((d: any) => d.supplier_id)))
  const warehouseIds = Array.from(new Set(data.map((d: any) => d.warehouse_id).filter(Boolean)))

  if (process.env.NODE_ENV === 'development') console.time('getPendingReceivablePOs:lookups')
  const [suppliersRes, warehousesRes] = await Promise.all([
    db.from('suppliers').select('id, business_name, rut').in('id', supplierIds),
    db.from('warehouses').select('id, name').in('id', warehouseIds)
  ])
  if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs:lookups')

  const supplierMap = new Map(suppliersRes.data?.map(s => [s.id, s.business_name]) ?? [])
  const supplierRutMap = new Map(suppliersRes.data?.map(s => [s.id, s.rut]) ?? [])
  const warehouseMap = new Map(warehousesRes.data?.map(w => [w.id, w.name]) ?? [])

  // Additional Fetch: Quantities
  const poIds = data.map((d: any) => d.id)
  if (process.env.NODE_ENV === 'development') console.time('getPendingReceivablePOs:items')
  const { data: itemsData } = await db
    .from('purchase_order_items')
    .select('po_id, quantity, quantity_received')
    .in('po_id', poIds)
  if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs:items')

  // Additional Fetch: Receipts (from logistica schema)
  const { data: { session } } = await supabase.auth.getSession()
  const logDbClient = createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    db: { schema: 'logistica' },
    global: { headers: { Authorization: `Bearer ${session?.access_token}` } }
  })
  
  if (process.env.NODE_ENV === 'development') console.time('getPendingReceivablePOs:receipts')
  const receiptsQuery: any = logDbClient
    .from('purchase_receipts')
    .select(`id, purchase_order_id, receipt_number, received_at, status${canViewEconomics ? ', receipt_total_gross' : ''}, receipt_documents(id, document_type, document_number, file_name, storage_path)`)
    .in('purchase_order_id', poIds)
    .order('received_at', { ascending: false })
  const { data: receiptsData } = await receiptsQuery
  if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs:receipts')

  const result = data.map((po: any) => {
    // Quantities
    const poItems = itemsData?.filter(i => i.po_id === po.id) || []
    const qtyOrdered = poItems.reduce((acc, i) => acc + Number(i.quantity || 0), 0)
    const qtyReceived = poItems.reduce((acc, i) => acc + Number(i.quantity_received || 0), 0)
    const qtyPending = Math.max(0, qtyOrdered - qtyReceived)

    // Receipts
    const poReceipts = receiptsData?.filter((r: any) => r.purchase_order_id === po.id) || []
    const receiptDocumentsById = new Map<string, ReceiptDocumentSummary>()
    for (const receipt of poReceipts) {
      if (['CANCELADA', 'CANCELLED'].includes(receipt.status)) continue
      for (const document of Array.isArray(receipt.receipt_documents) ? receipt.receipt_documents : []) {
        const documentType = String(document.document_type ?? '').trim().toUpperCase()
        if (!['FA', 'GD'].includes(documentType)) continue
        const current = receiptDocumentsById.get(document.id)
        if (current) {
          if (!current.receipt_ids.includes(receipt.id)) current.receipt_ids.push(receipt.id)
          if (receipt.receipt_number && !current.receipt_numbers.includes(receipt.receipt_number)) {
            current.receipt_numbers.push(receipt.receipt_number)
          }
          continue
        }
        receiptDocumentsById.set(document.id, {
          id: document.id,
          receipt_ids: [receipt.id],
          receipt_numbers: receipt.receipt_number ? [receipt.receipt_number] : [],
          document_type: document.document_type,
          document_number: document.document_number,
          file_name: document.file_name,
          has_file: Boolean(document.storage_path),
        })
      }
    }
    const receiptDocuments = Array.from(receiptDocumentsById.values())
    const receiptNumbers = poReceipts
      .filter((receipt: any) => !['CANCELADA', 'CANCELLED'].includes(receipt.status))
      .map((receipt: any) => receipt.receipt_number)
      .filter((receiptNumber: string | null): receiptNumber is string => Boolean(receiptNumber))
    const amountReceived = canViewEconomics
       ? poReceipts.reduce((acc: number, r: any) => acc + Number(r.receipt_total_gross || 0), 0)
      : undefined
    
    let latestReceiptNumber = null
    let latestReceiptDate = null
    let latestReceiptDoc = null
    
    if (poReceipts.length > 0) {
      const latest = poReceipts[0]
      latestReceiptNumber = latest.receipt_number
      latestReceiptDate = latest.received_at
      if (latest.receipt_documents && latest.receipt_documents.length > 0) {
        const doc = latest.receipt_documents[0]
        latestReceiptDoc = `${doc.document_type} ${doc.document_number || ''}`.trim() || doc.file_name
      }
    }

    return {
      id: po.id,
      correlative: po.correlative,
      issue_date: po.issue_date,
      supplier_name: supplierMap.get(po.supplier_id) || 'Proveedor Desconocido',
      supplier_rut: supplierRutMap.get(po.supplier_id) || null,
      warehouse_name: po.warehouse_id ? warehouseMap.get(po.warehouse_id) || null : null,
      po_type: po.po_type,
       ...(canViewEconomics ? { grand_total: po.grand_total } : {}),
      receipt_status: po.receipt_status || 'PENDIENTE',
      status: po.status,
      qty_ordered: qtyOrdered,
      qty_received: qtyReceived,
      qty_pending: qtyPending,
       ...(canViewEconomics ? { amount_received: amountReceived } : {}),
      receipt_numbers: receiptNumbers,
      latest_receipt_number: latestReceiptNumber,
      latest_receipt_date: latestReceiptDate,
      latest_receipt_doc: latestReceiptDoc,
      receipt_documents: receiptDocuments,
    }
  })
  if (process.env.NODE_ENV === 'development') console.timeEnd('getPendingReceivablePOs')
  return result as PurchaseOrderPending[]
}

export async function getPurchaseOrderForReceipt(poId: string) {
  const { authorization, canViewEconomics, canViewReceiptAmounts } = await authorizeReceiptForm()
  const [result, canUnlinkDocumentLinks] = await Promise.all([
    getPurchaseOrderForReceiptAuthorized(poId, authorization, canViewEconomics, canViewReceiptAmounts),
    hasWmsPermission(authorization.user.id, 'system.admin'),
  ])
  return result ? { ...result, canUnlinkDocumentLinks } : null
}

async function loadReceiptDocumentLinkMaps(params: {
  companyId: string
  supplierId: string | null | undefined
  receiptIds: string[]
  faFolios: string[]
  canViewReceiptAmounts: boolean
}): Promise<{
  byGuideId: Map<string, ReceiptLinkedInvoiceInfo>
  byFolio: Map<string, ReceiptLinkedGuideInfo[]>
}> {
  const byGuideId = new Map<string, ReceiptLinkedInvoiceInfo>()
  const byFolio = new Map<string, ReceiptLinkedGuideInfo[]>()
  if (params.receiptIds.length === 0) return { byGuideId, byFolio }

  const logDbClient = await userLogisticaClient()
  const [{ data: guideLinksData, error: guideLinksError }, faLinksResult] = await Promise.all([
    logDbClient
      .from('receipt_document_links')
      .select('id, guide_receipt_id, invoice_receipt_id, cxp_invoice_id, bsale_third_party_document_id, invoice_folio, invoice_dte_code, invoice_date, link_source, created_at')
      .eq('company_id', params.companyId)
      .eq('is_active', true)
      .in('guide_receipt_id', params.receiptIds),
    params.supplierId && params.faFolios.length > 0
      ? logDbClient
          .from('receipt_document_links')
          .select('id, guide_receipt_id, invoice_receipt_id, cxp_invoice_id, bsale_third_party_document_id, invoice_folio, invoice_dte_code, invoice_date, link_source, created_at')
          .eq('company_id', params.companyId)
          .eq('supplier_id', params.supplierId)
          .eq('is_active', true)
          .in('invoice_folio', params.faFolios)
      : Promise.resolve({ data: [], error: null }),
  ])

  if (!guideLinksError && Array.isArray(guideLinksData)) {
    for (const link of guideLinksData as any[]) {
      byGuideId.set(link.guide_receipt_id, {
        id: link.id,
        invoice_folio: link.invoice_folio,
        invoice_dte_code: normalizeDteCode(link.invoice_dte_code),
        invoice_date: link.invoice_date ?? null,
        invoice_receipt_id: link.invoice_receipt_id ?? null,
        cxp_invoice_id: link.cxp_invoice_id ?? null,
        bsale_third_party_document_id: link.bsale_third_party_document_id ?? null,
        link_source: link.link_source,
        created_at: link.created_at,
      })
    }
  } else if (guideLinksError && !isMissingLinkMigrationError(guideLinksError)) {
    console.error('Error loading GD document links:', guideLinksError)
  }

  if (!faLinksResult.error && Array.isArray(faLinksResult.data) && faLinksResult.data.length > 0) {
    const linkedGuideIds = Array.from(new Set((faLinksResult.data as any[]).map(l => l.guide_receipt_id).filter(Boolean)))
    const { data: guideReceiptsData } = linkedGuideIds.length > 0
      ? await logDbClient
          .from('purchase_receipts')
          .select(`id, receipt_number, document_number, document_date, purchase_order_id${params.canViewReceiptAmounts ? ', receipt_total_gross' : ''}`)
          .eq('company_id', params.companyId)
          .in('id', linkedGuideIds)
      : { data: [] }

    const guideReceiptMap = new Map<string, any>((guideReceiptsData ?? []).map((g: any) => [g.id, g]))
    const poIds = Array.from(new Set((guideReceiptsData ?? []).map((g: any) => g.purchase_order_id).filter(Boolean)))
    const { data: poData } = poIds.length > 0
      ? await adqDb()
          .from('purchase_orders')
          .select('id, correlative')
          .eq('company_id', params.companyId)
          .in('id', poIds)
      : { data: [] }
    const poCorrelativeMap = new Map<string, string>((poData ?? []).map((p: any) => [p.id, p.correlative]))

    for (const link of faLinksResult.data as any[]) {
      const g = guideReceiptMap.get(link.guide_receipt_id)
      if (!g) continue
      const info: ReceiptLinkedGuideInfo = {
        id: link.id,
        guide_receipt_id: link.guide_receipt_id,
        receipt_number: g.receipt_number,
        guide_folio: normalizeReceiptDocumentFolio(g.document_number) ?? g.document_number ?? null,
        document_date: g.document_date ?? null,
        purchase_order_id: g.purchase_order_id,
        purchase_order_correlative: poCorrelativeMap.get(g.purchase_order_id) ?? null,
        ...(params.canViewReceiptAmounts ? { receipt_total_gross: g.receipt_total_gross != null ? Number(g.receipt_total_gross) : null } : {}),
        link_source: link.link_source,
        created_at: link.created_at,
      }
      const list = byFolio.get(link.invoice_folio) ?? []
      if (!list.some(item => item.guide_receipt_id === info.guide_receipt_id)) {
        list.push(info)
        byFolio.set(link.invoice_folio, list)
      }
    }
  } else if (faLinksResult.error && !isMissingLinkMigrationError(faLinksResult.error)) {
    console.error('Error loading FA linked guides:', faLinksResult.error)
  }

  return { byGuideId, byFolio }
}

/** Returns safe FA and GD document metadata for the current purchase order. */
export async function getPurchaseOrderReceiptInvoices(poId: string): Promise<ReceiptInvoiceSummary[]> {
  const { authorization, canViewEconomics, canViewReceiptAmounts } = await authorizeReceiptForm()
  const companyId = authorization.companyId

  const { data: purchaseOrder, error: purchaseOrderError } = await adqDb()
    .from('purchase_orders')
    .select('id, company_id, supplier_id')
    .eq('id', poId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (purchaseOrderError) {
    console.error('getPurchaseOrderReceiptInvoices PO error:', purchaseOrderError)
    throw new Error('No se pudo validar la Orden de Compra.')
  }
  if (!purchaseOrder) throw new Error('Orden de Compra no encontrada o no autorizada.')

  const receiptItemFields = canViewEconomics
    ? 'id, receipt_id, purchase_order_item_id, quantity_received, net_amount, tax_amount, gross_amount'
    : 'id, receipt_id, purchase_order_item_id, quantity_received'
  const receiptFields = `id, company_id, purchase_order_id, receipt_number, document_type, document_number, received_at, status${canViewReceiptAmounts ? ', receipt_total_net, receipt_total_tax, receipt_total_gross' : ''}, receipt_documents(id, document_type, document_number, file_name, storage_path), purchase_receipt_items(${receiptItemFields})`
  const [poItemsResult, receiptsResult] = await Promise.all([
    adqDb()
      .from('purchase_order_items')
      .select('id')
      .eq('po_id', purchaseOrder.id),
    (logDb() as any)
      .from('purchase_receipts')
      .select(receiptFields)
      .eq('company_id', companyId)
      .eq('purchase_order_id', purchaseOrder.id)
      .order('received_at', { ascending: false }),
  ])

  if (poItemsResult.error || receiptsResult.error) {
    console.error('getPurchaseOrderReceiptInvoices relations error:', poItemsResult.error || receiptsResult.error)
    throw new Error('No se pudieron cargar los documentos anteriores.')
  }

  const completedReceipts = (receiptsResult.data ?? []).filter((r: any) => r.status === 'COMPLETED')
  const receiptIds = completedReceipts.map((r: any) => r.id).filter(Boolean)
  const faFolios: string[] = Array.from(
    new Set<string>(
      completedReceipts
        .filter((r: any) => r.document_type === 'FA')
        .map((r: any) => normalizeReceiptDocumentFolio(r.document_number))
        .filter((f: string | null): f is string => Boolean(f)),
    ),
  )

  const { byGuideId, byFolio } = await loadReceiptDocumentLinkMaps({
    companyId,
    supplierId: purchaseOrder.supplier_id,
    receiptIds,
    faFolios,
    canViewReceiptAmounts,
  })

  const purchaseOrderItemIds = new Set((poItemsResult.data ?? []).map(item => item.id))
  const documents = new Map<string, ReceiptInvoiceSummary>()
  const processedReceiptIds = new Set<string>()
  for (const receipt of completedReceipts) {
    if (processedReceiptIds.has(receipt.id)) continue
    processedReceiptIds.add(receipt.id)
    const receiptDocuments = Array.isArray(receipt.receipt_documents) ? receipt.receipt_documents : []
    const receivedQuantities = new Map<string, number>()
    const receivedAmounts = canViewEconomics ? new Map<string, number>() : null
    const processedReceiptItemIds = new Set<string>()
    for (const item of Array.isArray(receipt.purchase_receipt_items) ? receipt.purchase_receipt_items : []) {
      if (
        !item.id
        || processedReceiptItemIds.has(item.id)
        || item.receipt_id !== receipt.id
        || Number(item.quantity_received || 0) <= 0
        || !purchaseOrderItemIds.has(item.purchase_order_item_id)
      ) continue
      processedReceiptItemIds.add(item.id)
      receivedQuantities.set(
        item.purchase_order_item_id,
        (receivedQuantities.get(item.purchase_order_item_id) ?? 0) + Number(item.quantity_received),
      )
      receivedAmounts?.set(
        item.purchase_order_item_id,
        (receivedAmounts.get(item.purchase_order_item_id) ?? 0) + Number(item.gross_amount || 0),
      )
    }
    if (receivedQuantities.size === 0) continue
    const receivedItemIds = [...receivedQuantities.keys()]
    const receiptQuantities = Object.fromEntries(receivedQuantities)
    const matchingDocs = receiptDocuments.filter((document: any) => ['FA', 'GD'].includes(document.document_type))
    const receiptDocumentCount = matchingDocs.length

    const buildLinkFields = (docType: 'FA' | 'GD', docNumber: string | null) => {
      if (docType === 'GD') {
        return { linked_invoice: byGuideId.get(receipt.id) ?? null }
      }
      const folio = normalizeReceiptDocumentFolio(docNumber ?? receipt.document_number)
      return { linked_guides: folio ? (byFolio.get(folio) ?? []) : [] }
    }

    if (matchingDocs.length > 0) {
      for (const document of matchingDocs) {
        if (documents.has(document.id)) continue
        const docType = document.document_type as 'FA' | 'GD'
        const docNumber = document.document_number ?? receipt.document_number ?? null
        documents.set(document.id, {
          id: document.id,
          receipt_id: receipt.id,
          receipt_number: receipt.receipt_number ?? null,
          document_type: docType,
          document_number: docNumber,
          file_name: document.file_name,
          has_file: Boolean(document.storage_path),
          received_at: receipt.received_at,
          purchase_order_item_ids: receivedItemIds,
          received_quantities: receiptQuantities,
          ...(receivedAmounts ? { received_amounts: Object.fromEntries(receivedAmounts) } : {}),
          receipt_document_count: receiptDocumentCount,
          ...buildLinkFields(docType, docNumber),
          ...(canViewReceiptAmounts ? {
            receipt_total_net: receipt.receipt_total_net,
            receipt_total_tax: receipt.receipt_total_tax,
            receipt_total_gross: receipt.receipt_total_gross,
          } : {}),
        })
      }
    } else if (['FA', 'GD'].includes(receipt.document_type)) {
      const docType = receipt.document_type as 'FA' | 'GD'
      documents.set(receipt.id, {
        id: receipt.id,
        receipt_id: receipt.id,
        receipt_number: receipt.receipt_number ?? null,
        document_type: docType,
        document_number: receipt.document_number ?? null,
        file_name: null,
        has_file: false,
        received_at: receipt.received_at,
        purchase_order_item_ids: receivedItemIds,
        received_quantities: receiptQuantities,
        ...(receivedAmounts ? { received_amounts: Object.fromEntries(receivedAmounts) } : {}),
        receipt_document_count: 0,
        ...buildLinkFields(docType, receipt.document_number ?? null),
        ...(canViewReceiptAmounts ? {
          receipt_total_net: receipt.receipt_total_net,
          receipt_total_tax: receipt.receipt_total_tax,
          receipt_total_gross: receipt.receipt_total_gross,
        } : {}),
      })
    }
  }

  return [...documents.values()]
}

export interface OperationalPurchaseOrderPdfData {
  company: {
    name: string
    rut: string | null
    phone: string | null
    email: string | null
    address: string | null
    logo_url: string | null
  }
  po: {
    correlative: string
    issue_date: string
    required_date: string | null
    supplier_name: string
    warehouse_name: string | null
    po_type: string
    requester_name: string
    notes: string | null
    status: string
  }
  items: Array<{
    line_number: number
    item_type: string
    sku: string | null
    product_description: string
    unit: string | null
    quantity: number
    notes: string | null
  }>
}

/** Returns the intentionally economic-free document used by warehouse staff. */
export async function getOperationalPurchaseOrderPdfData(poId: string): Promise<OperationalPurchaseOrderPdfData | null> {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const [baseData, companyResult] = await Promise.all([
    getPurchaseOrderForReceiptAuthorized(poId, authorization, false),
    coreDb().from('companies').select('business_name, trade_name, rut, phone, email, address, logo_url').eq('id', authorization.companyId).eq('is_active', true).maybeSingle(),
  ])

  if (!baseData || companyResult.error || !companyResult.data) return null

  const company = companyResult.data
  return {
    company: {
      name: company.trade_name || company.business_name || authorization.companyName,
      rut: company.rut || null,
      phone: company.phone || null,
      email: company.email || null,
      address: company.address || null,
      logo_url: company.logo_url || null,
    },
    po: {
      correlative: baseData.po.correlative,
      issue_date: baseData.po.issue_date,
      required_date: baseData.po.required_date || null,
      supplier_name: baseData.po.supplier_name,
      warehouse_name: baseData.po.warehouse_name || null,
      po_type: baseData.po.po_type,
      requester_name: baseData.po.requester_name,
      notes: baseData.po.notes || null,
      status: baseData.po.status,
    },
    items: baseData.items.map((item: any) => ({
      line_number: Number(item.line_number),
      item_type: item.item_type,
      sku: item.sku || null,
      product_description: item.product_description,
      unit: item.unit || null,
      quantity: Number(item.quantity || 0),
      notes: item.notes || null,
    })),
  }
}

async function getPurchaseOrderForReceiptAuthorized(poId: string, authorization: WmsAuthorization, canViewEconomics: boolean, canViewReceiptAmounts = canViewEconomics) {
  const supabase = await createClient()
  const companyId = authorization.companyId

  const db = adqDb()

  // 1. Fetch Purchase Order
  const purchaseOrderQuery: any = db
    .from('purchase_orders')
    .select(`${PO_OPERATIONAL_FIELDS}${canViewEconomics ? `, ${PO_ECONOMIC_FIELDS}` : ''}`)
    .eq('id', poId)
    .eq('company_id', companyId)
    .single()
  const { data: po, error: poError } = await purchaseOrderQuery

  if (poError || !po) {
    console.error('getPurchaseOrderForReceipt PO error:', poError)
    return null
  }

  // 2. Fetch dependencies in parallel
  const itemsSelect = `${PO_ITEM_OPERATIONAL_FIELDS}${
    canViewEconomics
      ? `, ${PO_ITEM_ECONOMIC_FIELDS}, ${PO_ITEM_COMMERCIAL_ECONOMIC_FIELDS}`
      : canViewReceiptAmounts
        ? `, ${PO_ITEM_RECEIPT_AMOUNT_FIELDS}`
        : ''
  }`
  const itemsQuery: any = db
    .from('purchase_order_items')
    .select(itemsSelect)
    .eq('po_id', poId)
    .eq('company_id', companyId)
    .order('line_number')
  const [supplierRes, warehouseRes, requesterRes, itemsRes] = await Promise.all([
    db.from('suppliers').select('business_name, rut, contact_name, contact_email, contact_phone, address').eq('id', po.supplier_id).eq('company_id', companyId).single(),
    po.warehouse_id ? db.from('warehouses').select('name').eq('id', po.warehouse_id).single() : Promise.resolve({ data: null }),
    po.requested_by ? supabase.from('users').select('nombre, apellido').eq('id', po.requested_by).single() : Promise.resolve({ data: null }),
    itemsQuery
  ]);

  const supplier = supplierRes.data;
  const warehouseName = warehouseRes.data?.name || null;
  const requester = requesterRes.data;
  const items = (itemsRes.data ?? []) as any[];
  const itemsError = itemsRes.error;

  if (itemsError) {
    console.error('getPurchaseOrderForReceipt Items error:', itemsError)
    return null
  }

  const isCommercial = isCommercialPurchaseOrder(po, items)
  const productIds = Array.from(new Set(items.map((item: any) => item.product_id).filter(Boolean)))
  const [productsRes, confirmedSnapshotRes] = await Promise.all([
    productIds.length
      ? db.from('products').select('id, sku').in('id', productIds)
      : Promise.resolve({ data: [], error: null }),
    isCommercial
      ? db
          .from('purchase_order_snapshots')
          .select('id, snapshot_type, items_snapshot')
          .eq('po_id', poId)
          .eq('company_id', companyId)
          .eq('snapshot_type', 'CONFIRMED')
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ])
  const products = productsRes.data
  if (productsRes.error) console.error('getPurchaseOrderForReceipt Products error:', productsRes.error)
  if (confirmedSnapshotRes.error) console.error('getPurchaseOrderForReceipt Snapshot error:', confirmedSnapshotRes.error)

  const receiptDb = logDb()
  const { data: priorReceipts } = await receiptDb
    .from('purchase_receipts')
    .select('id')
    .eq('company_id', companyId)
    .eq('purchase_order_id', poId)
    .eq('status', 'COMPLETED')
  const receiptIds = (priorReceipts ?? []).map(receipt => receipt.id)
  const { data: priorItems } = receiptIds.length
    ? await receiptDb
      .from('purchase_receipt_items')
      .select('purchase_order_item_id, condition, quantity_received, quantity_rejected, quantity_missing')
      .in('receipt_id', receiptIds)
    : { data: [] as Array<{ purchase_order_item_id: string; condition?: string | null; quantity_received: number; quantity_rejected: number; quantity_missing: number }> }
  const accountedByItem = new Map<string, number>()
  for (const receiptItem of priorItems ?? []) {
    if (receiptItem.condition && !['CONFORME', 'DANADO'].includes(receiptItem.condition)) continue
    accountedByItem.set(
      receiptItem.purchase_order_item_id,
      (accountedByItem.get(receiptItem.purchase_order_item_id) ?? 0)
        + Number(receiptItem.quantity_received || 0),
    )
  }

  const enrichedItems = enrichReceiptItemsWithProducts(items, products ?? []) as Array<Record<string, unknown> & { id: string }>
  const projected = projectPurchaseOrderReceiptData({
    po: {
      ...po,
      supplier_name: supplier?.business_name || 'Proveedor Desconocido',
      supplier_rut: supplier?.rut || null,
      supplier_contact: supplier?.contact_name || null,
      supplier_email: supplier?.contact_email || null,
      supplier_phone: supplier?.contact_phone || null,
      supplier_address: supplier?.address || null,
      warehouse_name: warehouseName,
      requester_name: requester ? `${requester.nombre} ${requester.apellido}` : 'Usuario'
    },
    items: enrichedItems,
    confirmedSnapshot: confirmedSnapshotRes.data,
    accountedByItem,
    canViewEconomics,
    canViewReceiptAmounts,
  })

  return projected
}

export async function getPurchaseOrderReceiptDetails(poId: string) {
  if (process.env.NODE_ENV === 'development') console.time(`getPurchaseOrderReceiptDetails_${poId}`)

  const { authorization, canViewEconomics } = await authorizeReception()
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()

  const logDbClient = createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    db: { schema: 'logistica' },
    global: { headers: { Authorization: `Bearer ${session?.access_token}` } }
  })

  const receiptDetailItemFields = `id, receipt_id, purchase_order_item_id, product_id, service_description, condition, quantity_ordered, quantity_previously_received, quantity_received, quantity_rejected, quantity_missing, quantity_pending_after, warehouse_id, location_id, lot_number, expiration_date, notes${canViewEconomics ? ', unit_cost, net_amount, tax_amount, gross_amount' : ''}, locations(name, code)`
  const receiptsQuery: any = logDbClient
    .from('purchase_receipts')
    .select(`${RECEIPT_OPERATIONAL_FIELDS}${canViewEconomics ? `, ${RECEIPT_ECONOMIC_FIELDS}` : ''}, receipt_documents(id, document_type, document_number, file_name, mime_type, storage_path), purchase_receipt_items(${receiptDetailItemFields})`)
    .eq('purchase_order_id', poId)
    .eq('company_id', authorization.companyId)
    .order('received_at', { ascending: false })
  const [baseData, receiptsResult] = await Promise.all([
    getPurchaseOrderForReceiptAuthorized(poId, authorization, canViewEconomics),
    receiptsQuery
  ]);

  if (!baseData) {
    if (process.env.NODE_ENV === 'development') console.timeEnd(`getPurchaseOrderReceiptDetails_${poId}`)
    return null
  }

  const receiptsData = receiptsResult.data || [];
  
  // Extract receipt items and format receipts
  let receiptItems: any[] = [];
  const receipts = receiptsData.map((r: any) => {
    const { purchase_receipt_items, receipt_documents, ...rest } = r;
    if (purchase_receipt_items && Array.isArray(purchase_receipt_items)) {
      receiptItems = receiptItems.concat(purchase_receipt_items);
    }
    return {
      ...rest,
      receipt_documents: Array.isArray(receipt_documents)
        ? receipt_documents.map((document: any) => ({
            id: document.id,
            document_type: document.document_type,
            document_number: document.document_number,
            file_name: document.file_name,
            mime_type: document.mime_type,
            has_file: Boolean(document.storage_path),
          }))
        : [],
    };
  });
  const receiptStatuses = await Promise.all(receipts.map((receipt: any) => getPurchaseReceiptOperation(authorization.companyId, receipt.id, authorization.user.id)))
  receipts.forEach((receipt: any, index: number) => {
    receipt.bsale = redactBsaleStatus(receiptStatuses[index], canViewEconomics)
    receipt.linked_invoice = null as ReceiptLinkedInvoiceInfo | null
    receipt.linked_guides = [] as ReceiptLinkedGuideInfo[]
  })

  const canViewReceiptAmounts = canViewEconomics || await hasWmsPermission(authorization.user.id, 'logistica.receptions.amounts.view')
  const canUnlinkDocumentLinks = await hasWmsPermission(authorization.user.id, 'system.admin')
  if (receipts.length > 0) {
    const receiptIds = receipts.map((r: any) => r.id).filter(Boolean)
    const faFolios = Array.from(
      new Set(
        receipts
          .filter((r: any) => r.document_type === 'FA')
          .map((r: any) => normalizeReceiptDocumentFolio(r.document_number))
          .filter((f: string | null): f is string => Boolean(f)),
      ),
    )

    const [{ data: guideLinksData, error: guideLinksError }, faLinksResult] = await Promise.all([
      logDbClient
        .from('receipt_document_links')
        .select('id, guide_receipt_id, invoice_receipt_id, cxp_invoice_id, bsale_third_party_document_id, invoice_folio, invoice_dte_code, invoice_date, link_source, created_at')
        .eq('company_id', authorization.companyId)
        .eq('is_active', true)
        .in('guide_receipt_id', receiptIds),
      baseData.po.supplier_id && faFolios.length > 0
        ? logDbClient
            .from('receipt_document_links')
            .select('id, guide_receipt_id, invoice_receipt_id, cxp_invoice_id, bsale_third_party_document_id, invoice_folio, invoice_dte_code, invoice_date, link_source, created_at')
            .eq('company_id', authorization.companyId)
            .eq('supplier_id', baseData.po.supplier_id)
            .eq('is_active', true)
            .in('invoice_folio', faFolios)
        : Promise.resolve({ data: [], error: null }),
    ])

    if (!guideLinksError && Array.isArray(guideLinksData)) {
      const byGuideId = new Map<string, ReceiptLinkedInvoiceInfo>()
      for (const link of guideLinksData as any[]) {
        byGuideId.set(link.guide_receipt_id, {
          id: link.id,
          invoice_folio: link.invoice_folio,
          invoice_dte_code: normalizeDteCode(link.invoice_dte_code),
          invoice_date: link.invoice_date ?? null,
          invoice_receipt_id: link.invoice_receipt_id ?? null,
          cxp_invoice_id: link.cxp_invoice_id ?? null,
          bsale_third_party_document_id: link.bsale_third_party_document_id ?? null,
          link_source: link.link_source,
          created_at: link.created_at,
        })
      }
      receipts.forEach((r: any) => {
        if (r.document_type === 'GD') {
          r.linked_invoice = byGuideId.get(r.id) ?? null
        }
      })
    } else if (guideLinksError && !isMissingLinkMigrationError(guideLinksError)) {
      console.error('Error loading GD document links:', guideLinksError)
    }

    if (!faLinksResult.error && Array.isArray(faLinksResult.data) && faLinksResult.data.length > 0) {
      const linkedGuideIds = Array.from(new Set((faLinksResult.data as any[]).map(l => l.guide_receipt_id).filter(Boolean)))
      const { data: guideReceiptsData } = linkedGuideIds.length > 0
        ? await logDbClient
            .from('purchase_receipts')
            .select(`id, receipt_number, document_number, document_date, purchase_order_id${canViewReceiptAmounts ? ', receipt_total_gross' : ''}`)
            .eq('company_id', authorization.companyId)
            .in('id', linkedGuideIds)
        : { data: [] }

      const guideReceiptMap = new Map<string, any>((guideReceiptsData ?? []).map((g: any) => [g.id, g]))
      const poIds = Array.from(new Set((guideReceiptsData ?? []).map((g: any) => g.purchase_order_id).filter(Boolean)))
      const { data: poData } = poIds.length > 0
        ? await adqDb()
            .from('purchase_orders')
            .select('id, correlative')
            .eq('company_id', authorization.companyId)
            .in('id', poIds)
        : { data: [] }
      const poCorrelativeMap = new Map<string, string>((poData ?? []).map((p: any) => [p.id, p.correlative]))

      const byFolio = new Map<string, ReceiptLinkedGuideInfo[]>()
      for (const link of faLinksResult.data as any[]) {
        const g = guideReceiptMap.get(link.guide_receipt_id)
        if (!g) continue
        const info: ReceiptLinkedGuideInfo = {
          id: link.id,
          guide_receipt_id: link.guide_receipt_id,
          receipt_number: g.receipt_number,
          guide_folio: normalizeReceiptDocumentFolio(g.document_number) ?? g.document_number ?? null,
          document_date: g.document_date ?? null,
          purchase_order_id: g.purchase_order_id,
          purchase_order_correlative: poCorrelativeMap.get(g.purchase_order_id) ?? null,
          ...(canViewReceiptAmounts ? { receipt_total_gross: g.receipt_total_gross != null ? Number(g.receipt_total_gross) : null } : {}),
          link_source: link.link_source,
          created_at: link.created_at,
        }
        const list = byFolio.get(link.invoice_folio) ?? []
        if (!list.some(item => item.guide_receipt_id === info.guide_receipt_id)) {
          list.push(info)
          byFolio.set(link.invoice_folio, list)
        }
      }
      receipts.forEach((r: any) => {
        if (r.document_type === 'FA') {
          const folio = normalizeReceiptDocumentFolio(r.document_number)
          if (folio) {
            r.linked_guides = byFolio.get(folio) ?? []
          }
        }
      })
    } else if (faLinksResult.error && !isMissingLinkMigrationError(faLinksResult.error)) {
      console.error('Error loading FA linked guides:', faLinksResult.error)
    }
  }

  // Calculate totals
  const totalOrdered = baseData.items.reduce((acc, i) => acc + Number(i.quantity || 0), 0)
  const totalReceived = baseData.items.reduce((acc, i) => acc + Number(i.quantity_received || 0), 0)
  const totalPending = Math.max(0, totalOrdered - totalReceived)
   const amountReceived = canViewEconomics
     ? receipts?.reduce((acc: number, r: any) => acc + Number(r.receipt_total_gross || 0), 0) || 0
     : undefined

  if (process.env.NODE_ENV === 'development') console.timeEnd(`getPurchaseOrderReceiptDetails_${poId}`)

  return {
    po: baseData.po,
    items: baseData.items,
    receipts: receipts,
    receiptItems: receiptItems,
    canUnlinkDocumentLinks,
    totals: {
      qtyOrdered: totalOrdered,
      qtyReceived: totalReceived,
      qtyPending: totalPending,
       ...(canViewEconomics ? { amountReceived } : {})
    }
  }
}


export interface ReceiptItemInput {
  purchase_order_item_id: string
  quantity_received: number
  quantity_rejected?: number
  quantity_missing?: number
  location_id?: string | null
  lot_number?: string | null
  expiration_date?: string | null
  condition?: 'CONFORME' | 'DANADO' | 'RECHAZADO' | 'FALTANTE'
  notes?: string | null
  rejection_reason?: string | null
  difference_reason?: string | null
}

export async function createPurchaseReceipt(data: {
  purchase_order_id: string
  receiving_type: 'WAREHOUSE' | 'OFFICE'
  warehouse_id?: string | null
  notes?: string | null
  document_type?: string | null
  document_number?: string | null
  document_date?: string | null
  items: ReceiptItemInput[]
  attachment?: {
    file_url?: string | null
    storage_bucket?: string | null
    storage_path?: string | null
    file_name: string
    file_size: number
    mime_type: string
    notes?: string
  } | null
  document_links?: ReceiptDocumentLinkInput[] | null
  idempotency_key: string
}) {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const user = authorization.user
  const companyId = authorization.companyId
  const canViewEconomics = await hasWmsPermission(user.id, 'adquisiciones.po.view')
  const supabase = await createClient()

  if (typeof data.document_number !== 'string' || !/^[0-9]+$/.test(data.document_number)) {
    return { error: 'Ingrese un solo número de documento, sin puntos, guiones ni espacios.' }
  }

  const { data: purchaseOrder, error: purchaseOrderError } = await adqDb()
    .from('purchase_orders')
    .select('warehouse_id')
    .eq('id', data.purchase_order_id)
    .eq('company_id', companyId)
    .single()
  if (purchaseOrderError || !purchaseOrder) return { error: 'Orden de Compra no encontrada.' }

  const effectiveWarehouseId = data.receiving_type === 'WAREHOUSE'
    ? data.warehouse_id || purchaseOrder.warehouse_id
    : null
  if (data.receiving_type === 'WAREHOUSE' && !effectiveWarehouseId) {
    return { error: 'Debe seleccionar una bodega de recepción.' }
  }
  if (effectiveWarehouseId) {
    const { data: warehouse, error: warehouseError } = await adqDb()
      .from('warehouses')
      .select('id')
      .eq('id', effectiveWarehouseId)
      .eq('company_id', companyId)
      .eq('is_active', true)
      .maybeSingle()
    if (warehouseError || !warehouse) return { error: 'La bodega seleccionada no existe, está inactiva o no pertenece a la empresa.' }
  }

  const { data: { session } } = await supabase.auth.getSession()

  const db = createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    db: { schema: 'logistica' },
    global: {
      headers: {
        Authorization: `Bearer ${session?.access_token}`
      }
    }
  })

  // Map FOTO or EVIDENCIA document types to 'OTRO' for the header constraint
  let headerDocType = data.document_type
  if (headerDocType === 'FOTO' || headerDocType === 'EVIDENCIA') {
    headerDocType = 'OTRO'
  }

  const requestedLinks = Array.isArray(data.document_links) ? data.document_links : []
  if (requestedLinks.length > 0) {
    if (headerDocType === 'GD') {
      if (requestedLinks.length !== 1) {
        return { error: 'Una guía de despacho solo puede asociarse a una factura.' }
      }
      const target = requestedLinks[0]
      const targetFolio = normalizeReceiptDocumentFolio(target?.invoice_folio)
      if (
        !targetFolio ||
        (!isValidUuid(target?.invoice_receipt_id) &&
          !isValidUuid(target?.cxp_invoice_id) &&
          !isValidUuid(target?.bsale_third_party_document_id))
      ) {
        return { error: 'La factura seleccionada para vincular es inválida.' }
      }
    } else if (headerDocType === 'FA') {
      const seenGuides = new Set<string>()
      for (const link of requestedLinks) {
        if (!isValidUuid(link?.guide_receipt_id)) {
          return { error: 'Una o más guías de despacho seleccionadas son inválidas.' }
        }
        const gid = link.guide_receipt_id.trim()
        if (seenGuides.has(gid)) {
          return { error: 'La selección contiene guías de despacho duplicadas.' }
        }
        seenGuides.add(gid)
      }
    } else {
      return { error: 'Solo se permiten vinculaciones documentales en recepciones GD o FA.' }
    }
  }

  const rpcName = requestedLinks.length > 0 ? 'create_purchase_receipt_with_links_db' : 'create_purchase_receipt_db'
  const rpcArgs: Record<string, unknown> = {
    p_company_id: companyId,
    p_purchase_order_id: data.purchase_order_id,
    p_receiving_type: data.receiving_type,
     p_warehouse_id: effectiveWarehouseId,
    p_notes: data.notes || null,
    p_document_type: headerDocType || null,
    p_document_number: data.document_number || null,
    p_document_date: data.document_date || null,
    p_items: data.items.map(it => ({
      purchase_order_item_id: it.purchase_order_item_id,
      quantity_received: Number(it.quantity_received || 0),
      quantity_rejected: Number(it.quantity_rejected || 0),
      quantity_missing: Number(it.quantity_missing || 0),
      location_id: it.location_id || null,
      lot_number: it.lot_number || null,
      expiration_date: it.expiration_date || null,
      condition: it.condition || 'CONFORME',
      notes: it.notes || null,
      rejection_reason: it.rejection_reason || null,
      difference_reason: it.difference_reason || null
    })),
     p_user_id: user.id,
     p_idempotency_key: data.idempotency_key,
     p_attachment: data.attachment ? {
       document_type: data.document_type,
       storage_bucket: data.attachment.storage_bucket || 'recepciones',
       storage_path: data.attachment.storage_path || null,
       file_name: data.attachment.file_name,
       file_size: data.attachment.file_size,
       mime_type: data.attachment.mime_type,
       notes: data.attachment.notes || null,
     } : null,
  }
  if (requestedLinks.length > 0) {
    rpcArgs.p_document_links = requestedLinks.map(link => ({
      guide_receipt_id: link.guide_receipt_id ?? null,
      invoice_receipt_id: link.invoice_receipt_id ?? null,
      cxp_invoice_id: link.cxp_invoice_id ?? null,
      bsale_third_party_document_id: link.bsale_third_party_document_id ?? null,
      invoice_folio: link.invoice_folio ?? null,
      invoice_dte_code: normalizeDteCode(link.invoice_dte_code),
      notes: link.notes ?? null,
    }))
  }

  const { data: result, error } = await db.rpc(rpcName, rpcArgs)

  if (error) {
    console.error('createPurchaseReceipt error:', error)
    return { error: error.message }
  }

  const r = result as { success: boolean; error?: string; receipt_id?: string; receipt_number?: string }
  if (!r.success) return { error: r.error || 'Error al guardar recepción' }
  if (requestedLinks.length > 0) {
    revalidatePath('/dashboard/cuentas-por-pagar')
  }

  const settings = await getPurchaseReceiptSyncSettings(companyId)
  if (settings.enabled && settings.autoSyncEnabled) {
    try {
      const bsale = await syncPurchaseReceipt(companyId, user.id, r.receipt_id!)
       return { success: true, receipt_id: r.receipt_id, receipt_number: r.receipt_number, bsale: redactBsaleStatus(bsale, canViewEconomics) }
    } catch (syncError) {
      return {
        success: true,
        receipt_id: r.receipt_id,
        receipt_number: r.receipt_number,
         bsale: { status: 'RECONCILIATION_REQUIRED' as const, operationId: '', receptionId: null, error: syncError instanceof Error ? syncError.message : 'No se pudo iniciar la sincronización BSale.', payload: null },
      }
    }
  }
  return {
    success: true,
    receipt_id: r.receipt_id,
    receipt_number: r.receipt_number,
    bsale: { status: 'PENDING' as const, operationId: null, receptionId: null, error: null, payload: null },
  }
}

export async function getPurchaseReceiptBsaleStatus(receiptId: string) {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const status = await getPurchaseReceiptOperation(authorization.companyId, receiptId, authorization.user.id)
  return redactBsaleStatus(status, await hasWmsPermission(authorization.user.id, 'adquisiciones.po.view'))
}

export async function reconcilePurchaseReceiptBsale(operationId: string) {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const status = await reconcilePurchaseReceiptOperation(authorization.companyId, authorization.user.id, operationId)
  return redactBsaleStatus(status, await hasWmsPermission(authorization.user.id, 'adquisiciones.po.view'))
}

export async function syncPurchaseReceiptBsale(receiptId: string) {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  if (!await receiptBelongsToCompany(receiptId, authorization.companyId)) {
    return { status: 'FAILED' as const, operationId: '', receptionId: null, error: 'Recepción no encontrada', payload: null }
  }
  const status = await syncPurchaseReceipt(authorization.companyId, authorization.user.id, receiptId)
  return redactBsaleStatus(status, await hasWmsPermission(authorization.user.id, 'adquisiciones.po.view'))
}

export interface KardexMovement {
  id: string
  product_id: string
  product_sku: string
  product_description: string
  warehouse_id: string
  warehouse_name: string
  location_id: string | null
  location_code: string | null
  movement_type: 'IN' | 'OUT' | 'ADJUSTMENT' | 'TRANSFER_IN' | 'TRANSFER_OUT'
  source_type: string
  source_id: string
  quantity: number
  unit_cost: number | null
  total_cost: number | null
  lot_number: string | null
  expiration_date: string | null
  movement_date: string
  notes: string | null
}

export async function getKardexMovements(productId?: string): Promise<KardexMovement[]> {
  const { companyId } = await requireWmsPermission('logistica.kardex.view')

  const db = logDb()
  let query = db
    .from('kardex_movements')
    .select(`
      id, product_id, warehouse_id, location_id,
      movement_type, source_type, source_id,
      quantity, unit_cost, total_cost,
      lot_number, expiration_date, movement_date, notes
    `)
    .eq('company_id', companyId)
    .order('movement_date', { ascending: true })

  if (productId) {
    query = query.eq('product_id', productId)
  }

  const { data, error } = await query.limit(500)

  if (error) {
    console.error('getKardexMovements error:', error)
    return []
  }

  if (!data || data.length === 0) return []

  // Fetch products, warehouses, and locations to map descriptions
  const productIds = Array.from(new Set(data.map(d => d.product_id)))
  const warehouseIds = Array.from(new Set(data.map(d => d.warehouse_id)))
  const locationIds = Array.from(new Set(data.map(d => d.location_id).filter(Boolean)))

  const adq = adqDb()
  const [productsRes, warehousesRes, locationsRes] = await Promise.all([
    adq.from('products').select('id, sku, description').in('id', productIds),
    adq.from('warehouses').select('id, name').in('id', warehouseIds),
    db.from('locations').select('id, code').in('id', locationIds)
  ])

  const productMap = new Map(productsRes.data?.map(p => [p.id, p]) ?? [])
  const warehouseMap = new Map(warehousesRes.data?.map(w => [w.id, w.name]) ?? [])
  const locationMap = new Map(locationsRes.data?.map(l => [l.id, l.code]) ?? [])

  return data.map(m => {
    const prod = productMap.get(m.product_id)
    return {
      id: m.id,
      product_id: m.product_id,
      product_sku: prod?.sku || 'SKU Desconocido',
      product_description: prod?.description || 'Producto Desconocido',
      warehouse_id: m.warehouse_id,
      warehouse_name: warehouseMap.get(m.warehouse_id) || 'Almacén Desconocido',
      location_id: m.location_id,
      location_code: m.location_id ? locationMap.get(m.location_id) || null : null,
      movement_type: m.movement_type,
      source_type: m.source_type,
      source_id: m.source_id,
      quantity: Number(m.quantity),
      unit_cost: m.unit_cost ? Number(m.unit_cost) : null,
      total_cost: m.total_cost ? Number(m.total_cost) : null,
      lot_number: m.lot_number,
      expiration_date: m.expiration_date,
      movement_date: m.movement_date,
      notes: m.notes
    }
  })
}

export interface StockItem {
  product_id: string
  product_sku: string
  product_description: string
  warehouse_id: string
  warehouse_name: string
  location_id: string | null
  location_code: string | null
  location_name: string | null
  aisle: string | null
  rack: string | null
  level: string | null
  position: string | null
  lot_number: string | null
  expiration_date: string | null
  quantity: number
  unit_cost: number | null
}

export async function getStockSummary(): Promise<StockItem[]> {
  const { companyId } = await requireWmsPermission('logistica.stock.view')

  const db = logDb()
  const { data: stockItems, error } = await db
    .from('v_stock_by_location')
    .select('product_id, warehouse_id, location_id, lot_number, expiration_date, quantity, max_unit_cost')
    .eq('company_id', companyId)
    .limit(1000)

  if (error) {
    console.error('getStockSummary error:', error)
    return []
  }

  if (!stockItems || stockItems.length === 0) return []

  // Join product and warehouse details
  const productIds = Array.from(new Set(stockItems.map(d => d.product_id)))
  const warehouseIds = Array.from(new Set(stockItems.map(d => d.warehouse_id)))
  const locationIds = Array.from(new Set(stockItems.map(d => d.location_id).filter(Boolean)))

  const adq = adqDb()
  const [productsRes, warehousesRes, locationsRes] = await Promise.all([
    adq.from('products').select('id, sku, description').in('id', productIds),
    adq.from('warehouses').select('id, name').in('id', warehouseIds),
    db.from('locations').select('id, code, name, aisle, rack, level, position').in('id', locationIds)
  ])

  const productMap = new Map(productsRes.data?.map(p => [p.id, p]) ?? [])
  const warehouseMap = new Map(warehousesRes.data?.map(w => [w.id, w.name]) ?? [])
  const locationMap = new Map(locationsRes.data?.map(l => [l.id, l]) ?? [])

  return stockItems.map(item => {
    const prod = productMap.get(item.product_id)
    return {
      product_id: item.product_id,
      product_sku: prod?.sku || 'SKU Desconocido',
      product_description: prod?.description || 'Producto Desconocido',
      warehouse_id: item.warehouse_id,
      warehouse_name: warehouseMap.get(item.warehouse_id) || 'Almacén Desconocido',
      location_id: item.location_id,
      location_code: item.location_id ? locationMap.get(item.location_id)?.code || null : null,
      location_name: item.location_id ? locationMap.get(item.location_id)?.name || null : null,
      aisle: item.location_id ? locationMap.get(item.location_id)?.aisle || null : null,
      rack: item.location_id ? locationMap.get(item.location_id)?.rack || null : null,
      level: item.location_id ? locationMap.get(item.location_id)?.level || null : null,
      position: item.location_id ? locationMap.get(item.location_id)?.position || null : null,
      lot_number: item.lot_number,
      expiration_date: item.expiration_date,
      quantity: Number(item.quantity),
      unit_cost: item.max_unit_cost ? Number(item.max_unit_cost) : null
    }
  })
}

export async function getReceiptDocumentSignedUrl(documentId: string) {
  const startedAt = performance.now()
  const measure = (phase: string, phaseStartedAt: number) => {
    if (process.env.NODE_ENV === 'development') console.info(`[receipt-document] ${documentId} ${phase} ${Math.round(performance.now() - phaseStartedAt)}ms`)
  }
  const authStartedAt = performance.now()
  const authorization = await requireWmsPermission('logistica.receptions.create')
  measure('authorization', authStartedAt)
  const companyId = authorization.companyId

  const logistica = logDb()

  if (!documentId || typeof documentId !== 'string') return { error: 'Identificador de documento inválido' }

  const documentQueryStartedAt = performance.now()
  const { data: document, error: documentError } = await logistica
    .from('receipt_documents')
    .select('id, company_id, receipt_id, document_type, document_number, storage_bucket, storage_path, file_name, mime_type')
    .eq('id', documentId)
    .maybeSingle()
  measure('document-query', documentQueryStartedAt)

  if (documentError) {
    console.error('getReceiptDocumentSignedUrl document error:', documentError)
    return { error: 'Error al validar el documento' }
  }

  if (!document) return { error: 'Documento no encontrado' }
  if (document.company_id !== companyId) return { error: 'Acceso denegado al documento' }
  if (!document.storage_path) return { error: 'Este documento no tiene un archivo adjunto disponible' }
  if (document.storage_bucket !== RECEIPT_DOCUMENT_BUCKET) return { error: 'El documento no pertenece al bucket autorizado' }
  const mimeType = document.mime_type || inferReceiptDocumentMimeType(document.file_name, document.storage_path)
  if (!mimeType || !RECEIPT_DOCUMENT_MIME_TYPES.has(mimeType)) return { error: 'Tipo de archivo no permitido para previsualización' }

  const expectedPrefix = `${companyId}/`
  if (!document.storage_path.startsWith(expectedPrefix) || document.storage_path.includes('..') || document.storage_path.includes('//')) {
    return { error: 'Ruta de almacenamiento inválida' }
  }

  const receiptQueryStartedAt = performance.now()
  const { data: receipt, error: receiptError } = await logistica
    .from('purchase_receipts')
    .select('id, company_id, purchase_order_id')
    .eq('id', document.receipt_id)
    .maybeSingle()
  measure('receipt-query', receiptQueryStartedAt)

  if (receiptError) {
    console.error('getReceiptDocumentSignedUrl receipt error:', receiptError)
    return { error: 'Error al validar la recepción' }
  }

  if (!receipt) return { error: 'Recepción no encontrada' }
  if (receipt.company_id !== companyId) return { error: 'Acceso denegado a la recepción' }

  const adquisiciones = adqDb()
  const purchaseOrderQueryStartedAt = performance.now()
  const { data: purchaseOrder, error: poError } = await adquisiciones
    .from('purchase_orders')
    .select('id, company_id')
    .eq('id', receipt.purchase_order_id)
    .maybeSingle()
  measure('purchase-order-query', purchaseOrderQueryStartedAt)

  if (poError) {
    console.error('getReceiptDocumentSignedUrl purchase order error:', poError)
    return { error: 'Error al validar la orden de compra' }
  }

  if (!purchaseOrder || purchaseOrder.company_id !== companyId) {
    return { error: 'Acceso denegado a la orden de compra' }
  }

  const expiresIn = 300
  const storage = logistica.storage.from(RECEIPT_DOCUMENT_BUCKET)
  const signedUrlsStartedAt = performance.now()
  const [{ data: signedData, error: signedError }, { data: downloadData, error: downloadError }] = await Promise.all([
    storage.createSignedUrl(document.storage_path, expiresIn),
    storage.createSignedUrl(document.storage_path, expiresIn, { download: document.file_name || true }),
  ])
  measure('signed-urls', signedUrlsStartedAt)

  if (signedError || downloadError || !signedData?.signedUrl || !downloadData?.signedUrl) {
    console.error('getReceiptDocumentSignedUrl storage error:', signedError || downloadError)
    return { error: 'No se pudo generar el enlace temporal del documento' }
  }

  if (process.env.NODE_ENV === 'development') console.info(`[receipt-document] ${documentId} total ${Math.round(performance.now() - startedAt)}ms`)
  return {
    signedUrl: signedData.signedUrl,
    downloadUrl: downloadData.signedUrl,
    fileName: document.file_name || `documento-${document.id}`,
    mimeType,
    expiresIn
  }
}

export async function attachReceiptDocument(formData: FormData): Promise<{ success: true; document: ReceiptDocumentAttachment } | { error: string }> {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const receiptId = String(formData.get('receipt_id') || '')
  const notes = String(formData.get('notes') || '').trim().slice(0, 2000)
  const file = formData.get('file')

  if (!receiptId || !/^[0-9a-f-]{36}$/i.test(receiptId)) return { error: 'Recepción inválida.' }
  if (!(file instanceof File) || file.size <= 0) return { error: 'Seleccione un archivo.' }
  if (file.size > 20 * 1024 * 1024) return { error: 'El archivo supera el límite permitido de 20 MB.' }
  if (!RECEIPT_DOCUMENT_MIME_TYPES.has(file.type)) return { error: 'Tipo de archivo no permitido. Solo se aceptan PDF, JPEG, PNG y WebP.' }

  const db = logDb()
  const { data: receipt, error: receiptError } = await db
    .from('purchase_receipts')
    .select('id, company_id, document_type, document_number')
    .eq('id', receiptId)
    .eq('company_id', authorization.companyId)
    .maybeSingle()
  if (receiptError || !receipt) return { error: 'Recepción no encontrada o no autorizada.' }

  const documentType = ['GD', 'FA'].includes(receipt.document_type) ? receipt.document_type : 'OTRO'
  const safeName = file.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9.-]/g, '_').slice(-160) || 'documento'
  const storagePath = `${authorization.companyId}/purchase-receipts/${receiptId}/${Date.now()}-${safeName}`
  const storage = db.storage.from(RECEIPT_DOCUMENT_BUCKET)
  const { error: uploadError } = await storage.upload(storagePath, Buffer.from(await file.arrayBuffer()), {
    cacheControl: '3600',
    contentType: file.type,
    upsert: false,
  })
  if (uploadError) return { error: 'No se pudo guardar el archivo.' }

  const { data: document, error: documentError } = await db
    .from('receipt_documents')
    .insert({
      company_id: authorization.companyId,
      receipt_id: receiptId,
      document_type: documentType,
      document_number: receipt.document_number || null,
      file_url: null,
      storage_bucket: RECEIPT_DOCUMENT_BUCKET,
      storage_path: storagePath,
      file_name: file.name,
      file_size: file.size,
      mime_type: file.type,
      notes: notes || null,
      created_by: authorization.user.id,
    })
    .select('id, document_type, document_number, file_name, mime_type, storage_path')
    .single()

  if (documentError || !document) {
    const { error: cleanupError } = await storage.remove([storagePath])
    if (cleanupError) console.error('attachReceiptDocument cleanup error:', cleanupError)
    console.error('attachReceiptDocument insert error:', documentError)
    return { error: 'No se pudo registrar el documento. El archivo no fue conservado.' }
  }

  return {
    success: true,
    document: {
      id: document.id,
      document_type: document.document_type,
      document_number: document.document_number,
      file_name: document.file_name,
      mime_type: document.mime_type,
      has_file: Boolean(document.storage_path),
    },
  }
}

export async function searchLinkableInvoiceCandidates(params: {
  supplierId: string
  purchaseOrderId?: string | null
  search?: string | null
}): Promise<{ candidates: LinkableInvoiceCandidate[]; migrationPending?: boolean; error?: string }> {
  const { authorization, canViewEconomics, canViewReceiptAmounts } = await authorizeReceiptForm()
  if (!isValidUuid(params.supplierId)) {
    return { candidates: [], error: 'Proveedor inválido.' }
  }
  const purchaseOrderId = params.purchaseOrderId && isValidUuid(params.purchaseOrderId)
    ? params.purchaseOrderId.trim()
    : null

  const db = await userLogisticaClient()
  const { data, error } = await db.rpc('search_linkable_invoice_candidates', {
    p_company_id: authorization.companyId,
    p_supplier_id: params.supplierId.trim(),
    p_purchase_order_id: purchaseOrderId,
    p_search: params.search?.trim() || null,
  })

  if (error) {
    if (isMissingLinkMigrationError(error)) {
      return { candidates: [], migrationPending: true }
    }
    console.error('searchLinkableInvoiceCandidates error:', error)
    return { candidates: [], error: 'No se pudieron buscar facturas candidatas.' }
  }

  const canViewAmounts = canViewEconomics || canViewReceiptAmounts
  const candidates = ((data ?? []) as LinkableInvoiceCandidate[]).map(item => ({
    ...item,
    total_amount: item.total_amount != null ? Number(item.total_amount) : null,
  }))
  return { candidates: redactInvoiceCandidateAmounts(candidates, canViewAmounts) }
}

export async function searchLinkableGuideCandidates(params: {
  supplierId: string
  purchaseOrderId?: string | null
  search?: string | null
}): Promise<{ candidates: LinkableGuideCandidate[]; migrationPending?: boolean; error?: string }> {
  const { authorization, canViewEconomics, canViewReceiptAmounts } = await authorizeReceiptForm()
  if (!isValidUuid(params.supplierId)) {
    return { candidates: [], error: 'Proveedor inválido.' }
  }
  const purchaseOrderId = params.purchaseOrderId && isValidUuid(params.purchaseOrderId)
    ? params.purchaseOrderId.trim()
    : null

  const db = await userLogisticaClient()
  const { data, error } = await db.rpc('search_linkable_guide_candidates', {
    p_company_id: authorization.companyId,
    p_supplier_id: params.supplierId.trim(),
    p_purchase_order_id: purchaseOrderId,
    p_search: params.search?.trim() || null,
  })

  if (error) {
    if (isMissingLinkMigrationError(error)) {
      return { candidates: [], migrationPending: true }
    }
    console.error('searchLinkableGuideCandidates error:', error)
    return { candidates: [], error: 'No se pudieron buscar guías de despacho candidatas.' }
  }

  const canViewAmounts = canViewEconomics || canViewReceiptAmounts
  const candidates = ((data ?? []) as LinkableGuideCandidate[]).map(item => ({
    ...item,
    receipt_total_gross: item.receipt_total_gross != null ? Number(item.receipt_total_gross) : null,
  }))
  return { candidates: redactGuideCandidateAmounts(candidates, canViewAmounts) }
}

export async function linkReceiptDocuments(params: {
  links: ReceiptDocumentLinkInput[]
  idempotencyKey?: string | null
}): Promise<{
  success: boolean
  idempotent?: boolean
  created_count?: number
  existing_count?: number
  error?: string
}> {
  const authorization = await requireWmsPermission('logistica.receptions.create')
  const validation = validatePostReceiptLinkInputs(params.links)
  if (!validation.ok) {
    return { success: false, error: validation.error }
  }

  const idempotencyKey = params.idempotencyKey && isValidUuid(params.idempotencyKey)
    ? params.idempotencyKey.trim()
    : null

  const db = await userLogisticaClient()
  const { data, error } = await db.rpc('link_receipt_documents', {
    p_company_id: authorization.companyId,
    p_links: validation.normalized,
    p_idempotency_key: idempotencyKey,
  })

  if (error) {
    if (isMissingLinkMigrationError(error)) {
      return {
        success: false,
        error: 'La vinculación documental requiere aplicar la migración pendiente de base de datos.',
      }
    }
    console.error('linkReceiptDocuments error:', error)
    return { success: false, error: error.message || 'No se pudo registrar la vinculación documental.' }
  }

  const result = (data ?? {}) as {
    success?: boolean
    idempotent?: boolean
    created_count?: number
    existing_count?: number
  }
  if (result.success ?? true) {
    revalidatePath('/dashboard/cuentas-por-pagar')
  }
  return {
    success: Boolean(result.success ?? true),
    idempotent: Boolean(result.idempotent),
    created_count: Number(result.created_count ?? 0),
    existing_count: Number(result.existing_count ?? 0),
  }
}

export async function unlinkReceiptDocument(params: {
  linkId: string
  reason: string
}): Promise<{
  success: boolean
  idempotent?: boolean
  error?: string
}> {
  const authorization = await requireWmsPermission('system.admin')
  if (!isValidUuid(params.linkId)) {
    return { success: false, error: 'Identificador de vinculación inválido.' }
  }
  const reasonCheck = validateUnlinkReason(params.reason)
  if (!reasonCheck.ok) {
    return { success: false, error: reasonCheck.error }
  }

  const db = await userLogisticaClient()
  const { data, error } = await db.rpc('unlink_receipt_document', {
    p_company_id: authorization.companyId,
    p_link_id: params.linkId.trim(),
    p_reason: reasonCheck.reason,
  })

  if (error) {
    if (isMissingLinkMigrationError(error)) {
      return {
        success: false,
        error: 'La desvinculación documental requiere aplicar la migración pendiente de base de datos.',
      }
    }
    console.error('unlinkReceiptDocument error:', error)
    return { success: false, error: error.message || 'No se pudo desvincular el documento.' }
  }

  const result = (data ?? {}) as { success?: boolean; idempotent?: boolean }
  if (result.success ?? true) {
    revalidatePath('/dashboard/cuentas-por-pagar')
  }
  return {
    success: Boolean(result.success ?? true),
    idempotent: Boolean(result.idempotent),
  }
}
