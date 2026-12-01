'use server'

import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { getActiveCompanyId } from '@/app/actions/companies'
import { syncProductSupplierMappings } from '@/lib/integraciones/bsale-auto-mapping'
import { calculatePurchaseOrderTotals } from '@/lib/adquisiciones/purchase-order-totals'

const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!

function adqAdmin() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    db: { schema: 'adquisiciones' }, auth: { autoRefreshToken: false, persistSession: false },
  })
}

function erpAdmin() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

function logisticaAdmin() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    db: { schema: 'logistica' }, auth: { autoRefreshToken: false, persistSession: false },
  })
}

// Legacy RPCs and bulk inserts do not always identify the failing row. In that
// case show the submitted products as candidates rather than inventing a cause.
async function traditionalLineError(db: ReturnType<typeof adqAdmin>, companyId: string, items: Array<{ product_id?: string | null; product_description?: string | null }>, message: string, details?: string | null) {
  const ids = [...new Set(items.map(item => item.product_id).filter((id): id is string => Boolean(id)))]
  if (!ids.length) return message
  try {
    const { data, error } = await db.from('products').select('id, sku, description').eq('company_id', companyId).in('id', ids)
    if (error || !data?.length) return message
    const byId = new Map(data.map((product: { id: string; sku: string | null; description: string | null }) => [product.id, product]))
    const evidence = `${message} ${details ?? ''}`
    const identified = ids.filter(id => evidence.includes(id))
    const candidates = (identified.length ? identified : ids).flatMap(id => {
      const product = byId.get(id) as { id: string; sku: string | null; description: string | null } | undefined
      if (!product) return []
      return [`${product.sku || 'SKU no disponible'} — ${product.description || items.find(item => item.product_id === id)?.product_description || 'Sin nombre'}`]
    })
    if (!candidates.length) return message
    return `${message} ${identified.length ? 'Producto indicado por el error' : 'Productos enviados; no se pudo determinar la línea causante'}: ${candidates.join('; ')}.`
  } catch {
    return message
  }
}

async function isCommercialReceiptsBackendEnabled(): Promise<boolean> {
  try {
    const { error } = await logisticaAdmin()
      .from('purchase_receipt_items')
      .select('commercial_confirmed_snapshot_id')
      .limit(0)
    return !error
  } catch {
    return false
  }
}

export interface PurchaseOrder {
  id: string
  correlative: string
  issue_date: string
  required_date: string | null
  supplier_id: string
  source_type: 'MANUAL' | 'REPLENISHMENT'
  supplier_name: string
  supplier_rut: string | null
  warehouse_id: string | null
  warehouse_name: string | null
  po_type: string
  currency: string
  payment_terms: string | null
  requested_by: string
  requester_name: string
  authorized_by: string | null
  authorized_name: string | null
  notes: string | null
  net_total: number
  discount_total: number
  tax_total: number
  exempt_total: number
  grand_total: number
  status: string
  receipt_status: string | null
  invoice_status: string | null
  email_sent_at: string | null
  cancel_reason: string | null
  closed_with_pending: boolean
  closure_reason: string | null
  closed_at: string | null
  closed_by: string | null
  created_at: string
  updated_at: string
}

export interface PurchaseOrderInvoiceDocument {
  id: string
  document_number: string | null
  file_name: string | null
  mime_type: string | null
  has_file: boolean
}

export type PurchaseOrderInvoiceSummaries = Record<string, PurchaseOrderInvoiceDocument[]>

type PurchaseOrderReadAuthorization = { userId: string; companyId: string }

async function authorizePurchaseOrderRead(): Promise<PurchaseOrderReadAuthorization | null> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null

  const companyId = await getActiveCompanyId(user)
  if (!companyId) return null

  const admin = erpAdmin()
  const [{ data: profile, error: profileError }, { data: company, error: companyError }, permission] = await Promise.all([
    admin.schema('portal').from('users').select('id, is_active, deleted_at').eq('id', user.id).maybeSingle(),
    admin.schema('core').from('companies').select('id, is_active').eq('id', companyId).maybeSingle(),
    supabase.rpc('user_has_permission', { p_user_id: user.id, p_permission_code: 'adquisiciones.po.view' }),
  ])
  if (profileError || companyError || !profile?.is_active || profile.deleted_at || !company?.is_active || permission.error || permission.data !== true) return null
  return { userId: user.id, companyId }
}

export interface PurchaseOrderItem {
  id: string
  line_number: number
  item_type: string
  product_id: string | null
  product_description: string
  unit: string | null
  quantity: number
  // Optional until the detail RPC exposes the new columns. NULL factor is historical/unknown.
  purchase_unit_snapshot?: string | null
  purchase_unit_factor_snapshot?: number | null
  product_supplier_mapping_id?: string | null
  commercial_unit_price_snapshot?: number | string | null
  commercial_gross_amount_snapshot?: number | string | null
  commercial_quantity?: number | null
  unit_price: number
  discount_percent: number
  discount_unit_amount?: number
  discount_amount: number
  tax_rate: number
  tax_amount: number
  line_total: number
  warehouse_id: string | null
  warehouse_name: string | null
  cost_center: string | null
  required_date: string | null
  notes: string | null
  quantity_received: number
  quantity_pending: number
  lot_number: string | null
  expiration_date: string | null
  sku?: string | null
}

export interface PurchaseOrderDetail {
  po: {
    id: string
    correlative: string
    issue_date: string
    required_date: string | null
    supplier_id: string
    source_type: 'MANUAL' | 'REPLENISHMENT'
    supplier_name: string
    supplier_rut: string | null
    supplier_contact: string | null
    supplier_email: string | null
    supplier_phone: string | null
    supplier_address: string | null
    warehouse_id: string | null
    warehouse_name: string | null
    po_type: string
    currency: string
    payment_terms: string | null
    requested_by: string
    requester_name: string
    requester_email: string | null
    authorized_by: string | null
    authorized_name: string | null
    authorized_position: string | null
    notes: string | null
    net_total: number
    discount_total: number
    tax_total: number
    exempt_total: number
    grand_total: number
    status: string
    commercial_managed?: boolean | null
    commercial_receipt_enabled?: boolean | null
    receipt_status: string | null
    invoice_status: string | null
    cancel_reason: string | null
    cancelled_at: string | null
    closed_with_pending: boolean
    closure_reason: string | null
    closed_at: string | null
    closed_by: string | null
    email_sent_at: string | null
    supplier_email_snapshot: string | null
    created_at: string
    updated_at: string
    company_name?: string | null
    company_rut?: string | null
    company_logo_url?: string | null
    company_phone?: string | null
    company_email?: string | null
    company_address?: string | null
    company_giro?: string | null
    company_region?: string | null
    company_comuna?: string | null
    company_city?: string | null
    company_purchase_terms?: string | null
    company_document_footer?: string | null
  }
  items: PurchaseOrderItem[]
}

export type PurchaseOrderDocumentSource = 'CURRENT' | 'ORIGINAL_SENT' | 'CONFIRMED'

export interface PurchaseOrderDocumentDetail extends PurchaseOrderDetail {
  items: (PurchaseOrderItem & { sku: string | null })[]
  document_source: PurchaseOrderDocumentSource
  snapshot_id?: string
  generated_from_persisted_data: true
}

export interface PurchaseOrderFilters {
  operational_view?: PurchaseOrderOperationalView
  search?: string
  status?: string
  supplier_id?: string
  po_type?: string
  date_from?: string
  date_to?: string
  page?: number
  pageSize?: number
}

export type PurchaseOrderOperationalView = 'PENDING' | 'RECEIVED' | 'CLOSED' | 'CANCELLED' | 'ALL'

export interface PurchaseOrderIndicators {
  pending_count: number
  pending_amount: number
  received_order_count: number
  received_amount: number
  received_since: string
}

export interface PendingPurchaseOrderReportLine {
  purchase_order_id: string
  purchase_order_item_id: string
  correlative: string
  issue_date: string
  supplier_id: string
  supplier_name: string
  status: string
  line_number: number
  sku: string | null
  description: string
  unit: string | null
  quantity_ordered: number
  quantity_received: number
  quantity_pending: number
}

export interface PendingPurchaseOrdersReport {
  company_id: string
  company_name: string | null
  generated_at: string
  total_orders: number
  total_lines: number
  data: PendingPurchaseOrderReportLine[]
}

const ISSUED_PURCHASE_ORDER_STATUSES = new Set([
  'EMITIDA',
  'APROBADA',
  'ENVIADA_PROVEEDOR',
  'CONFIRMADA',
  'FACTURADA_PARCIAL',
  'FACTURADA_TOTAL',
])

type PendingPurchaseOrderReportResult = PendingPurchaseOrdersReport | { error: string }

async function fetchAllPurchaseOrderRows<T>(
  queryFactory: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = []
  const pageSize = 1000
  for (let from = 0; ; from += pageSize) {
    const result = await queryFactory(from, from + pageSize - 1)
    if (result.error) throw new Error(result.error.message)
    const page = result.data ?? []
    rows.push(...page)
    if (page.length < pageSize) return rows
  }
}

function chunkPurchaseOrderReportIds(ids: string[], size = 500): string[][] {
  const chunks: string[][] = []
  for (let index = 0; index < ids.length; index += size) chunks.push(ids.slice(index, index + size))
  return chunks
}

/** Returns the complete, non-monetary read model used by the pending-receipt report. */
export async function getPendingPurchaseOrdersReport(): Promise<PendingPurchaseOrderReportResult> {
  const startedAt = performance.now()
  const authorization = await authorizePurchaseOrderRead()
  if (!authorization) return { error: 'No autorizado para consultar órdenes de compra' }

  try {
    const db = adqAdmin()
    const dataStartedAt = performance.now()
    const [companyResult, purchaseOrders] = await Promise.all([
      erpAdmin().schema('core').from('companies').select('id, business_name').eq('id', authorization.companyId).eq('is_active', true).maybeSingle(),
      fetchAllPurchaseOrderRows<{
        id: string
        correlative: string
        issue_date: string
        supplier_id: string
        status: string
      }>(from => db
        .from('purchase_orders')
        .select('id, correlative, issue_date, supplier_id, status')
        .eq('company_id', authorization.companyId)
        .eq('is_active', true)
        .in('status', Array.from(ISSUED_PURCHASE_ORDER_STATUSES))
        .order('correlative', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + 999)
        .then(result => ({ data: result.data as {
          id: string
          correlative: string
          issue_date: string
          supplier_id: string
          status: string
        }[] | null, error: result.error }))),
    ])

    if (companyResult.error || !companyResult.data) return { error: 'No se pudo validar la empresa activa' }

    const orderRows = purchaseOrders
    if (orderRows.length === 0) {
      if (process.env.NODE_ENV === 'development') {
        console.debug('[pending-po-report-source]', {
          authorization_ms: Math.round(dataStartedAt - startedAt),
          data_ms: Math.round(performance.now() - dataStartedAt),
          transform_ms: 0,
          estimated_supabase_queries: 7,
          orders: 0,
          lines: 0,
        })
      }
      return {
        company_id: authorization.companyId,
        company_name: companyResult.data.business_name,
        generated_at: new Date().toISOString(),
        total_orders: 0,
        total_lines: 0,
        data: [],
      }
    }

    const supplierIds = Array.from(new Set(orderRows.map(order => order.supplier_id)))
    const supplierQueries = chunkPurchaseOrderReportIds(supplierIds).map(ids => fetchAllPurchaseOrderRows<{ id: string; business_name: string | null }>(from => db
      .from('suppliers')
      .select('id, business_name')
      .eq('company_id', authorization.companyId)
      .in('id', ids)
      .order('id', { ascending: true })
      .range(from, from + 999)
      .then(result => ({ data: result.data, error: result.error }))))
    const supplierRowsPromise = Promise.all(supplierQueries).then(rows => rows.flat())
    const orderIds = new Set(orderRows.map(order => order.id))
    const itemQueries = chunkPurchaseOrderReportIds(Array.from(orderIds)).map(ids => fetchAllPurchaseOrderRows<{
        id: string
        po_id: string
        line_number: number
        product_id: string | null
        product_description: string
        unit: string | null
        quantity: number | string
        quantity_received: number | string | null
        quantity_pending: number | string | null
      }>(from => db
        .from('purchase_order_items')
        .select('id, po_id, line_number, product_id, product_description, unit, quantity, quantity_received, quantity_pending')
        .eq('company_id', authorization.companyId)
        .eq('is_active', true)
        .gt('quantity_pending', 0)
        .in('po_id', ids)
        .order('po_id', { ascending: true })
        .order('line_number', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + 999)
        .then(result => ({ data: result.data, error: result.error }))))
    const itemRowsPromise = Promise.all(itemQueries).then(rows => rows.flat())
    const [supplierRows, itemRows] = await Promise.all([supplierRowsPromise, itemRowsPromise])
    const supplierNameById = new Map(supplierRows.map(supplier => [supplier.id, supplier.business_name]))

    const productIds = Array.from(new Set(itemRows.map(item => item.product_id).filter((id): id is string => Boolean(id))))
    const productRows = (await Promise.all(chunkPurchaseOrderReportIds(productIds).map(ids => fetchAllPurchaseOrderRows<{ id: string; sku: string | null }>(from => db
      .from('products')
      .select('id, sku')
      .eq('company_id', authorization.companyId)
      .in('id', ids)
      .order('id', { ascending: true })
      .range(from, from + 999)
      .then(result => ({ data: result.data, error: result.error })))))).flat()
    const rowsLoadedAt = performance.now()
    const skuByProductId = new Map(productRows.map(product => [product.id, product.sku]))
    const orderById = new Map(orderRows.map(order => [order.id, order]))

    const data = itemRows
      .map(item => {
        const order = orderById.get(item.po_id)
        if (!order || !ISSUED_PURCHASE_ORDER_STATUSES.has(order.status)) return null
        const quantityPending = Number(item.quantity_pending ?? 0)
        if (!Number.isFinite(quantityPending) || quantityPending <= 0) return null
        return {
          purchase_order_id: order.id,
          purchase_order_item_id: item.id,
          correlative: order.correlative,
          issue_date: order.issue_date,
          supplier_id: order.supplier_id,
          supplier_name: supplierNameById.get(order.supplier_id) ?? 'Proveedor sin nombre',
          status: order.status,
          line_number: Number(item.line_number),
          sku: item.product_id ? skuByProductId.get(item.product_id) ?? null : null,
          description: item.product_description,
          unit: item.unit,
          quantity_ordered: Number(item.quantity),
          quantity_received: Number(item.quantity_received ?? 0),
          quantity_pending: quantityPending,
        } satisfies PendingPurchaseOrderReportLine
      })
      .filter((line): line is PendingPurchaseOrderReportLine => line !== null)
      .sort((left, right) =>
        left.supplier_name.localeCompare(right.supplier_name, 'es')
        || left.correlative.localeCompare(right.correlative, 'es', { numeric: true })
        || left.line_number - right.line_number
        || left.purchase_order_item_id.localeCompare(right.purchase_order_item_id),
      )

    if (process.env.NODE_ENV === 'development') {
      console.debug('[pending-po-report-source]', {
        authorization_ms: Math.round(dataStartedAt - startedAt),
        data_ms: Math.round(rowsLoadedAt - dataStartedAt),
        transform_ms: Math.round(performance.now() - rowsLoadedAt),
        estimated_supabase_queries: 7 + chunkPurchaseOrderReportIds(supplierIds).length + chunkPurchaseOrderReportIds(Array.from(orderIds)).length + chunkPurchaseOrderReportIds(productIds).length,
        orders: new Set(data.map(line => line.purchase_order_id)).size,
        lines: data.length,
      })
    }
    return {
      company_id: authorization.companyId,
      company_name: companyResult.data.business_name,
      generated_at: new Date().toISOString(),
      total_orders: new Set(data.map(line => line.purchase_order_id)).size,
      total_lines: data.length,
      data,
    }
  } catch (error) {
    console.error('getPendingPurchaseOrdersReport error:', error)
    return { error: 'No se pudo consultar las órdenes pendientes de recepción' }
  }
}

export interface AuthorizedPersonnel {
  id: string
  full_name: string
  position: string | null
  email: string | null
}

export interface DuplicateWarning {
  type: string
  message: string
  product_sku: string
}

export async function getPurchaseOrders(filters: PurchaseOrderFilters = {}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { data: [], total: 0 }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { data: [], total: 0 }

  const db = adqAdmin()
  const { data, error } = await db.rpc('get_purchase_orders', {
    p_filters: {
      operational_view: filters.operational_view || 'PENDING',
      search: filters.search || null,
      status: filters.status || null,
      supplier_id: filters.supplier_id || null,
      po_type: filters.po_type || null,
      date_from: filters.date_from || null,
      date_to: filters.date_to || null,
      page: filters.page ?? 1,
      page_size: filters.pageSize ?? 50,
    },
    p_user_id: user.id,
    p_company_id: companyId
  })
  if (error) {
    console.error('get_purchase_orders error:', error)
    return { data: [], total: 0 }
  }
  const result = data as { data: PurchaseOrder[]; total: number; page: number; page_size: number } | null
  if (!result) return { data: [], total: 0 }
  return { data: result.data ?? [], total: result.total ?? 0 }
}

export async function getPurchaseOrderIndicators(): Promise<PurchaseOrderIndicators | null> {
  const authorization = await authorizePurchaseOrderRead()
  if (!authorization) return null

  const { data, error } = await adqAdmin().rpc('get_purchase_order_indicators', {
    p_user_id: authorization.userId,
    p_company_id: authorization.companyId,
  })
  if (error || !data || typeof data !== 'object') {
    if (error) console.error('get_purchase_order_indicators error:', error)
    return null
  }
  return data as PurchaseOrderIndicators
}

export async function getPurchaseOrderInvoiceSummaries(poIds: string[]): Promise<PurchaseOrderInvoiceSummaries> {
  const authorization = await authorizePurchaseOrderRead()
  if (!authorization || !Array.isArray(poIds) || poIds.length === 0) return {}

  const ids = Array.from(new Set(poIds.filter(id => typeof id === 'string' && id.length > 0))).slice(0, 100)
  if (ids.length === 0) return {}

  const adq = adqAdmin()
  const { data: purchaseOrders, error: purchaseOrdersError } = await adq
    .from('purchase_orders')
    .select('id')
    .eq('company_id', authorization.companyId)
    .eq('is_active', true)
    .in('id', ids)
  if (purchaseOrdersError) {
    console.error('getPurchaseOrderInvoiceSummaries purchase orders error:', purchaseOrdersError)
    return {}
  }

  const authorizedPoIds = (purchaseOrders ?? []).map(order => order.id)
  if (authorizedPoIds.length === 0) return {}

  const logistica = logisticaAdmin()
  const { data: receipts, error: receiptsError } = await logistica
    .from('purchase_receipts')
    .select('purchase_order_id, status, receipt_documents(id, company_id, document_type, document_number, file_name, mime_type, storage_path)')
    .eq('company_id', authorization.companyId)
    .in('purchase_order_id', authorizedPoIds)
    .neq('status', 'CANCELLED')
  if (receiptsError) {
    console.error('getPurchaseOrderInvoiceSummaries receipts error:', receiptsError)
    return {}
  }

  const result: PurchaseOrderInvoiceSummaries = Object.fromEntries(authorizedPoIds.map(id => [id, []]))
  const seenByOrder = new Map<string, Set<string>>()
  for (const receipt of receipts ?? []) {
    const documents = Array.isArray(receipt.receipt_documents) ? receipt.receipt_documents : []
    const seen = seenByOrder.get(receipt.purchase_order_id) ?? new Set<string>()
    seenByOrder.set(receipt.purchase_order_id, seen)
    for (const document of documents) {
      if (document.company_id !== authorization.companyId || document.document_type !== 'FA' || seen.has(document.id)) continue
      seen.add(document.id)
      result[receipt.purchase_order_id] ??= []
      result[receipt.purchase_order_id].push({
        id: document.id,
        document_number: document.document_number,
        file_name: document.file_name,
        mime_type: document.mime_type,
        has_file: Boolean(document.storage_path),
      })
    }
  }
  return result
}

const PURCHASE_ORDER_INVOICE_BUCKET = 'recepciones'
const PURCHASE_ORDER_INVOICE_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])

function inferPurchaseOrderInvoiceMimeType(fileName: string | null, storagePath: string): string | null {
  const value = (fileName || storagePath).toLowerCase()
  if (value.endsWith('.pdf')) return 'application/pdf'
  if (value.endsWith('.jpg') || value.endsWith('.jpeg')) return 'image/jpeg'
  if (value.endsWith('.png')) return 'image/png'
  if (value.endsWith('.webp')) return 'image/webp'
  return null
}

export async function getPurchaseOrderInvoiceSignedUrl(documentId: string) {
  const authorization = await authorizePurchaseOrderRead()
  if (!authorization) return { error: 'No autorizado para consultar facturas de órdenes de compra' }
  if (!documentId || typeof documentId !== 'string') return { error: 'Identificador de documento inválido' }

  const logistica = logisticaAdmin()
  const { data: document, error: documentError } = await logistica
    .from('receipt_documents')
    .select('id, company_id, receipt_id, document_type, document_number, storage_bucket, storage_path, file_name, mime_type')
    .eq('id', documentId)
    .maybeSingle()
  if (documentError) {
    console.error('getPurchaseOrderInvoiceSignedUrl document error:', documentError)
    return { error: 'Error al validar la factura' }
  }
  if (!document || document.company_id !== authorization.companyId) return { error: 'Factura no encontrada o sin acceso' }
  if (document.document_type !== 'FA') return { error: 'El documento no es una factura' }
  if (!document.storage_path) return { error: 'Esta factura no tiene un archivo adjunto disponible' }
  if (document.storage_bucket !== PURCHASE_ORDER_INVOICE_BUCKET) return { error: 'El documento no pertenece al bucket autorizado' }

  const mimeType = document.mime_type || inferPurchaseOrderInvoiceMimeType(document.file_name, document.storage_path)
  if (!mimeType || !PURCHASE_ORDER_INVOICE_MIME_TYPES.has(mimeType)) return { error: 'Tipo de archivo no permitido para previsualización' }
  const expectedPrefix = `${authorization.companyId}/`
  if (!document.storage_path.startsWith(expectedPrefix) || document.storage_path.includes('..') || document.storage_path.includes('//')) {
    return { error: 'Ruta de almacenamiento inválida' }
  }

  const { data: receipt, error: receiptError } = await logistica
    .from('purchase_receipts')
    .select('id, company_id, purchase_order_id, status')
    .eq('id', document.receipt_id)
    .maybeSingle()
  if (receiptError) {
    console.error('getPurchaseOrderInvoiceSignedUrl receipt error:', receiptError)
    return { error: 'Error al validar la recepción de la factura' }
  }
  if (!receipt || receipt.company_id !== authorization.companyId || receipt.status === 'CANCELLED') return { error: 'La recepción de la factura no está disponible' }

  const { data: purchaseOrder, error: purchaseOrderError } = await adqAdmin()
    .from('purchase_orders')
    .select('id, company_id')
    .eq('id', receipt.purchase_order_id)
    .eq('company_id', authorization.companyId)
    .eq('is_active', true)
    .maybeSingle()
  if (purchaseOrderError) {
    console.error('getPurchaseOrderInvoiceSignedUrl purchase order error:', purchaseOrderError)
    return { error: 'Error al validar la orden de compra' }
  }
  if (!purchaseOrder) return { error: 'La factura no pertenece a una orden de compra autorizada' }

  const storage = logistica.storage.from(PURCHASE_ORDER_INVOICE_BUCKET)
  const expiresIn = 300
  const [{ data: signedData, error: signedError }, { data: downloadData, error: downloadError }] = await Promise.all([
    storage.createSignedUrl(document.storage_path, expiresIn),
    storage.createSignedUrl(document.storage_path, expiresIn, { download: document.file_name || true }),
  ])
  if (signedError || downloadError || !signedData?.signedUrl || !downloadData?.signedUrl) {
    console.error('getPurchaseOrderInvoiceSignedUrl storage error:', signedError || downloadError)
    return { error: 'No se pudo generar el enlace temporal de la factura' }
  }
  return {
    signedUrl: signedData.signedUrl,
    downloadUrl: downloadData.signedUrl,
    fileName: document.file_name || `factura-${document.id}`,
    mimeType,
    expiresIn,
  }
}

export async function getPurchaseOrderDetail(poId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null

  const companyId = await getActiveCompanyId()
  if (!companyId) return null

  const db = adqAdmin()
  if (process.env.NODE_ENV === 'development') console.time(`getPurchaseOrderDetail_${poId}`)
  const { data, error } = await db.rpc('get_purchase_order_detail', {
    p_po_id: poId,
    p_user_id: user.id,
    p_company_id: companyId,
  })
  if (process.env.NODE_ENV === 'development') console.timeEnd(`getPurchaseOrderDetail_${poId}`)
  if (error) {
    console.error('get_purchase_order_detail error:', error)
    return null
  }
  const detail = data as PurchaseOrderDetail | null
  if (!detail || !['EMITIDA', 'ENVIADA_PROVEEDOR', 'CONFIRMADA'].includes(detail.po.status)) return detail
  // The detail RPC predates commercial snapshots. Fail closed if the managed
  // state cannot be established, so downstream actions are never exposed.
  const [header, lines] = await Promise.all([
    db.from('purchase_orders').select('commercial_draft_revision').eq('id', poId).eq('company_id', companyId).maybeSingle(),
    db.from('purchase_order_items').select('id, purchase_unit_snapshot, purchase_unit_factor_snapshot, product_supplier_mapping_id, commercial_unit_price_snapshot').eq('po_id', poId).eq('company_id', companyId),
  ])
  detail.po.commercial_managed = header.error || lines.error || !header.data ? null : Number(header.data.commercial_draft_revision) > 0 || (lines.data ?? []).some(line => line.purchase_unit_factor_snapshot != null)
  if (detail.po.status === 'CONFIRMADA' && detail.po.commercial_managed) {
    const commercialLines = new Map((lines.data ?? []).map(line => [line.id, line]))
    if (detail.items.some(item => !commercialLines.has(item.id))) return null
    detail.items = detail.items.map(item => ({ ...item, ...commercialLines.get(item.id)! }))
    detail.po.commercial_receipt_enabled = await isCommercialReceiptsBackendEnabled()
  }
  return detail
}

function snapshotText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === 'string' ? value : String(value)
}

function snapshotNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : null
}

export async function getPurchaseOrderDocumentDetail(poId: string, requestedSource?: 'ORIGINAL_SENT' | 'CONFIRMED') {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const current = await getPurchaseOrderDetail(poId)
  if (!current) return { error: 'No se pudo obtener el detalle persistido de la OC' }

  const db = adqAdmin()
  const { data: confirmed, error: snapshotError } = await db
    .from('purchase_order_snapshots')
    .select('id, header_snapshot, items_snapshot')
    .eq('po_id', poId)
    .eq('company_id', companyId)
    .eq('snapshot_type', requestedSource ?? 'CONFIRMED')
    .maybeSingle()

  if (snapshotError) {
    console.error('get_purchase_order_document_detail snapshot error:', snapshotError)
    return { error: 'No se pudo obtener la versión documental de la OC' }
  }

  if (!confirmed) {
    if (requestedSource) return { error: 'La versión documental solicitada no está disponible.' }
    if (current.po.status === 'CONFIRMADA' && current.po.commercial_managed) return { error: 'La orden comercial confirmada no tiene snapshot documental.' }
    const [{ data: persistedLines, error: linesError }, { data: documentHeader, error: documentHeaderError }] = await Promise.all([db.from('purchase_order_items')
      .select('id, purchase_unit_snapshot, purchase_unit_factor_snapshot, product_supplier_mapping_id, commercial_unit_price_snapshot, commercial_gross_amount_snapshot')
      .eq('po_id', poId).eq('company_id', companyId), db.from('purchase_orders').select('commercial_draft_revision').eq('id', poId).eq('company_id', companyId).maybeSingle()])
    if (linesError || documentHeaderError || !documentHeader || !persistedLines || current.items.some(item => !persistedLines.some(line => line.id === item.id))) return { error: 'No se pudieron obtener las líneas documentales persistidas.' }
    const persistedById = new Map(persistedLines.map(line => [line.id, line]))
    const productIds = current.items.map(item => item.product_id).filter((id): id is string => Boolean(id))
    const { data: products } = productIds.length > 0
      ? await db.from('products').select('id, sku').in('id', productIds).eq('company_id', companyId)
      : { data: [] as { id: string; sku: string | null }[] }
    const currentSkuById = new Map((products ?? []).map(product => [product.id, product.sku]))
    return {
      data: {
        ...current,
        po: { ...current.po, commercial_managed: Number(documentHeader.commercial_draft_revision) > 0 || persistedLines.some(line => line.purchase_unit_factor_snapshot != null) },
        items: current.items.map(item => ({
          ...item,
          ...persistedById.get(item.id),
          sku: item.sku ?? (item.product_id ? currentSkuById.get(item.product_id) ?? null : null),
        })),
        document_source: 'CURRENT' as const,
        generated_from_persisted_data: true as const,
      } satisfies PurchaseOrderDocumentDetail,
    }
  }

  const header = (confirmed.header_snapshot ?? {}) as Record<string, unknown>
  const snapshotItems = Array.isArray(confirmed.items_snapshot) ? confirmed.items_snapshot : []
  const currentItemsById = new Map(current.items.map(item => [item.id, item]))
  const snapshotPo = {
    ...current.po,
    issue_date: snapshotText(header.issue_date) as string,
    required_date: snapshotText(header.required_date),
    supplier_id: snapshotText(header.supplier_id) as string,
    supplier_name: snapshotText(header.supplier_name) as string,
    supplier_rut: snapshotText(header.supplier_rut),
    warehouse_id: snapshotText(header.warehouse_id),
    warehouse_name: snapshotText(header.warehouse_name),
    po_type: snapshotText(header.po_type) as string,
    source_type: snapshotText(header.source_type) as PurchaseOrder['source_type'],
    currency: snapshotText(header.currency) as string,
    payment_terms: snapshotText(header.payment_terms),
    requested_by: snapshotText(header.requested_by) as string,
    requester_name: snapshotText(header.requester_name) as string,
    authorized_by: snapshotText(header.authorized_by),
    authorized_name: snapshotText(header.authorized_name),
    notes: snapshotText(header.notes),
    net_total: snapshotNumber(header.net_total) as number,
    discount_total: snapshotNumber(header.discount_total) as number,
    tax_total: snapshotNumber(header.tax_total) as number,
    exempt_total: snapshotNumber(header.exempt_total) as number,
    grand_total: snapshotNumber(header.grand_total) as number,
    status: current.po.status,
    receipt_status: current.po.receipt_status,
    invoice_status: current.po.invoice_status,
  }
  const documentItems = snapshotItems.map(raw => {
    const item = (raw ?? {}) as Record<string, unknown>
    const itemId = snapshotText(item.item_id) as string
    const currentItem = currentItemsById.get(itemId)
    const quantity = snapshotNumber(item.quantity) as number
    const quantityReceived = currentItem?.quantity_received ?? 0
    return {
      id: itemId,
      line_number: snapshotNumber(item.line_number) as number,
      item_type: snapshotText(item.item_type) as string,
      product_id: snapshotText(item.product_id),
      sku: snapshotText(item.sku),
      product_description: snapshotText(item.product_description) as string,
      unit: snapshotText(item.unit),
      quantity,
      unit_price: snapshotNumber(item.unit_price) as number,
      purchase_unit_snapshot: snapshotText(item.purchase_unit_snapshot),
      purchase_unit_factor_snapshot: snapshotNumber(item.purchase_unit_factor_snapshot),
      commercial_quantity: snapshotNumber(item.commercial_quantity),
      commercial_unit_price_snapshot: snapshotText(item.commercial_unit_price_snapshot),
      commercial_gross_amount_snapshot: snapshotText(item.commercial_gross_amount_snapshot),
      discount_percent: snapshotNumber(item.discount_percent) as number,
      discount_unit_amount: snapshotNumber(item.discount_unit_amount) ?? 0,
      discount_amount: snapshotNumber(item.discount_amount) as number,
      tax_rate: snapshotNumber(item.tax_rate) as number,
      tax_amount: snapshotNumber(item.tax_amount) as number,
      line_total: snapshotNumber(item.line_total) as number,
      warehouse_id: snapshotText(item.warehouse_id),
      warehouse_name: snapshotText(item.warehouse_name),
      cost_center: snapshotText(item.cost_center),
      required_date: snapshotText(item.required_date),
      notes: snapshotText(item.notes),
      quantity_received: quantityReceived,
      quantity_pending: Math.max(quantity - quantityReceived, 0),
      lot_number: currentItem?.lot_number ?? null,
      expiration_date: currentItem?.expiration_date ?? null,
    }
  })

  return {
    data: {
      po: snapshotPo,
      items: documentItems,
      document_source: requestedSource ?? 'CONFIRMED',
      snapshot_id: confirmed.id,
      generated_from_persisted_data: true as const,
    } satisfies PurchaseOrderDocumentDetail,
  }
}

export interface CreatePOItem {
  item_type: 'PRODUCT' | 'SERVICE'
  product_id?: string | null
  product_description: string
  unit?: string | null
  quantity: number
  unit_price: number
  discount_percent?: number
  discount_unit_amount?: number
  tax_rate?: number
  warehouse_id?: string | null
  cost_center?: string | null
  required_date?: string | null
  notes?: string | null
}

export interface CreatePOData {
  issue_date: string
  required_date?: string
  supplier_id: string
  source_type?: 'MANUAL' | 'REPLENISHMENT'
  warehouse_id?: string | null
  payment_terms?: string
  authorized_by?: string | null
  notes?: string
  currency?: string
  status?: 'BORRADOR' | 'EMITIDA'
  items: CreatePOItem[]
}

export interface CommercialDraftLine {
  item_id?: string | null
  item_type: 'PRODUCT' | 'SERVICE'
  product_id: string | null
  product_description: string
  unit: string | null
  quantity: number
  unit_price: number
  commercial_unit_price?: string | null
  purchase_unit_snapshot?: string | null
  purchase_unit_factor_snapshot?: number | null
  product_supplier_mapping_id?: string | null
  warehouse_id?: string | null
  cost_center?: string | null
  required_date?: string | null
  discount_percent: number
  discount_unit_amount: number
  tax_rate: number
  notes: string | null
}

export interface CommercialDraftRequest {
  poId: string | null
  requestId: string
  revision: number | null
  data: Omit<CreatePOData, 'items'> & { items: CommercialDraftLine[] }
}

export async function saveCommercialDraft(request: CommercialDraftRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { error: 'No hay empresa activa' }
  const { data, error } = await adqAdmin().rpc('save_commercial_draft_request', {
    p_po_id: request.poId, p_data: request.data, p_user_id: user.id, p_company_id: companyId,
    p_request_id: request.requestId, p_expected_revision: request.revision,
  })
  if (error) return { error: error.message, definite: /^[0-9A-Z]{5}$/.test(error.code ?? '') && !(error.code ?? '').startsWith('PGRST') }
  return { data: data as { po_id: string; revision: number; lines: Array<{ id: string; purchase_unit_snapshot: string | null; purchase_unit_factor_snapshot: number | null; product_supplier_mapping_id: string | null; commercial_unit_price_snapshot: string | null }> } }
}

export async function emitCommercialDraft(poId: string, revision: number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { error: 'No hay empresa activa' }
  const { data, error } = await adqAdmin().rpc('emit_commercial_purchase_draft', {
    p_po_id: poId, p_expected_revision: revision, p_user_id: user.id, p_company_id: companyId,
  })
  if (error) return { error: error.message }
  return { data: data as { success: boolean; po_id: string; status: string; correlative: string } }
}

export async function markCommercialOrderSent(poId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { error: 'No hay empresa activa' }
  const { data, error } = await adqAdmin().rpc('send_commercial_purchase_order', { p_po_id: poId, p_user_id: user.id, p_company_id: companyId })
  if (error) return { error: error.message }
  return { data: data as { success: boolean; po_id: string; status: string } }
}

export interface CommercialSupplierReviewItem extends PurchaseOrderReviewItem {
  purchase_unit_snapshot: string | null
  purchase_unit_factor_snapshot: number | null
  product_supplier_mapping_id: string | null
  historical_product_supplier_mapping_id: string | null
  commercial_unit_price: string | null
  commercial_gross_amount: number | null
}

export async function getCommercialSupplierReviewState(poId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { error: 'No hay empresa activa' }
  const [{ data, error }, commercialReceiptEnabled] = await Promise.all([
    adqAdmin().rpc('get_commercial_supplier_review_state', {
      p_po_id: poId, p_user_id: user.id, p_company_id: companyId,
    }),
    isCommercialReceiptsBackendEnabled(),
  ])
  if (error) return { error: error.message }
  return { data: { ...(data as { revision: number; items: CommercialSupplierReviewItem[] }), commercial_receipt_enabled: commercialReceiptEnabled } }
}

export async function saveCommercialSupplierReview(request: { poId: string; requestId: string; revision: number; items: CommercialDraftLine[] }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado', definite: true }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { error: 'No hay empresa activa', definite: true }
  const { data, error } = await adqAdmin().rpc('save_commercial_supplier_review', {
    p_po_id: request.poId, p_data: { items: request.items }, p_user_id: user.id, p_company_id: companyId,
    p_request_id: request.requestId, p_expected_revision: request.revision,
  })
  if (error) return { error: error.message, definite: /^[0-9A-Z]{5}$/.test(error.code ?? '') && !(error.code ?? '').startsWith('PGRST') }
  return { data: data as { success: boolean; po_id: string; revision: number; item_ids: string[]; net_total: number; discount_total: number; tax_total: number; grand_total: number } }
}

export async function getCommercialDraftDetail(poId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { error: 'No hay empresa activa' }
  const before = await adqAdmin().rpc('get_commercial_draft_snapshots', { p_po_id: poId, p_user_id: user.id, p_company_id: companyId })
  if (before.error) return { error: before.error.message }
  const detail = await getPurchaseOrderDetail(poId)
  if (!detail || detail.po.status !== 'BORRADOR' || detail.po.source_type !== 'MANUAL') return { error: 'Borrador manual no encontrado' }
  const { data, error } = await adqAdmin().rpc('get_commercial_draft_snapshots', { p_po_id: poId, p_user_id: user.id, p_company_id: companyId })
  if (error) return { error: error.message }
  const snapshot = data as { revision: number; lines: Array<{ id: string; purchase_unit_snapshot: string | null; purchase_unit_factor_snapshot: number | null; product_supplier_mapping_id: string | null; commercial_unit_price_snapshot: string | null }> }
  if ((before.data as { revision: number }).revision !== snapshot.revision) return { error: 'El borrador cambió durante la lectura. Vuelva a intentarlo.' }
  const byId = new Map(snapshot.lines.map(line => [line.id, line]))
  if (detail.items.length !== snapshot.lines.length || detail.items.some(item => !byId.has(item.id))) return { error: 'El borrador cambió durante la lectura. Vuelva a intentarlo.' }
  const managed = snapshot.revision > 0 || snapshot.lines.some(line => line.purchase_unit_factor_snapshot !== null)
  return { data: { detail: { ...detail, items: detail.items.map(item => ({ ...item, ...byId.get(item.id)! })) }, revision: snapshot.revision, managed } }
}

export async function createPurchaseOrder(data: CreatePOData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()
  const { data: result, error } = await db.rpc('create_purchase_order', {
    p_data: {
      issue_date: data.issue_date,
      required_date: data.required_date || null,
      supplier_id: data.supplier_id,
      source_type: data.source_type ?? 'MANUAL',
      warehouse_id: data.warehouse_id || null,
      payment_terms: data.payment_terms || null,
      authorized_by: data.authorized_by || null,
      notes: data.notes || null,
      currency: data.currency || 'CLP',
      status: data.status || 'EMITIDA',
      items: data.items.map(i => ({
        item_type: i.item_type,
        product_id: i.product_id || null,
        product_description: i.product_description,
        unit: i.unit || null,
        quantity: i.quantity,
        unit_price: i.unit_price,
        discount_percent: i.discount_percent ?? 0,
        discount_unit_amount: i.discount_unit_amount ?? 0,
        tax_rate: i.tax_rate ?? 19,
        warehouse_id: i.warehouse_id || null,
        cost_center: i.cost_center || null,
        required_date: i.required_date || null,
        notes: i.notes || null,
      })),
    },
    p_user_id: user.id,
    p_company_id: companyId
  })
  if (error) return { error: await traditionalLineError(db, companyId, data.items, error.message, error.details) }
  const r = result as { success: boolean; error?: string; po_id?: string; correlative?: string }
  if (!r.success) return { error: await traditionalLineError(db, companyId, data.items, r.error || 'Error al crear OC') }
  return { success: true, po_id: r.po_id, correlative: r.correlative }
}

export async function updateDraftPurchaseOrder(poId: string, data: CreatePOData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const totals = calculatePurchaseOrderTotals(data.items.map(item => ({
    ...item,
    discount_percent: item.discount_percent ?? 0,
    tax_rate: item.tax_rate ?? 19,
  })))
  const hasProduct = data.items.some(item => item.item_type === 'PRODUCT')
  const hasService = data.items.some(item => item.item_type === 'SERVICE')
  const db = adqAdmin()
  const { data: existing, error: existingError } = await db
    .from('purchase_orders')
    .select('id, status, source_type')
    .eq('id', poId)
    .eq('company_id', companyId)
    .single()
  if (existingError || !existing) return { error: 'La OC no existe o no pertenece a la empresa' }
  if (existing.status === 'BORRADOR' && existing.source_type === 'MANUAL') return { error: 'El borrador manual debe guardarse mediante la operación comercial transaccional.' }
  if (existing.status !== 'BORRADOR' && existing.status !== 'EMITIDA') {
    return { error: 'Solo se pueden editar órdenes de compra en estado borrador o emitida sin recepciones' }
  }

  if (existing.status === 'EMITIDA') {
    const logistica = logisticaAdmin()
    const { data: receipts, error: receiptsError } = await logistica
      .from('purchase_receipts')
      .select('id')
      .eq('purchase_order_id', poId)
      .eq('company_id', companyId)
      .neq('status', 'CANCELLED')
      .limit(1)

    if (receiptsError) {
      console.error('updateDraftPurchaseOrder receipts check error:', receiptsError)
      return { error: 'Error al verificar las recepciones asociadas a la orden de compra' }
    }
    if (receipts && receipts.length > 0) {
      return { error: 'No se puede editar una orden de compra que ya cuenta con recepciones registradas' }
    }
  }

  const nextStatus = existing.status === 'BORRADOR' ? (data.status || 'EMITIDA') : existing.status

  const { error: headerError } = await db.from('purchase_orders').update({
    issue_date: data.issue_date,
    required_date: data.required_date || null,
    supplier_id: data.supplier_id,
    source_type: data.source_type ?? 'MANUAL',
    warehouse_id: data.warehouse_id || null,
    payment_terms: data.payment_terms || null,
    authorized_by: data.authorized_by || null,
    notes: data.notes || null,
    currency: data.currency || 'CLP',
    po_type: hasProduct && hasService ? 'MIXTA' : hasService ? 'SERVICIOS' : 'PRODUCTOS',
    status: nextStatus,
    net_total: totals.net_total,
    discount_total: totals.discount_total,
    tax_total: totals.tax_total,
    exempt_total: 0,
    grand_total: totals.grand_total,
    updated_by: user.id,
    updated_at: new Date().toISOString(),
  }).eq('id', poId).eq('company_id', companyId)
  if (headerError) return { error: headerError.message }

  const { error: deleteError } = await db.from('purchase_order_items').delete().eq('po_id', poId).eq('company_id', companyId)
  if (deleteError) return { error: deleteError.message }

  const { error: itemError } = await db.from('purchase_order_items').insert(data.items.map((item, index) => {
    const lineTotals = calculatePurchaseOrderTotals([{
      ...item,
      discount_percent: item.discount_percent ?? 0,
      tax_rate: item.tax_rate ?? 19,
    }])
    const discountPercent = item.discount_percent ?? 0
    const discountUnitAmount = item.discount_unit_amount ?? 0
    const grossAmount = item.quantity * item.unit_price
    const discountAmount = lineTotals.discount_total
    const taxAmount = lineTotals.tax_total
    return {
      company_id: companyId,
      po_id: poId,
      line_number: index + 1,
      item_type: item.item_type,
      product_id: item.product_id || null,
      product_description: item.product_description,
      unit: item.unit || null,
      quantity: item.quantity,
      unit_price: item.unit_price,
      discount_percent: discountPercent,
      discount_unit_amount: discountUnitAmount,
      discount_amount: discountAmount,
      tax_rate: item.tax_rate ?? 19,
      tax_amount: taxAmount,
      line_total: grossAmount - discountAmount + taxAmount,
      warehouse_id: item.warehouse_id || null,
      cost_center: item.cost_center || null,
      required_date: item.required_date || null,
      notes: item.notes || null,
      quantity_received: 0,
      created_by: user.id,
      updated_by: user.id,
    }
  }))
  if (itemError) return { error: await traditionalLineError(db, companyId, data.items, itemError.message, itemError.details) }
  return { success: true, po_id: poId }
}

export interface SupplierReviewItemInput {
  item_id?: string | null
  item_type: 'PRODUCT' | 'SERVICE'
  product_id?: string | null
  product_description?: string | null
  quantity: number
  unit_price: number
  discount_percent?: number | null
  discount_unit_amount?: number | null
  tax_rate?: number | null
  notes?: string | null
}

export interface SupplierReviewData {
  items: SupplierReviewItemInput[]
}

export type PurchaseOrderReviewComparisonStatus =
  | 'SIN_CAMBIOS'
  | 'MODIFICADA'
  | 'ELIMINADA'
  | 'AGREGADA'

export interface PurchaseOrderReviewItem {
  item_id: string
  line_number: number
  item_type: 'PRODUCT' | 'SERVICE'
  product_id: string | null
  sku: string | null
  product_description: string
  unit: string | null
  quantity: number
  unit_price: number
  discount_percent: number
  discount_unit_amount?: number
  discount_amount: number
  tax_rate: number
  tax_amount: number
  line_total: number
  notes: string | null
}

export interface PurchaseOrderReviewChangedField {
  field: string
  original: unknown
  current: unknown
}

export interface PurchaseOrderReviewComparisonLine {
  item_id: string
  comparison_status: PurchaseOrderReviewComparisonStatus
  original_item: PurchaseOrderReviewItem | null
  current_item: PurchaseOrderReviewItem | null
  changed_fields: PurchaseOrderReviewChangedField[]
}

export interface PurchaseOrderSupplierReviewPO {
  id: string
  correlative: string
  status: string
  supplier_id: string
  supplier_name: string | null
  supplier_rut: string | null
  warehouse_id: string | null
  warehouse_name: string | null
  currency: string
  issue_date: string
  required_date: string | null
  payment_terms: string | null
  net_total: number
  discount_total: number
  tax_total: number
  grand_total: number
}

export interface PurchaseOrderSupplierReviewComparison {
  success: true
  po: PurchaseOrderSupplierReviewPO
  original: {
    snapshot_id: string
    created_at: string
    header: Record<string, unknown>
    items: PurchaseOrderReviewItem[]
  }
  current: { items: PurchaseOrderReviewItem[] }
  comparison: PurchaseOrderReviewComparisonLine[]
  summary: {
    total_lines: number
    unchanged_count: number
    modified_count: number
    removed_count: number
    added_count: number
    original_grand_total: number
    current_grand_total: number
    total_difference: number
  }
}

export async function updateSentPurchaseOrderReview(poId: string, data: SupplierReviewData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()
  const { data: result, error } = await db.rpc('update_purchase_order_supplier_review', {
    p_po_id: poId,
    p_data: {
      items: data.items.map(item => ({
        item_id: item.item_id || null,
        item_type: item.item_type,
        product_id: item.product_id || null,
        product_description: item.product_description ?? null,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percent: item.discount_percent ?? null,
        discount_unit_amount: item.discount_unit_amount ?? 0,
        tax_rate: item.tax_rate ?? null,
        notes: item.notes ?? null,
      })),
    },
    p_user_id: user.id,
    p_company_id: companyId,
  })
  if (error) return { error: await traditionalLineError(db, companyId, data.items, error.message, error.details) }
  const r = result as { success: boolean; error?: string; po_id?: string; item_count?: number }
  if (!r.success) return { error: await traditionalLineError(db, companyId, data.items, r.error || 'Error al revisar la OC') }
  return {
    success: true,
    po_id: r.po_id,
    item_count: r.item_count,
  }
}

export type ConfirmPurchaseOrderSupplierReviewResult = {
  success: true
  already_confirmed: boolean
  po_id: string
  status: 'CONFIRMADA'
  snapshot_id: string
}

export async function confirmPurchaseOrderSupplierReview(poId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()
  const { data, error } = await db.rpc('confirm_purchase_order_supplier_review', {
    p_po_id: poId,
    p_user_id: user.id,
    p_company_id: companyId,
  })
  if (error) return { error: error.message }
  const result = data as Partial<ConfirmPurchaseOrderSupplierReviewResult> & { success?: boolean; error?: string }
  if (result.success !== true) return { error: result.error || 'No se pudo confirmar la OC' }
  return result as ConfirmPurchaseOrderSupplierReviewResult
}

export async function confirmCommercialPurchaseOrder(poId: string, expectedRevision: number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return { error: 'Revisión comercial inválida' }

  const { data, error } = await adqAdmin().rpc('confirm_commercial_purchase_order', {
    p_po_id: poId,
    p_user_id: user.id,
    p_company_id: companyId,
    p_expected_revision: expectedRevision,
  })
  if (error) return { error: error.message }
  const result = data as Partial<ConfirmPurchaseOrderSupplierReviewResult> & { success?: boolean; error?: string; revision?: number }
  if (result.success !== true) return { error: result.error || 'No se pudo confirmar la OC' }
  return result as ConfirmPurchaseOrderSupplierReviewResult & { revision: number }
}

export async function getPurchaseOrderSupplierReviewComparison(poId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()
  const { data, error } = await db.rpc('get_purchase_order_supplier_review_comparison', {
    p_po_id: poId,
    p_user_id: user.id,
    p_company_id: companyId,
  })
  if (error) return { error: error.message }
  if (!data || typeof data !== 'object' || (data as { success?: boolean }).success !== true) {
    return { error: 'No se pudo obtener la comparación de la OC' }
  }
  return { data: data as PurchaseOrderSupplierReviewComparison }
}

export async function updatePurchaseOrderStatus(poId: string, newStatus: string, reason?: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const db = adqAdmin()
  const { data, error } = await db.rpc('update_purchase_order_status', {
    p_po_id: poId,
    p_new_status: newStatus,
    p_reason: reason ?? null,
    p_user_id: user.id,
  })
  if (error) return { error: error.message }
  const r = data as { success: boolean; error?: string }
  if (!r.success) return { error: r.error || 'Error al actualizar estado' }
  return { success: true }
}

export async function cancelPurchaseOrder(poId: string, reason: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }
  const trimmedReason = reason.trim()
  if (!trimmedReason) return { error: 'El motivo de anulación es obligatorio' }

  const { data, error } = await supabase.schema('adquisiciones').rpc('cancel_purchase_order', {
    p_po_id: poId,
    p_reason: trimmedReason,
    p_user_id: user.id,
    p_company_id: companyId,
  })
  if (error) return { error: error.message }
  const result = data as { success?: boolean; error?: string }
  if (result?.success !== true) return { error: result?.error || 'No se pudo anular la orden de compra' }
  return { success: true }
}

export async function closePurchaseOrderWithPending(poId: string, reason: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const trimmedReason = reason.trim()
  if (!trimmedReason) return { error: 'El motivo de cierre es obligatorio' }

  const db = adqAdmin()
  const { data, error } = await db.rpc('close_purchase_order_with_pending', {
    p_po_id: poId,
    p_reason: trimmedReason,
    p_user_id: user.id,
    p_company_id: companyId,
  })
  if (error) return { error: error.message }
  const r = data as { success?: boolean; error?: string; already_closed?: boolean }
  if (r?.success !== true) return { error: r?.error || 'No se pudo cerrar la orden de compra' }
  return { success: true, already_closed: r.already_closed ?? false }
}

export async function getAuthorizedPersonnel() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const companyId = await getActiveCompanyId()
  if (!companyId) return []

  const db = adqAdmin()
  const { data, error } = await db.rpc('get_authorized_personnel_list', { p_company_id: companyId })
  if (error) return []
  return (data ?? []) as AuthorizedPersonnel[]
}

export async function createAuthorizedPersonnel(data: {
  full_name: string
  position?: string
  email?: string
  phone?: string
  notes?: string
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()
  const { data: result, error } = await db.rpc('create_authorized_personnel', {
    p_data: {
      full_name: data.full_name,
      position: data.position || null,
      email: data.email || null,
      phone: data.phone || null,
      notes: data.notes || null,
    },
    p_user_id: user.id,
    p_company_id: companyId
  })
  if (error) return { error: error.message }
  const r = result as { success: boolean; error?: string; id?: string; full_name?: string; existing_id?: string }
  if (!r.success) return { error: r.error || 'Error al crear autorizador', existing_id: r.existing_id }
  return { success: true, id: r.id, full_name: r.full_name }
}

export async function createProductFromPO(data: {
  sku: string
  barcode?: string
  description: string
  short_description?: string
  brand?: string
  category?: string
  subcategory?: string
  product_type?: string
  unit_of_measure?: string
  tax_rate?: number
  is_perishable?: boolean
  requires_lot?: boolean
  requires_expiration?: boolean
  notes?: string
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()
  const { data: result, error } = await db.rpc('create_product_from_po', {
    p_data: {
      sku: data.sku,
      barcode: data.barcode || null,
      description: data.description,
      short_description: data.short_description || null,
      brand: data.brand || null,
      category: data.category || null,
      subcategory: data.subcategory || null,
      product_type: data.product_type || null,
      unit_of_measure: data.unit_of_measure || null,
      tax_rate: data.tax_rate ?? 19,
      is_perishable: data.is_perishable ?? false,
      requires_lot: data.requires_lot ?? false,
      requires_expiration: data.requires_expiration ?? false,
      notes: data.notes || null,
    },
    p_user_id: user.id,
    p_company_id: companyId
  })
  if (error) return { error: error.message }
  const r = result as { success: boolean; error?: string; product_id?: string; sku?: string; description?: string }
  if (!r.success) return { error: r.error || 'Error al crear producto' }
  return { success: true, product_id: r.product_id, sku: r.sku, description: r.description }
}

export async function checkProductDuplicates(data: {
  sku?: string
  barcode?: string
  description?: string
  brand?: string
  unit?: string
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const companyId = await getActiveCompanyId()
  if (!companyId) return []

  const db = adqAdmin()
  const { data: result, error } = await db.rpc('check_product_duplicates', {
    p_data: {
      sku: data.sku || null,
      barcode: data.barcode || null,
      description: data.description || null,
      brand: data.brand || null,
      unit: data.unit || null,
    },
    p_company_id: companyId
  })
  if (error) return []
  const r = result as { warnings: DuplicateWarning[] } | null
  return r?.warnings ?? []
}

export async function getNextCorrelative() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null

  const companyId = await getActiveCompanyId()
  if (!companyId) return null

  const db = adqAdmin()
  const { data, error } = await db.rpc('get_next_correlative_display', { p_company_id: companyId })
  if (error) return null
  return data as string
}

export interface ReplenishmentOrderItem {
  sku: string
  product_name: string
  suggested_qty: number
  confirmed_qty: number
  unit_cost: number
  stock_available: number
  avg_per_7: number
}

export interface ReplenishmentOrderRequest {
  period_days: number
  coverage_weeks: number
  items: ReplenishmentOrderItem[]
}

export interface ReplenishmentPurchaseOrderPreparationItem {
  sku: string
  product_name: string
  quantity: number
}

export interface PrepareReplenishmentPurchaseOrderRequest {
  items: ReplenishmentPurchaseOrderPreparationItem[]
}

export interface PreparedReplenishmentPurchaseOrderItem {
  product_id: string
  sku: string
  product_description: string
  unit: string
  quantity: number
  unit_price: number
  reference_unit_cost: number
  discount_percent: 0
  tax_rate: number
}

export interface PreparedReplenishmentPurchaseOrder {
  success: true
  supplier: { id: string; name: string }
  items: PreparedReplenishmentPurchaseOrderItem[]
}

export interface ReplenishmentPurchaseOrderUnresolvedItem {
  sku: string
  product_name: string
}

export type PrepareReplenishmentPurchaseOrderResult =
  | PreparedReplenishmentPurchaseOrder
  | {
      success: false
      code: 'MULTIPLE_SUPPLIERS'
      suppliers: Array<{
        supplier_id: string
        supplier_name: string
        items: Array<{ sku: string; product_name: string }>
      }>
    }
  | {
      success: false
      code: 'UNRESOLVED_SUPPLIER'
      items: ReplenishmentPurchaseOrderUnresolvedItem[]
    }
  | {
      success: false
      code: 'CANONICAL_COST_LOOKUP_FAILED'
      items: ReplenishmentPurchaseOrderUnresolvedItem[]
    }

export async function prepareReplenishmentPurchaseOrder(
  req: PrepareReplenishmentPurchaseOrderRequest,
): Promise<PrepareReplenishmentPurchaseOrderResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, code: 'UNRESOLVED_SUPPLIER', items: [] }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { success: false, code: 'UNRESOLVED_SUPPLIER', items: [] }

  const selectedItems = (req.items ?? []).filter(item => Number.isFinite(item.quantity) && item.quantity > 0)
  if (selectedItems.length === 0) {
    return { success: false, code: 'UNRESOLVED_SUPPLIER', items: [] }
  }

  const db = adqAdmin()
  const skus = Array.from(new Set(selectedItems.map(item => item.sku)))
  await syncProductSupplierMappings(companyId, { dryRun: false, skus })
  const [{ data: products, error: productsError }, { data: mappings, error: mappingsError }] = await Promise.all([
    db.from('products')
      .select('id, sku, description, unit_of_measure, tax_rate, bsale_variant_id')
      .eq('company_id', companyId)
      .in('sku', skus),
    db.from('product_supplier_mappings')
      .select('id, sku, product_id, supplier_id, bsale_variant_id, is_preferred')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .in('sku', skus),
  ])

  if (productsError || mappingsError) {
    return {
      success: false,
      code: 'UNRESOLVED_SUPPLIER',
      items: selectedItems.map(item => ({ sku: item.sku, product_name: item.product_name })),
    }
  }

  const productRows = (products ?? []) as Array<{
    id: string
    sku: string
    description: string | null
    unit_of_measure: string | null
    tax_rate: number | null
    bsale_variant_id: number | null
  }>
  const mappingRows = (mappings ?? []) as Array<{
    id: string
    sku: string
    product_id: string | null
    supplier_id: string | null
    bsale_variant_id: number | null
    is_preferred: boolean
  }>
  const productsBySku = new Map<string, typeof productRows>()
  for (const product of productRows) {
    productsBySku.set(product.sku, [...(productsBySku.get(product.sku) ?? []), product])
  }
  const mappingsBySku = new Map<string, typeof mappingRows>()
  for (const mapping of mappingRows) {
    mappingsBySku.set(mapping.sku, [...(mappingsBySku.get(mapping.sku) ?? []), mapping])
  }

  const unresolvedItems: ReplenishmentPurchaseOrderUnresolvedItem[] = []
  const resolved = new Array<{
    input: ReplenishmentPurchaseOrderPreparationItem
    product: (typeof productRows)[number]
    mapping: (typeof mappingRows)[number]
    realSupplierId: string
  }>()
  const rawSupplierIds = new Set<string>()

  for (const item of selectedItems) {
    const matchingProducts = productsBySku.get(item.sku) ?? []
    const product = matchingProducts.length === 1 ? matchingProducts[0] : null
    const productMappings = product
      ? (mappingsBySku.get(item.sku) ?? []).filter(mapping => mapping.product_id === product.id)
      : []
    const variantMappings = product
      ? productMappings.filter(mapping => mapping.bsale_variant_id === product.bsale_variant_id)
      : []
    const preferredMappings = variantMappings.filter(mapping => mapping.is_preferred)
    const selectedMapping = preferredMappings.length === 1
      ? preferredMappings[0]
      : preferredMappings.length === 0 && variantMappings.length === 1
        ? variantMappings[0]
        : null
    if (!product || !selectedMapping?.product_id || !selectedMapping.supplier_id) {
      unresolvedItems.push({ sku: item.sku, product_name: item.product_name })
      continue
    }
    rawSupplierIds.add(selectedMapping.supplier_id)
    resolved.push({ input: item, product, mapping: selectedMapping, realSupplierId: '' })
  }

  const { data: suppliers } = rawSupplierIds.size > 0
    ? await db.from('suppliers')
      .select('id, supplier_kind, business_name, parent_supplier_id')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .eq('status', 'ACTIVE')
      .in('id', Array.from(rawSupplierIds))
    : { data: [] }
  const supplierById = new Map((suppliers ?? []).map(s => [s.id, s]))
  const parentIds = Array.from(new Set((suppliers ?? []).map(s => s.parent_supplier_id).filter(Boolean)))
  const { data: parents } = parentIds.length > 0
    ? await db.from('suppliers')
      .select('id, supplier_kind, business_name')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .eq('status', 'ACTIVE')
      .in('id', parentIds)
    : { data: [] }
  const parentById = new Map((parents ?? []).map(s => [s.id, s]))
  const realSupplierById = new Map<string, { id: string; name: string }>()

  for (const entry of resolved) {
    const supplier = supplierById.get(entry.mapping.supplier_id!)
    const realSupplier = supplier?.supplier_kind === 'REAL'
      ? supplier
      : supplier?.supplier_kind === 'BSALE_OPERATIVE' && supplier.parent_supplier_id
        ? parentById.get(supplier.parent_supplier_id)
        : null
    if (!realSupplier || realSupplier.supplier_kind !== 'REAL' || !realSupplier.business_name) {
      unresolvedItems.push({ sku: entry.input.sku, product_name: entry.input.product_name })
      continue
    }
    entry.realSupplierId = realSupplier.id
    realSupplierById.set(realSupplier.id, { id: realSupplier.id, name: realSupplier.business_name })
  }

  if (unresolvedItems.length > 0) {
    return { success: false, code: 'UNRESOLVED_SUPPLIER', items: unresolvedItems }
  }

  const canonicalCostByVariant = new Map<number, number>()
  const variantIds = Array.from(new Set(
    resolved
      .map(entry => entry.product.bsale_variant_id)
      .filter((variantId): variantId is number =>
        typeof variantId === 'number' && Number.isFinite(variantId)),
  ))
  const integrations = db.schema('integraciones')
  for (let offset = 0; offset < variantIds.length; offset += 500) {
    const ids = variantIds.slice(offset, offset + 500)
    const { data: canonicalCosts, error: canonicalCostsError } = await integrations
      .from('vw_bsale_variant_last_purchase_cost')
      .select('bsale_variant_id, last_purchase_cost')
      .eq('company_id', companyId)
      .in('bsale_variant_id', ids)
    if (canonicalCostsError) {
      return {
        success: false,
        code: 'CANONICAL_COST_LOOKUP_FAILED',
        items: selectedItems.map(item => ({ sku: item.sku, product_name: item.product_name })),
      }
    }
    for (const row of canonicalCosts ?? []) {
      const variantId = Number(row.bsale_variant_id)
      const cost = row.last_purchase_cost === null || row.last_purchase_cost === undefined
        ? NaN
        : Number(row.last_purchase_cost)
      if (Number.isFinite(variantId) && Number.isFinite(cost) && cost > 0) {
        canonicalCostByVariant.set(variantId, cost)
      }
    }
  }

  const groups = new Map<string, typeof resolved>()
  for (const entry of resolved) {
    groups.set(entry.realSupplierId, [...(groups.get(entry.realSupplierId) ?? []), entry])
  }
  if (groups.size !== 1) {
    return {
      success: false,
      code: 'MULTIPLE_SUPPLIERS',
      suppliers: Array.from(groups, ([supplierId, entries]) => ({
        supplier_id: supplierId,
        supplier_name: realSupplierById.get(supplierId)!.name,
        items: entries.map(entry => ({ sku: entry.input.sku, product_name: entry.input.product_name })),
      })),
    }
  }

  const [supplierId, entries] = Array.from(groups)[0]
  return {
    success: true,
    supplier: realSupplierById.get(supplierId)!,
    items: entries.map(entry => ({
      product_id: entry.product.id,
      sku: entry.product.sku,
      product_description: entry.product.description ?? entry.input.product_name,
      unit: entry.product.unit_of_measure ?? '',
      quantity: entry.input.quantity,
      unit_price: entry.product.bsale_variant_id === null ? 0 : canonicalCostByVariant.get(entry.product.bsale_variant_id) ?? 0,
      reference_unit_cost: entry.product.bsale_variant_id === null ? 0 : canonicalCostByVariant.get(entry.product.bsale_variant_id) ?? 0,
      discount_percent: 0,
      tax_rate: entry.product.tax_rate ?? 19,
    })),
  }
}

export async function generateReplenishmentPurchaseOrders(req: ReplenishmentOrderRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'No autorizado' }

  const companyId = await getActiveCompanyId()
  if (!companyId) return { error: 'No se ha seleccionado una empresa activa' }

  const db = adqAdmin()

  const validItems = req.items.filter(i => i.confirmed_qty > 0)
  if (validItems.length === 0) return { error: 'No hay ítems con cantidad mayor a 0' }

  const skus = validItems.map(i => i.sku)

  const { data: mappings } = await db
    .from('product_supplier_mappings')
    .select('id, sku, product_id, supplier_id')
    .eq('company_id', companyId)
    .eq('is_preferred', true)
    .eq('is_active', true)
    .in('sku', skus)

  const mappingMap = new Map((mappings || []).map(m => [m.sku, m]))
  const rawSupplierIds = Array.from(new Set((mappings || []).map(m => m.supplier_id).filter(Boolean)))
  
  let suppliersMap = new Map()
  if (rawSupplierIds.length > 0) {
    const { data: sups } = await db
      .from('suppliers')
      .select('id, supplier_kind, parent_supplier_id')
      .eq('company_id', companyId)
      .in('id', rawSupplierIds)
    suppliersMap = new Map((sups || []).map(s => [s.id, s]))
  }

  const grouped = new Map<string, Array<ReplenishmentOrderItem & { product_id: string; mapping_id: string }>>()
  const blockedNoSupplier: string[] = []
  const blockedNoProduct: string[] = []

  for (const item of validItems) {
    const mapping = mappingMap.get(item.sku)
    
    if (!mapping?.product_id) {
      blockedNoProduct.push(item.sku)
      continue
    }

    if (!mapping?.supplier_id) {
      blockedNoSupplier.push(item.sku)
      continue
    }

    const sup = suppliersMap.get(mapping.supplier_id)
    if (!sup) {
      blockedNoSupplier.push(item.sku)
      continue
    }

    let realSupplierId = null
    if (sup.supplier_kind === 'REAL') {
      realSupplierId = sup.id
    } else if (sup.supplier_kind === 'BSALE_OPERATIVE' && sup.parent_supplier_id) {
      const { data: parentSup } = await db.from('suppliers').select('id, supplier_kind').eq('id', sup.parent_supplier_id).single()
      if (parentSup && parentSup.supplier_kind === 'REAL') {
        realSupplierId = parentSup.id
      }
    }

    if (!realSupplierId) {
      blockedNoSupplier.push(item.sku)
      continue
    }

    if (!grouped.has(realSupplierId)) {
      grouped.set(realSupplierId, [])
    }
    grouped.get(realSupplierId)!.push({
      ...item,
      product_id: mapping.product_id,
      mapping_id: mapping.id
    })
  }

  if (grouped.size === 0) {
    return { error: 'No se encontraron proveedores reales válidos para los productos seleccionados', blockedNoSupplier, blockedNoProduct }
  }

  const { data: analysis, error: anError } = await db.from('purchase_replenishment_analyses').insert({
    company_id: companyId,
    name: `Análisis ${new Date().toLocaleDateString('es-CL')}`,
    status: 'BORRADOR',
    period_days: req.period_days,
    coverage_weeks: req.coverage_weeks,
    created_by: user.id
  }).select('id').single()

  if (anError || !analysis) {
    console.error('Error insertando analisis:', anError)
    return { error: 'Error al registrar cabecera de análisis' }
  }

  const analysisId = analysis.id
  const generatedPOs: { supplier_id: string, po_id: string, correlative: string }[] = []

  for (const [supplierId, items] of grouped.entries()) {
    const poItems = items.map(i => ({
      item_type: 'PRODUCT' as const,
      product_id: i.product_id,
      product_description: i.product_name,
      quantity: i.confirmed_qty,
      unit_price: i.unit_cost,
      discount_percent: 0,
      tax_rate: 19
    }))

    const { data: rpcRes, error: rpcErr } = await db.rpc('create_purchase_order', {
      p_data: { 
        issue_date: new Date().toISOString().split('T')[0],
        supplier_id: supplierId,
        currency: 'CLP',
        notes: 'Generado automáticamente desde Análisis de Reposición',
        items: poItems,
        status: 'BORRADOR'
      },
      p_user_id: user.id,
      p_company_id: companyId
    })

    if (rpcErr) {
      console.error('Error creating PO for supplier', supplierId, rpcErr)
      continue
    }
    
    const r = rpcRes as unknown as { success?: boolean; po_id: string; correlative: string } | null
    if (!r?.success) {
      console.error('Error in RPC create_purchase_order', r)
      continue
    }

    const poId = r.po_id
    const correlative = r.correlative
    generatedPOs.push({ supplier_id: supplierId, po_id: poId, correlative })

    const dbItems = items.map(i => ({
      analysis_id: analysisId,
      company_id: companyId,
      product_supplier_mapping_id: i.mapping_id,
      product_id: i.product_id,
      supplier_id: supplierId,
      sku: i.sku,
      product_name: i.product_name,
      current_stock: i.stock_available,
      weekly_avg_sales: i.avg_per_7,
      suggested_quantity: i.suggested_qty,
      unit_cost: i.unit_cost,
      total_cost: i.confirmed_qty * i.unit_cost,
      selected: true,
      ordered_quantity: i.confirmed_qty,
      purchase_order_id: poId,
      ordered_at: new Date().toISOString()
    }))

    await db.from('purchase_replenishment_analysis_items').insert(dbItems)

    await db.from('purchase_replenishment_analysis_orders').insert({
      analysis_id: analysisId,
      company_id: companyId,
      supplier_id: supplierId,
      purchase_order_id: poId,
      item_count: items.length,
      total_units: items.reduce((a, b) => a + b.confirmed_qty, 0),
      total_cost: items.reduce((a, b) => a + (b.confirmed_qty * b.unit_cost), 0),
      created_by: user.id
    })
  }

  return {
    success: true,
    analysisId,
    generatedPOs,
    blockedNoSupplier,
    blockedNoProduct
  }
}
