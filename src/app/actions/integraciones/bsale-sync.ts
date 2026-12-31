'use server'

import { createClient } from '@supabase/supabase-js'
import { bsaleFetchAll, bsaleFetchAllForCompany, normalizeSku } from '@/lib/bsale/client'
import { getBsaleConfigForCompany } from '@/lib/bsale/company-config'
import { syncBsaleClients } from '@/lib/integraciones/bsale-clients-sync'
import { runCatalogAutoSyncStep } from '@/lib/integraciones/bsale-catalog-auto-sync'
import { canRefreshClientMetricsSnapshot } from '@/lib/integraciones/client-metrics-refresh-policy'
import { syncBsaleStockKardex } from '@/lib/integraciones/bsale-stock-kardex'
import { syncBsalePriceLists } from '@/lib/integraciones/bsale-price-lists-sync'
import { upsertBsaleDocument, upsertBsaleDocumentDetails } from '@/lib/integraciones/bsale-document-hydration'
import { normalizeBsaleRelatedDetailId } from '@/lib/integraciones/bsale-invoice-sales-order-link'
import { syncRecentDocumentCogs, type DocumentCogsSyncResult } from '@/lib/integraciones/bsale-document-cogs-sync'
import { syncRecentCreditNoteCogs, type CreditNoteCogsSyncResult } from '@/lib/integraciones/bsale-credit-note-cogs-sync'
import type {
  DirectedBsaleDocumentResult,
  DirectedBsaleSyncResult,
  WarehouseFullRefreshResult,
} from '@/lib/integraciones/bsale-sync-types'
import { createClient as createServerSessionClient } from '@/lib/supabase/server'
import {
  BsaleRateLimitError,
  assertActiveBsaleCoordinatorLease,
  bsaleProtectedFetch,
  createSupabaseBsaleSyncCoordinatorStore,
  getActiveBsaleCoordinatorContexts,
  getBsaleSyncRolloutConfig,
  getIncompatibleLockNames,
  parseBsaleRetryAfterSeconds,
  resolveBsaleCredentialScope,
  runWithBsaleSyncCoordinator,
  type BsaleSyncOperationKind,
} from '@/lib/integraciones/bsale-sync-coordinator'
import { ensureBsaleSyncQueueRuntimeRegistered } from '@/lib/integraciones/bsale-sync-queue-runtime'
import crypto from 'crypto'

/** Resuelve baseUrl + headers HTTP para BSale según companyId. */
function bsaleConfig(companyId: string) {
  const { baseUrl, accessToken } = getBsaleConfigForCompany(companyId)
  const headers = {
    access_token: accessToken,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  return { baseUrl, headers }
}

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!

function integrDb() {
  return createClient(supabaseUrl, serviceKey, {
    db: { schema: 'integraciones' },
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

function comercialDb() {
  return createClient(supabaseUrl, serviceKey, {
    db: { schema: 'comercial' },
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

function adqDb() {
  return createClient(supabaseUrl, serviceKey, {
    db: { schema: 'adquisiciones' },
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

interface SyncRun {
  id: string
  company_id: string
  started_at?: string
}

type BsalePreparationDocument = {
  id: number
  number?: number | null
  documentTypeId?: number | null
  document_type?: { id?: number | string | null } | null
  state?: number | string | null
  emissionDate?: number | null
  generationDate?: number | null
  totalAmount?: number | string | null
  netAmount?: number | string | null
  taxAmount?: number | string | null
  exemptAmount?: number | string | null
  client?: { id?: number | string | null } | null
  clientId?: number | string | null
  office?: { id?: number | string | null } | null
  officeId?: number | string | null
  trackingNumber?: string | null
  urlPdf?: string | null
  details?: {
    count?: number | null
    limit?: number | null
    items?: unknown[]
  } | BsalePreparationDetail[] | null
}

type BsalePreparationDetail = {
  id: number
  lineNumber?: number | null
  relatedDetailId?: number | string | null
  quantity?: number | string | null
  netUnitValue?: number | string | null
  netUnitValueRaw?: number | string | null
  totalUnitValue?: number | string | null
  netAmount?: number | string | null
  taxAmount?: number | string | null
  totalAmount?: number | string | null
  netDiscount?: number | string | null
  variant?: { id?: number | string | null; code?: string | null; description?: string | null } | null
}

type BsaleDocumentPayment = {
  amount?: number | string | null
}

function saleConditionIdFromClientPayload(payload: unknown): number | null {
  const saleCondition = (payload as { sale_condition?: { id?: number | string | null; href?: string | null } } | null)?.sale_condition
  const match = saleCondition?.href?.match(/\/([0-9]+)(?:\.json)?$/)
  if (match) return Number(match[1])
  const directId = Number(saleCondition?.id)
  return Number.isFinite(directId) ? directId : null
}

type BsalePreparationBoardRow = { nv_bsale_id: number | string | null }

function isBsalePreparationDocument(value: unknown): value is BsalePreparationDocument {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'number'
}

function isBsalePreparationDetail(value: unknown): value is BsalePreparationDetail {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'number'
}

type BsaleDocumentForSellerSync = {
  id: number
  number?: number | null
  documentTypeId?: number | null
  document_type?: { id?: number | string | null } | null
}

type BsaleDocumentSeller = {
  id?: number | string | null
  name?: string | null
  firstName?: string | null
  lastName?: string | null
  email?: string | null
  office?: { id?: number | string | null } | null
  percent?: number | null
  percentage?: number | null
  amount?: number | null
  commissionAmount?: number | null
}

type BsaleDocumentSellersResponse = {
  items?: BsaleDocumentSeller[]
}

type BsalePaymentType = {
  id?: number | string | null
  name?: string | null
  state?: number | null
}

type BsalePaymentDocument = {
  id?: number | string | null
  amount?: number | string | null
}

type BsalePayment = {
  id?: number | string | null
  amount?: number | string | null
  recordDate?: number | null
  createdAt?: number | null
  state?: number | null
  operationNumber?: string | null
  checkDate?: string | null
  checkNumber?: number | string | null
  isCreditPayment?: number | boolean | null
  paymentsRelation?: string | null
  payment_type?: { id?: number | string | null; href?: string | null } | null
  document?: { id?: number | string | null; href?: string | null } | null
  documents?: BsalePaymentDocument[] | null
}

type BsalePaymentsSyncOptions = {
  recordDateFrom?: Date | number | string
  recordDateTo?: Date | number | string
  days?: number
  mode?: 'incremental' | 'backfill'
}

type BsalePaymentTypeRecord = {
  company_id: string
  bsale_id: number
  bsale_payment_type_id: number
  name: string | null
  is_active: boolean
  raw_json: BsalePaymentType
  synced_at: string
  updated_at: string
}

type BsalePaymentRecord = {
  company_id: string
  bsale_id: number
  bsale_payment_id: number
  bsale_document_id: number | null
  amount: number | null
  payment_date: string | null
  record_date: string | null
  payment_type_id: number | null
  payment_type_bsale_id: number | null
  payment_type_name: string | null
  is_credit_payment: boolean
  state: number | null
  created_at_bsale: string | null
  operation_number: string | null
  check_date: string | null
  check_number: number | null
  raw_json: BsalePayment
  synced_at: string
  updated_at: string
}

type BsaleDocumentPaymentRecord = {
  company_id: string
  bsale_payment_id: number
  bsale_document_id: number
  document_type_id: number | null
  document_number: number | null
  client_id: number | null
  payment_record_date: string | null
  amount_applied: number
  raw_json: { payment: BsalePayment; document: BsalePaymentDocument | BsalePayment['document'] | null }
  synced_at: string
  updated_at: string
}

type BsaleDocumentSellerRecord = {
  company_id: string
  bsale_document_id: number
  document_type_id: number | null
  document_number: number | null
  seller_bsale_id: number
  seller_name: string | null
  seller_first_name: string | null
  seller_last_name: string | null
  seller_email: string | null
  seller_office: string | null
  seller_percent: number | null
  seller_amount: number | null
  is_primary: boolean
  source: string
  raw_payload: { document_sellers: BsaleDocumentSellersResponse | null; seller: BsaleDocumentSeller }
  payload_hash: string
  last_sync_at: string
  updated_at: string
}

async function createSyncRun(companyId: string, trigger: string = 'MANUAL'): Promise<SyncRun> {
  const db = integrDb()
  const { data, error } = await db
    .from('bsale_sync_runs')
    .insert({
      company_id: companyId,
      status: 'STARTED',
      trigger,
    })
    .select('id, company_id, started_at')
    .single()

  if (error) throw new Error(`Error creando sync run: ${error.message}`)
  return data
}

async function finishSyncRun(
  runId: string,
  status: 'COMPLETED' | 'PARTIAL' | 'FAILED',
  counts: Record<string, number>,
  errorMessage?: string,
  metrics?: Record<string, number>
) {
  const db = integrDb()
  const update: any = {
    status,
    completed_at: new Date().toISOString(),
    error_message: errorMessage || null,
  }
  if (counts.products !== undefined) update.products_count = counts.products
  if (counts.variants !== undefined) update.variants_count = counts.variants
  if (counts.stocks !== undefined) update.stocks_count = counts.stocks
  if (counts.costs !== undefined) update.costs_count = counts.costs
  if (counts.documents !== undefined) update.documents_count = counts.documents
  if (counts.document_details_count !== undefined) update.document_details_count = counts.document_details_count
  if (metrics !== undefined) update.metrics = metrics

  await db.from('bsale_sync_runs').update(update).eq('id', runId)
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const PREPARATION_REFRESH_CONCURRENCY = 6

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }))

  return results
}

function epochToIso(value: unknown): string | null {
  const parsed = toNumber(value)
  return parsed !== null ? new Date(parsed * 1000).toISOString() : null
}

function epochToDate(value: unknown): string | null {
  const iso = epochToIso(value)
  return iso ? iso.slice(0, 10) : null
}

function dateInputToDate(value: Date | number | string): Date {
  if (value instanceof Date) return value
  if (typeof value === 'number') return new Date(value * 1000)
  return new Date(value)
}

function dateToBsaleEpochDay(date: Date): number {
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 1000)
}

function eachUtcDay(from: Date, to: Date) {
  const days: number[] = []
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()))
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()))
  while (cursor <= end) {
    days.push(dateToBsaleEpochDay(cursor))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1'
}

function isInitialCreditPayment(payment: BsalePayment, paymentTypeName: string | null) {
  return !asBoolean(payment.isCreditPayment) && (paymentTypeName || '').trim().toUpperCase() === 'CREDITO'
}

// ─── Extract XML References ───────────────────────────────────────
export async function extractBsaleDocumentReferencesFromXml(xml: string) {
  const references: Array<{
    NroLinRef: string | null
    TpoDocRef: string | null
    FolioRef: string | null
    FchRef: string | null
    CodRef: string | null
    RazonRef: string | null
  }> = []
  if (!xml) return references

  const refMatches = xml.match(/<Referencia>[\s\S]*?<\/Referencia>/g)
  if (!refMatches) return references

  for (const refBlock of refMatches) {
    const getValue = (tag: string) => {
      const match = refBlock.match(new RegExp(`<${tag}>(.*?)<\/${tag}>`))
      return match ? match[1].trim() : null
    }

    references.push({
      NroLinRef: getValue('NroLinRef'),
      TpoDocRef: getValue('TpoDocRef'),
      FolioRef: getValue('FolioRef'),
      FchRef: getValue('FchRef'),
      CodRef: getValue('CodRef'),
      RazonRef: getValue('RazonRef'),
    })
  }

  return references
}


// ─── Sync functions ───────────────────────────────────────────────

async function syncProductTypes(companyId: string, runId: string): Promise<number> {
  const db = integrDb()
  let count = 0

  const items = await bsaleFetchAll<any>('/product_types.json', { limit: 50 }, {
    onPage: async (page, batch) => {
      const records = batch.map((p: any) => ({
        company_id: companyId,
        bsale_id: p.id,
        name: p.name || '',
        state: p.state ?? null,
        raw_json: p,
        bsale_sync_run_id: runId,
        synced_at: new Date().toISOString(),
      }))

      const { error } = await db.from('bsale_product_types').upsert(records, {
        onConflict: 'company_id, bsale_id',
        ignoreDuplicates: false,
      })
      if (error) console.error(`[syncProductTypes] page ${page} error:`, error.message)
      count += records.length
    },
  })

  return count
}


async function syncProducts(companyId: string, runId: string): Promise<number> {
  const db = integrDb()
  let count = 0

  const items = await bsaleFetchAll<any>('/products.json', { limit: 50 }, {
    onPage: async (page, batch) => {
      const records = batch.map((p: any) => ({
        company_id: companyId,
        bsale_id: p.id,
        name: p.name || '',
        description: p.description || null,
        classification: p.classification ?? null,
        stock_control: p.stockControl === 1,
        state: p.state ?? null,
        product_type_id: p.product_type?.id ? Number(p.product_type.id) : null,
        raw_json: p,
        bsale_sync_run_id: runId,
        synced_at: new Date().toISOString(),
      }))

      const { error } = await db.from('bsale_products').upsert(records, {
        onConflict: 'company_id, bsale_id',
        ignoreDuplicates: false,
      })
      if (error) console.error(`[syncProducts] page ${page} error:`, error.message)
      count += records.length
    },
  })

  return count
}

async function syncVariants(companyId: string, runId: string): Promise<number> {
  const db = integrDb()
  let count = 0

  const items = await bsaleFetchAll<any>('/variants.json', { limit: 50 }, {
    onPage: async (page, batch) => {
      const records = batch.map((v: any) => ({
        company_id: companyId,
        bsale_id: v.id,
        bsale_product_id: v.product?.id ? Number(v.product.id) : 0,
        code: normalizeSku(v.code || ''),
        description: v.description || null,
        bar_code: v.barCode || null,
        state: v.state ?? null,
        unlimited_stock: v.unlimitedStock === 1,
        allow_negative_stock: v.allowNegativeStock === 1,
        raw_json: v,
        bsale_sync_run_id: runId,
        synced_at: new Date().toISOString(),
      }))

      const { error } = await db.from('bsale_variants').upsert(records, {
        onConflict: 'company_id, bsale_id',
        ignoreDuplicates: false,
      })
      if (error) console.error(`[syncVariants] page ${page} error:`, error.message)
      count += records.length
    },
  })

  return count
}

async function syncStock(companyId: string, runId: string): Promise<number> {
  const db = integrDb()
  let count = 0

  const items = await bsaleFetchAll<any>('/stocks.json', { limit: 50 }, {
    onPage: async (page, batch) => {
      const records = batch.map((s: any) => ({
        company_id: companyId,
        bsale_id: s.id,
        variant_id: s.variant?.id ? Number(s.variant.id) : 0,
        variant_code: null,
        quantity: s.quantity ?? 0,
        quantity_reserved: s.quantityReserved ?? 0,
        quantity_available: s.quantityAvailable ?? 0,
        office_id: s.office?.id ? Number(s.office.id) : null,
        raw_json: s,
        bsale_sync_run_id: runId,
        synced_at: new Date().toISOString(),
      }))

      // Enrich with variant_code from bsale_variants
      const variantIds = [...new Set(records.map(r => r.variant_id).filter(Boolean))]
      if (variantIds.length > 0) {
        const { data: variants } = await db
          .from('bsale_variants')
          .select('bsale_id, code')
          .in('bsale_id', variantIds)
          .eq('company_id', companyId)

        const codeMap = new Map((variants || []).map((v: any) => [v.bsale_id, v.code]))
        for (const r of records) {
          r.variant_code = codeMap.get(r.variant_id) || null
        }
      }

      const { error } = await db.from('bsale_stock_current').upsert(records, {
        onConflict: 'company_id, variant_id, office_id',
        ignoreDuplicates: false,
      })
      if (error) throw new Error(`Error guardando stock en página ${page}: ${error.message}`)
      count += records.length
    },
  })

  return count
}

async function captureDailyStockSnapshot(companyId: string, runId: string): Promise<number> {
  const db = integrDb()
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const part = (type: string) => parts.find(({ type: currentType }) => currentType === type)?.value
  const snapshotDate = `${part('year')}-${part('month')}-${part('day')}`
  const capturedAt = new Date().toISOString()

  const stocks: any[] = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db
      .from('bsale_stock_current')
      .select('variant_id, variant_code, quantity, quantity_reserved, quantity_available, office_id')
      .eq('company_id', companyId)
      .eq('office_id', 1)
      .eq('bsale_sync_run_id', runId)
      .range(offset, offset + 999)

    if (error) throw new Error(`Error leyendo stock para snapshot: ${error.message}`)
    stocks.push(...(data || []))
    if (!data || data.length < 1000) break
  }

  const variantIds = [...new Set(stocks.map((stock: any) => stock.variant_id).filter(Boolean))]
  const variants: any[] = []
  for (let offset = 0; offset < variantIds.length; offset += 100) {
    const { data, error } = await db
      .from('bsale_variants')
      .select('bsale_id, code')
      .eq('company_id', companyId)
      .in('bsale_id', variantIds.slice(offset, offset + 100))
    if (error) throw new Error(`Error resolviendo SKU para snapshot: ${error.message}`)
    variants.push(...(data || []))
  }
  const codeMap = new Map(variants.map((variant: any) => [variant.bsale_id, variant.code]))
  const unresolved = stocks.filter((stock: any) => !stock.variant_code && !codeMap.get(stock.variant_id)).length
  if (unresolved > 0) {
    console.warn(`[captureDailyStockSnapshot] Variantes sin SKU resoluble: ${unresolved}`)
  }

  const records = stocks.map((stock: any) => ({
    company_id: companyId,
    office_id: 1,
    variant_id: stock.variant_id,
    variant_code: stock.variant_code || codeMap.get(stock.variant_id) || null,
    quantity: stock.quantity,
    quantity_reserved: stock.quantity_reserved,
    quantity_available: stock.quantity_available,
    snapshot_date: snapshotDate,
    captured_at: capturedAt,
    bsale_sync_run_id: runId,
  }))

  if (records.length === 0) return 0

  const { error: upsertError } = await db
    .from('bsale_stock_daily_snapshots')
    .upsert(records, { onConflict: 'company_id, office_id, variant_id, snapshot_date' })

  if (upsertError) throw new Error(`Error guardando snapshot diario: ${upsertError.message}`)

  const { error: cleanupError } = await db
    .from('bsale_stock_daily_snapshots')
    .delete()
    .eq('company_id', companyId)
    .eq('office_id', 1)
    .eq('snapshot_date', snapshotDate)
    .neq('bsale_sync_run_id', runId)

  if (cleanupError) throw new Error(`Error reemplazando snapshot diario anterior: ${cleanupError.message}`)
  return records.length
}

// ─── Sync Costs ────────────────────────────────────────────────────

async function syncSellers(companyId: string, runId: string): Promise<number> {
  const db = integrDb()
  let count = 0

  await bsaleFetchAll<any>('/users.json', { limit: 50 }, {
    onPage: async (page, batch) => {
      const records = batch.map((s: any) => ({
        company_id: companyId,
        bsale_id: s.id,
        name: s.firstName ? `${s.firstName} ${s.lastName || ''}`.trim() : s.name || '',
        email: s.email || null,
        active: s.state === 0,
        raw_json: s,
        synced_at: new Date().toISOString(),
      }))

      const { error } = await db.from('bsale_sellers').upsert(records, {
        onConflict: 'company_id, bsale_id',
        ignoreDuplicates: false,
      })
      if (error) console.error(`[syncSellers] page ${page} error:`, error.message)
      count += records.length
    },
  })

  return count
}

async function syncSellersForCompanyFull(companyId: string, runId: string): Promise<{ count: number; pages: number }> {
  const db = integrDb()
  let count = 0
  let pages = 0

  await bsaleFetchAllForCompany<BsaleDocumentSeller & { state?: number }>({ companyId, path: '/users.json' }, async (_page, batch) => {
    pages++
    const records = batch.map((seller) => ({
      company_id: companyId,
      bsale_id: seller.id,
      name: seller.firstName ? `${seller.firstName} ${seller.lastName || ''}`.trim() : seller.name || '',
      email: seller.email || null,
      active: seller.state === 0,
      raw_json: seller,
      bsale_sync_run_id: runId,
      synced_at: new Date().toISOString(),
    }))
    if (!records.length) return
    const { error } = await db.from('bsale_sellers').upsert(records, {
      onConflict: 'company_id,bsale_id',
      ignoreDuplicates: false,
    })
    if (error) throw new Error(`Error sincronizando vendedores FULL: ${error.message}`)
    count += records.length
  })

  return { count, pages }
}

function resolveDocumentTypeId(doc: BsaleDocumentForSellerSync) {
  return doc.documentTypeId ?? (doc.document_type?.id != null ? Number(doc.document_type.id) : null)
}

function normalizeDocumentSellerName(seller: BsaleDocumentSeller) {
  return [seller?.firstName, seller?.lastName].filter(Boolean).join(' ').trim() || seller?.name || null
}

async function fetchDocumentSellers(docId: number, companyId: string) {
  const { baseUrl, headers } = bsaleConfig(companyId)
  const response = await fetch(`${baseUrl}/documents/${docId}/sellers.json`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(20000),
  })

  if (response.status === 404 || response.status === 400) return { items: [], raw: null }
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}: ${body.substring(0, 120)}`)
  }

  const raw = await response.json() as BsaleDocumentSellersResponse
  return { items: raw?.items || [], raw }
}

export async function syncDocumentSellersForDocuments(companyId: string, documents: BsaleDocumentForSellerSync[]) {
  const db = integrDb()
  const relevantDocuments = documents.filter(doc => [2, 5, 23].includes(Number(resolveDocumentTypeId(doc))))
  let upserted = 0
  let errors = 0
  let empty = 0
  const records: BsaleDocumentSellerRecord[] = []

  for (const doc of relevantDocuments) {
    try {
      const { items, raw } = await fetchDocumentSellers(doc.id, companyId)
      if (!items.length) {
        empty++
        continue
      }

      items.forEach((seller, index) => {
        const sellerId = Number(seller?.id)
        if (!Number.isFinite(sellerId)) return
        const rawPayload = { document_sellers: raw, seller }
        records.push({
          company_id: companyId,
          bsale_document_id: doc.id,
          document_type_id: resolveDocumentTypeId(doc),
          document_number: doc.number ?? null,
          seller_bsale_id: sellerId,
          seller_name: normalizeDocumentSellerName(seller),
          seller_first_name: seller?.firstName || null,
          seller_last_name: seller?.lastName || null,
          seller_email: seller?.email || null,
          seller_office: seller?.office?.id != null ? String(seller.office.id) : null,
          seller_percent: seller?.percent ?? seller?.percentage ?? null,
          seller_amount: seller?.amount ?? seller?.commissionAmount ?? null,
          is_primary: index === 0,
          source: 'documents_sellers_endpoint',
          raw_payload: rawPayload,
          payload_hash: crypto.createHash('sha256').update(JSON.stringify(rawPayload)).digest('hex'),
          last_sync_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
      })
    } catch (error: unknown) {
      errors++
      console.error(`[syncDocumentSellers] doc ${doc.id} error:`, error instanceof Error ? error.message : error)
    }
  }

  for (let i = 0; i < records.length; i += 100) {
    const batch = records.slice(i, i + 100)
    const { error } = await db.from('bsale_document_sellers').upsert(batch, {
      onConflict: 'company_id,bsale_document_id,seller_bsale_id',
      ignoreDuplicates: false,
    })
    if (error) {
      errors += batch.length
      console.error('[syncDocumentSellers] upsert error:', error.message)
    } else {
      upserted += batch.length
    }
  }

  return { scanned: relevantDocuments.length, upserted, empty, errors }
}

function cleanCodeForSync(code: any): string | null {
  if (!code || typeof code !== 'string') return null
  const cleaned = code.replace(/[^0-9kK]/g, '').toUpperCase()
  return cleaned === '' ? null : cleaned
}

function resolveBusinessNameForSync(client: any): string {
  if (client.company && client.company.trim() !== '') return client.company.trim()
  const first = client.firstName ? client.firstName.trim() : ''
  const last = client.lastName ? client.lastName.trim() : ''
  const full = `${first} ${last}`.trim()
  if (full !== '') return full
  return `Cliente Bsale ${client.id}`
}

async function syncCommercialCustomerFromHydratedClient(companyId: string, client: any) {
  const db = comercialDb()
  const bsaleClientId = client.id
  const rut = client.code || null
  const record = {
    company_id: companyId,
    bsale_client_id: bsaleClientId,
    source: 'BSALE',
    rut,
    rut_clean: cleanCodeForSync(rut),
    business_name: resolveBusinessNameForSync(client),
    fantasy_name: null,
    email: (client.email && client.email.trim() !== '') ? client.email.trim().toLowerCase() : null,
    phone: client.phone ? client.phone.trim() : null,
    mobile: null,
    address: client.address ? client.address.trim() : null,
    city: client.city ? client.city.trim() : null,
    commune: client.municipality ? client.municipality.trim() : null,
    region: client.city || null,
    business_activity: client.activity || null,
    credit_limit: client.maxCredit ? parseFloat(client.maxCredit) : null,
    is_active: client.state === 0,
    last_bsale_sync_at: new Date().toISOString(),
  }

  const { data: existing, error: fetchErr } = await db
    .from('customers')
    .select('id, notes, fantasy_name')
    .eq('company_id', companyId)
    .eq('source', 'BSALE')
    .eq('bsale_client_id', bsaleClientId)
    .maybeSingle()

  if (fetchErr) throw fetchErr

  if (existing) {
    const { error: updateErr } = await db
      .from('customers')
      .update({
        ...record,
        notes: existing.notes,
        fantasy_name: existing.fantasy_name || record.fantasy_name,
      })
      .eq('id', existing.id)

    if (updateErr) throw updateErr
    return
  }

  const { error: insertErr } = await db.from('customers').insert(record)
  if (insertErr) throw insertErr
}

async function hydrateOrphanClients(companyId: string, runId: string, requestedClientIds?: number[]): Promise<{ hydrated: number; errors: number; orphanIds: number[] }> {
  const db = integrDb()
  let hydrated = 0
  let errors = 0

  const { data: docClients } = await db
    .from('bsale_documents')
    .select('client_id')
    .not('client_id', 'is', null)
    .eq('company_id', companyId)

  const { data: existingClients } = await db
    .from('bsale_clients')
    .select('bsale_client_id')
    .eq('company_id', companyId)

  const existingSet = new Set((existingClients || []).map((c: any) => c.bsale_client_id))
  const orphanIds = requestedClientIds
    ? [...new Set(requestedClientIds.filter(Number.isFinite))]
    : [...new Set((docClients || []).map((d: any) => d.client_id).filter((id: number) => !existingSet.has(id)))]

  if (orphanIds.length === 0) return { hydrated: 0, errors: 0, orphanIds: [] }

  console.log(`[hydrateOrphanClients] Found ${orphanIds.length} orphan client_ids: ${orphanIds.join(', ')}`)

  for (const clientId of orphanIds) {
    try {
      const { baseUrl: orphanBase, headers: orphanHeaders } = bsaleConfig(companyId)
      const url = `${orphanBase}/clients/${clientId}.json`
      const response = await fetch(url, {
        method: 'GET',
        headers: orphanHeaders,
        signal: AbortSignal.timeout(15000),
      })

      if (!response.ok) {
        if (response.status === 404) {
          console.log(`[hydrateOrphanClients] Client ${clientId} not found in Bsale (404), skipping`)
          errors++
          continue
        }
        console.error(`[hydrateOrphanClients] HTTP ${response.status} for client ${clientId}`)
        errors++
        continue
      }

      const client = await response.json()
      const rut = client.code
      const cleanedRut = cleanCodeForSync(rut)
      const businessName = resolveBusinessNameForSync(client)
      const email = (client.email && client.email.trim() !== '') ? client.email.trim().toLowerCase() : null
      const phone = client.phone ? client.phone.trim() : null
      const address = client.address ? client.address.trim() : null
      const city = client.city ? client.city.trim() : null
      const commune = client.municipality ? client.municipality.trim() : null
      const creditLimit = client.maxCredit ? parseFloat(client.maxCredit) : null
      const hash = crypto.createHash('md5').update(JSON.stringify(client)).digest('hex')

      const record = {
        company_id: companyId,
        bsale_client_id: clientId,
        code: rut,
        code_clean: cleanedRut,
        business_name: businessName,
        first_name: client.firstName || null,
        last_name: client.lastName || null,
        email,
        phone,
        mobile: null,
        address,
        city,
        commune,
        region: null,
        district: null,
        activity: client.activity || null,
        company: client.company || null,
        client_type: null,
        price_list_id: client.price_list?.id || null,
        payment_type_id: client.payment_type?.id || null,
        credit_limit: creditLimit,
        credit_days: null,
        is_active_bsale: client.state === 0,
        raw_payload: client,
        payload_hash: hash,
        last_seen_at: new Date().toISOString(),
        last_sync_at: new Date().toISOString(),
      }

      const { error: upsertErr } = await db
        .from('bsale_clients')
        .upsert(record, { onConflict: 'company_id, bsale_client_id', ignoreDuplicates: false })

      if (upsertErr) {
        console.error(`[hydrateOrphanClients] Error upserting client ${clientId}: ${upsertErr.message}`)
        errors++
        continue
      }

      try {
        await syncCommercialCustomerFromHydratedClient(companyId, client)
      } catch (commercialErr: any) {
        console.error(`[hydrateOrphanClients] Error syncing commercial customer ${clientId}: ${commercialErr.message}`)
        errors++
        continue
      }

      hydrated++
      console.log(`[hydrateOrphanClients] Hydrated client ${clientId}: ${businessName}`)
    } catch (err: any) {
      console.error(`[hydrateOrphanClients] Error processing client ${clientId}: ${err.message}`)
      errors++
    }
  }

  console.log(`[hydrateOrphanClients] Done: ${hydrated} hydrated, ${errors} errors`)
  return { hydrated, errors, orphanIds }
}


type VariantCostHistoryEntry = {
  admissionDate: string | null
  cost: number
  quantity: number
}

type VariantCostFetchResult =
  | {
      status: 'ok'
      cost: {
        averageCost: number
        totalCost: number
        parsedHistory: VariantCostHistoryEntry[]
        raw: Record<string, unknown>
      }
    }
  | { status: 'not_found' }
  | { status: 'error'; message: string }

async function getVariantCost(bsaleVariantId: number, companyId: string): Promise<VariantCostFetchResult> {
  const { baseUrl, headers } = bsaleConfig(companyId)
  const url = `${baseUrl}/variants/${bsaleVariantId}/costs.json`
  const maxAttempts = 3
  let lastError = ''

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await bsaleProtectedFetch(url, {
        method: 'GET',
        headers,
        timeoutMs: 10000,
      })

      if (response.status === 404) return { status: 'not_found' }

      if (!response.ok) {
        const body = await response.text().catch(() => '')
        lastError = `HTTP ${response.status}${body ? `: ${body.slice(0, 160)}` : ''}`
        const transient = response.status === 429 || response.status >= 500
        if (transient && attempt < maxAttempts - 1) {
          const retryAfterSeconds = parseBsaleRetryAfterSeconds(response.headers.get('retry-after'), body, 1)
          const waitMs = Math.min(30000, Math.max(250 * 2 ** attempt, retryAfterSeconds * 1000))
          await new Promise(resolve => setTimeout(resolve, waitMs))
          continue
        }
        return { status: 'error', message: lastError }
      }

      const data = await response.json() as {
        averageCost?: unknown
        totalCost?: unknown
        history?: Array<{ admissionDate?: unknown; cost?: unknown; quantity?: unknown }>
        [key: string]: unknown
      }
      return {
        status: 'ok',
        cost: {
          averageCost: Number(data.averageCost) || 0,
          totalCost: Number(data.totalCost) || 0,
          parsedHistory: (data.history || []).map((h) => ({
            admissionDate: h.admissionDate ? new Date(Number(h.admissionDate) * 1000).toISOString() : null,
            cost: Number(h.cost) || 0,
            quantity: Number(h.quantity) || 0,
          })),
          raw: data,
        },
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      if (/BSALE_SYNC_LEASE/.test(lastError)) return { status: 'error', message: lastError }
      if (attempt < maxAttempts - 1) {
        await new Promise(resolve => setTimeout(resolve, Math.min(5000, 250 * 2 ** attempt)))
        continue
      }
      return { status: 'error', message: lastError }
    }
  }

  return { status: 'error', message: lastError || 'Error desconocido consultando costo Bsale' }
}

async function syncCosts(companyId: string, runId: string): Promise<{
  processed: number
  withCost: number
  zeroCost: number
  errors: number
  errorMessages: string[]
}> {
  const db = integrDb()
  let processed = 0
  let withCost = 0
  let zeroCost = 0
  let errors = 0
  const errorDetails: string[] = []

  // Solo variantes activas en Bsale (state = 0).
  type ActiveVariantRow = { bsale_id: number | string; code: string | null }
  let allVariants: ActiveVariantRow[] = []
  let from = 0
  const pageSize = 1000

  while (true) {
    const { data: page, error } = await db
      .from('bsale_variants')
      .select('bsale_id, code')
      .eq('company_id', companyId)
      .eq('state', 0)
      .not('bsale_id', 'is', null)
      .range(from, from + pageSize - 1)

    if (error) {
      throw new Error(`Error leyendo variantes activas para costos: ${error.message}`)
    }
    if (!page || page.length === 0) break
    allVariants = allVariants.concat(page as ActiveVariantRow[])
    if (page.length < pageSize) break
    from += pageSize
  }

  const variants = allVariants

  if (!variants || variants.length === 0) {
    console.log('[syncCosts] No active variants found to process')
    return { processed: 0, withCost: 0, zeroCost: 0, errors: 0, errorMessages: [] }
  }

  console.log(`[syncCosts] Processing ${variants.length} active variants...`)
  const CONCURRENCY = 5

  for (let i = 0; i < variants.length; i += CONCURRENCY) {
    const batch = variants.slice(i, i + CONCURRENCY)
    const promises = batch.map(async (v) => {
      const variantId = Number(v.bsale_id)
      if (!variantId) return

      const result = await getVariantCost(variantId, companyId)
      processed++

      if (result.status === 'not_found') {
        zeroCost++
        return
      }
      if (result.status === 'error') {
        errors++
        errorDetails.push(`variant ${variantId}: ${result.message}`)
        return
      }

      const cost = result.cost
      const { error } = await db.from('bsale_variant_costs').upsert(
        {
          company_id: companyId,
          variant_id: variantId,
          variant_code: v.code || null,
          average_cost: cost.averageCost,
          total_cost: cost.totalCost,
          cost_history: cost.parsedHistory.length > 0 ? cost.parsedHistory : null,
          raw_json: cost.raw,
          bsale_sync_run_id: runId,
          synced_at: new Date().toISOString(),
        },
        {
          onConflict: 'company_id, variant_id',
          ignoreDuplicates: false,
        }
      )

      if (error) {
        errors++
        errorDetails.push(`variant ${variantId}: ${error.message}`)
        return
      }

      if (cost.averageCost > 0) withCost++
      else zeroCost++
    })

    await Promise.allSettled(promises)

    if ((i + CONCURRENCY) % 100 < CONCURRENCY || i + CONCURRENCY >= variants.length) {
      console.log(`[syncCosts] Progress: ${Math.min(i + CONCURRENCY, variants.length)}/${variants.length} (ok: ${withCost}, zero: ${zeroCost}, err: ${errors})`)
    }
  }

  if (errorDetails.length > 0) {
    console.error(`[syncCosts] Errors (${errorDetails.length}):`, errorDetails.slice(0, 5).join('; '))
  }

  return { processed, withCost, zeroCost, errors, errorMessages: errorDetails.slice(0, 20) }
}

export async function syncBsaleCosts(companyId: string, options?: { trigger?: string }): Promise<{
  success: boolean
  runId?: string
  counts?: Record<string, number>
  error?: string
}> {
  if (!companyId) {
    return { success: false, error: 'companyId es requerido' }
  }

  let run: SyncRun | null = null

  try {
    run = await createSyncRun(companyId, options?.trigger ?? 'MANUAL')
    const runId = run.id

    console.log('[bsale-sync] Iniciando sync de costos...')
    const result = await syncCosts(companyId, runId)
    console.log(`[bsale-sync] Costos: ${result.processed} procesados, ${result.withCost} con costo, ${result.zeroCost} sin costo, ${result.errors} errores`)

    const counts: Record<string, number> = {
      variant_costs_processed: result.processed,
      variant_costs_with_cost: result.withCost,
      variant_costs_zero: result.zeroCost,
      variant_costs_errors: result.errors,
    }

    const errorMessage = result.errors > 0
      ? `Costos con ${result.errors} error(es): ${result.errorMessages.slice(0, 3).join('; ')}`
      : undefined
    await finishSyncRun(
      runId,
      result.errors > 0 ? 'PARTIAL' : 'COMPLETED',
      { costs: result.processed },
      errorMessage,
      counts,
    )

    return {
      success: result.errors === 0,
      runId,
      counts,
      ...(errorMessage ? { error: errorMessage } : {}),
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Error desconocido'
    console.error('[bsale-sync] Error en syncCosts:', errMsg)

    if (run?.id) {
      await finishSyncRun(run.id, 'FAILED', {}, errMsg).catch(e =>
        console.error('[bsale-sync] Error al finalizar sync run:', e.message)
      )
    }

    return { success: false, error: errMsg }
  }
}

async function shouldRunDailyVariantCostSync(companyId: string): Promise<boolean> {
  const { data, error } = await integrDb()
    .from('bsale_variant_costs')
    .select('synced_at')
    .eq('company_id', companyId)
    .order('synced_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) throw new Error(`Error leyendo último sync de costos: ${error.message}`)
  const lastSyncedAt = (data as { synced_at?: string | null } | null)?.synced_at
  if (!lastSyncedAt) return true
  const ageMs = Date.now() - Date.parse(lastSyncedAt)
  return !Number.isFinite(ageMs) || ageMs >= 24 * 60 * 60 * 1000
}

// ─── Sync Sales (Documents + Details) ─────────────────────────────

async function fetchAllDocuments(
  companyId: string,
  runId: string,
  dateFrom: Date,
  dateTo: Date
): Promise<{ documents: any[]; pages: number }> {
  const allDocs: any[] = []
  const LIMIT = 50
  let offset = 0
  let pages = 0
  const rangeEncoded = encodeURIComponent(`[${Math.floor(dateFrom.getTime() / 1000)},${Math.floor(dateTo.getTime() / 1000)}]`)
  const { baseUrl, headers } = bsaleConfig(companyId)

  while (true) {
    const url = `${baseUrl}/documents.json?limit=${LIMIT}&offset=${offset}&emissiondaterange=${rangeEncoded}`
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(30000),
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`Bsale API error ${response.status} at offset ${offset}: ${body.substring(0, 100)}`)
    }

    const data = await response.json()
    const items = data.items || []
    allDocs.push(...items)
    pages++

    if (items.length < LIMIT) break
    offset += LIMIT
  }

  return { documents: allDocs, pages }
}

async function syncDocuments(
  companyId: string, 
  runId: string, 
  options: { days?: number, dateFrom?: string, dateTo?: string }
): Promise<{
  docsCount: number
  documentErrors: number
  detailsCount: number
  detailErrors: number
  sellerSync: { scanned: number; upserted: number; empty: number; errors: number }
  pages: number
  documentPaymentErrors: number
}> {
  const db = integrDb()
  
  let dateTo = new Date()
  let dateFrom = new Date(dateTo.getTime() - (options.days || 180) * 86400000)

  if (options.dateTo) {
    dateTo = new Date(options.dateTo + 'T23:59:59')
  }
  if (options.dateFrom) {
    dateFrom = new Date(options.dateFrom + 'T00:00:00')
  }

  console.log(`[syncSales] Fetching documents from ${dateFrom.toISOString().slice(0, 10)} to ${dateTo.toISOString().slice(0, 10)}`)

  const { documents, pages } = await fetchAllDocuments(companyId, runId, dateFrom, dateTo)
  console.log(`[syncSales] Documents fetched: ${documents.length} in ${pages} pages`)

  const clientIds = [...new Set(documents
    .map((document: any) => Number(document.client?.id ?? document.clientId))
    .filter(Number.isFinite))]
  const saleConditions = new Map<number, number | null>()
  for (let i = 0; i < clientIds.length; i += 200) {
    const { data, error } = await db
      .from('bsale_clients')
      .select('bsale_client_id, raw_payload')
      .eq('company_id', companyId)
      .in('bsale_client_id', clientIds.slice(i, i + 200))
    if (error) throw new Error(`Error leyendo condiciones de venta: ${error.message}`)
    for (const row of data || []) {
      saleConditions.set(Number(row.bsale_client_id), saleConditionIdFromClientPayload(row.raw_payload))
    }
  }

  const documentPaymentAmounts = new Map<number, number | null>()
  let documentPaymentErrors = 0
  for (let i = 0; i < documents.length; i += 3) {
    const batch = documents.slice(i, i + 3)
    const results = await Promise.all(batch.map(async (document: any) => {
      try {
        const payments = await bsaleFetchAllForCompany<BsaleDocumentPayment>({
          companyId,
          path: `/documents/${document.id}/payments.json`,
        })
        return { id: Number(document.id), amount: payments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0) }
      } catch (error) {
        documentPaymentErrors++
        console.error(`[syncSales] Error fetching document payments for ${document.id}:`, error instanceof Error ? error.message : error)
        return { id: Number(document.id), amount: null }
      }
    }))
    for (const result of results) documentPaymentAmounts.set(result.id, result.amount)
  }

  // Upsert documents in batches
  let docsCount = 0
  let documentErrors = 0
  let detailsCount = 0
  let detailErrors = 0

  for (let i = 0; i < documents.length; i += 50) {
    const batch = documents.slice(i, i + 50)
    const records = batch.map((d: any) => ({
      company_id: companyId,
      bsale_id: d.id,
      number: d.number ?? null,
      emission_date: d.emissionDate ? new Date(d.emissionDate * 1000).toISOString().slice(0, 10) : null,
      generation_date: d.generationDate ? new Date(d.generationDate * 1000).toISOString() : null,
      total_amount: d.totalAmount ?? null,
      document_level_payments_amount: documentPaymentAmounts.get(Number(d.id)) ?? null,
      sale_condition_id: saleConditions.get(Number(d.client?.id ?? d.clientId)) ?? null,
      net_amount: d.netAmount ?? null,
      tax_amount: d.taxAmount ?? null,
      exempt_amount: d.exemptAmount ?? null,
      document_type_id: d.documentTypeId ?? d.document_type?.id ?? null,
      client_id: d.client?.id ?? d.clientId ?? null,
      office_id: d.office?.id ?? d.officeId ?? null,
      state: d.state ?? null,
      tracking_number: d.trackingNumber || null,
      url_pdf: d.urlPdf || null,
      raw_json: d,
      bsale_sync_run_id: runId,
      synced_at: new Date().toISOString(),
    }))

    const { error } = await db.from('bsale_documents').upsert(records, {
      onConflict: 'company_id, bsale_id',
      ignoreDuplicates: false,
    })
    if (error) {
      documentErrors += records.length
      console.error(`[syncSales] Document batch error:`, error.message)
    }
    else docsCount += records.length
  }

  const sellerSync = await syncDocumentSellersForDocuments(companyId, documents)
  console.log(`[syncSales] Document sellers: scanned=${sellerSync.scanned} upserted=${sellerSync.upserted} empty=${sellerSync.empty} errors=${sellerSync.errors}`)

  // Fetch details with retry + backoff + classification
  console.log(`[syncSales] Fetching details for ${documents.length} documents...`)
  const CONCURRENCY = 3
  const MAX_RETRIES = 3

  interface DetailResult {
    docId: number
    status: 'OK' | 'WITHOUT_DETAILS' | 'ERROR'
    detailCount: number
  }

  const allDocDetails: DetailResult[] = []

  for (let i = 0; i < documents.length; i += CONCURRENCY) {
    const batch = documents.slice(i, i + CONCURRENCY)
    const promises = batch.map(async (doc: any): Promise<DetailResult> => {
      let lastError: string | null = null

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
          if (attempt > 1) {
            const delay = attempt * 2000
            await new Promise(r => setTimeout(r, delay))
          }

          const { baseUrl: detailBase, headers: detailHeaders } = bsaleConfig(companyId)
          const url = `${detailBase}/documents/${doc.id}/details.json?limit=50`
          const response = await fetch(url, {
            method: 'GET',
            headers: detailHeaders,
            signal: AbortSignal.timeout(20000),
          })

          if (response.status === 404 || response.status === 400) {
            return { docId: doc.id, status: 'WITHOUT_DETAILS', detailCount: 0 }
          }

          if (response.status === 429) {
            lastError = `HTTP 429 (rate limited)`
            await new Promise(r => setTimeout(r, attempt * 3000))
            continue
          }

          if (!response.ok) {
            lastError = `HTTP ${response.status}`
            continue
          }

          const data = await response.json()
          const details = data.items || []

          if (details.length === 0) {
            return { docId: doc.id, status: 'WITHOUT_DETAILS', detailCount: 0 }
          }

          const detailRecords = details.map((det: any, idx: number) => {
            const vid = det.variant?.id ? Number(det.variant.id) : null
            const vcode = det.variant?.code ? normalizeSku(det.variant.code) : null

            return {
              company_id: companyId,
              bsale_id: det.id,
              bsale_document_id: doc.id,
              related_detail_bsale_id: normalizeBsaleRelatedDetailId(det.relatedDetailId),
              line_number: det.lineNumber ?? idx,
              quantity: det.quantity ?? 0,
              net_unit_value: det.netUnitValue ?? det.netUnitValueRaw ?? 0,
              total_unit_value: det.totalUnitValue ?? 0,
              net_amount: det.netAmount ?? 0,
              tax_amount: det.taxAmount ?? 0,
              total_amount: det.totalAmount ?? 0,
              net_discount: det.netDiscount ?? 0,
              variant_id: vid,
              variant_code: vcode,
              variant_description: det.variant?.description || null,
              raw_json: det,
              bsale_sync_run_id: runId,
              synced_at: new Date().toISOString(),
            }
          })

          const { error } = await db.from('bsale_document_details').upsert(detailRecords, {
            onConflict: 'company_id, bsale_id',
            ignoreDuplicates: false,
          })

          if (error) {
            lastError = `DB: ${error.message}`
            continue
          }

          detailsCount += detailRecords.length

          // Fetch XML for references if it is a Credit Note (Type 2 or 61 in SII, bsale internal type 2) and has urlXml
          if (doc.documentTypeId == 2 || doc.document_type?.id == 2) {
             console.log(`[syncSales] NC Detected. Folio: ${doc.number}, urlXml: ${doc.urlXml ? 'YES' : 'NO'}`);
          }

          if ((doc.documentTypeId == 2 || doc.document_type?.id == 2) && doc.urlXml) {
            try {
              console.log(`[syncSales] Fetching XML for NC ${doc.number}...`)
              const xmlRes = await fetch(doc.urlXml, { signal: AbortSignal.timeout(15000) })
              if (xmlRes.ok) {
                const xmlText = await xmlRes.text()
                const refs = await extractBsaleDocumentReferencesFromXml(xmlText)
                if (refs.length > 0) {
                  const refRecords = refs.map((r, i) => {
                    const lineStr = r.NroLinRef || String(i + 1)
                    const folioStr = r.FolioRef || ''
                    const codeStr = r.CodRef || ''
                    const sourceKey = `${doc.id}_${lineStr}_${folioStr}_${codeStr}`
                    return {
                      company_id: companyId,
                      source_key: sourceKey,
                      bsale_document_id: doc.id,
                      line_number: Number(r.NroLinRef) || (i + 1),
                      referenced_document_type: r.TpoDocRef,
                      referenced_document_number: r.FolioRef,
                      reference_code: r.CodRef,
                      reference_reason: r.RazonRef,
                      reference_date: r.FchRef || null,
                      raw_json: r,
                      bsale_sync_run_id: runId,
                      synced_at: new Date().toISOString()
                    }
                  })
                  const { error: dbErr } = await db.from('bsale_document_references').upsert(refRecords, {
                    onConflict: 'company_id, source_key',
                    ignoreDuplicates: false
                  })
                  if (dbErr) {
                    console.error(`[syncSales] DB Error upserting refs for ${doc.id}:`, dbErr.message);
                  } else {
                    console.log(`[syncSales] Successfully upserted ${refRecords.length} references for ${doc.id}`);
                  }
                }
              } else {
                 console.error(`[syncSales] HTTP Error fetching XML for doc ${doc.id}: ${xmlRes.status}`);
              }
            } catch (xmlErr: any) {
              console.error(`[syncSales] Error fetching XML for doc ${doc.id}: ${xmlErr.message}`)
            }
            // Don't fail the entire detail sync if XML fails
          }

          if (doc.document_type?.id === 5) {
            console.log(`[syncSales] Fetching references for Factura ${doc.number}...`)
            try {
              const { baseUrl: refsBase, headers: refsHeaders } = bsaleConfig(companyId)
              const refsRes = await fetch(`${refsBase}/documents/${doc.id}/references.json`, { headers: refsHeaders })
              if (refsRes.ok) {
                const refsData = await refsRes.json()
                if (refsData && refsData.items && refsData.items.length > 0) {
                  const refRecords = refsData.items.map((r: any) => ({
                    company_id: companyId,
                    bsale_id: r.id,
                    bsale_document_id: doc.id,
                    source_document_type_id: doc.document_type?.id || null,
                    source_document_number: doc.number || null,
                    referenced_document_id: r.referenceDocumentId || null,
                    referenced_document_number: r.number || null,
                    referenced_document_type_id: r.referenceDocumentTypeId || null,
                    reference_code: r.referenceCode || null,
                    reference_reason: r.reason || null,
                    reference_date: r.date ? new Date(r.date * 1000).toISOString() : null,
                    raw_json: r,
                    bsale_sync_run_id: runId,
                    synced_at: new Date().toISOString()
                  }))

                  const { error: dbErr } = await integrDb().from('bsale_document_references').upsert(refRecords, {
                    onConflict: 'company_id, bsale_id'
                  })
                  if (dbErr) {
                    console.error(`[syncSales] DB Error upserting refs for Factura ${doc.id}:`, dbErr.message);
                  } else {
                    console.log(`[syncSales] Successfully upserted ${refRecords.length} references for Factura ${doc.id}`);
                  }
                }
              } else {
                 console.error(`[syncSales] HTTP Error fetching references for Factura ${doc.id}: ${refsRes.status}`);
              }
            } catch (refsErr: any) {
              console.error(`[syncSales] Error fetching references for Factura ${doc.id}:`, refsErr.message)
            }
          }

          return { docId: doc.id, status: 'OK', detailCount: detailRecords.length }
        } catch (err: any) {
          lastError = err?.message || 'unknown error'
          if (err?.name === 'AbortError') lastError = 'timeout'
        }
      }

      return { docId: doc.id, status: 'ERROR', detailCount: 0 }
    })

    const results = await Promise.allSettled(promises)
    for (const r of results) {
      if (r.status === 'fulfilled') allDocDetails.push(r.value)
      else detailErrors++
    }

    if ((i + CONCURRENCY) % 200 < CONCURRENCY || i + CONCURRENCY >= documents.length) {
      const ok = allDocDetails.filter(d => d.status === 'OK').length
      const nodet = allDocDetails.filter(d => d.status === 'WITHOUT_DETAILS').length
      const err = allDocDetails.filter(d => d.status === 'ERROR').length
      const pct = documents.length > 0 ? ((ok / documents.length) * 100).toFixed(1) : '0'
      console.log(`[syncSales] ${Math.min(i + CONCURRENCY, documents.length)}/${documents.length} | OK:${ok} (${pct}%) | NoDet:${nodet} | Err:${err} | details:${detailsCount}`)
    }
  }

  const finalOk = allDocDetails.filter(d => d.status === 'OK').length
  const finalNoDet = allDocDetails.filter(d => d.status === 'WITHOUT_DETAILS').length
  const finalErr = allDocDetails.filter(d => d.status === 'ERROR').length
  const coverage = documents.length > 0 ? ((finalOk / documents.length) * 100).toFixed(1) : '0'

  console.log(`[syncSales] FINAL: docs=${documents.length} OK=${finalOk} (${coverage}%) NoDet=${finalNoDet} Err=${finalErr} details=${detailsCount}`)

  return { docsCount, documentErrors, detailsCount, detailErrors: finalErr, sellerSync, pages, documentPaymentErrors }
}

type DirectedDocument = {
  id: number
  number?: number | string | null
  documentTypeId?: number | string | null
  document_type?: { id?: number | string | null } | null
  emissionDate?: number | null
  generationDate?: number | null
  totalAmount?: number | null
  netAmount?: number | null
  taxAmount?: number | null
  exemptAmount?: number | null
  address?: string | null
  client?: { id?: number | string | null } | null
  clientId?: number | string | null
  office?: { id?: number | string | null } | null
  officeId?: number | string | null
  state?: number | string | null
  trackingNumber?: string | null
  urlPdf?: string | null
}

type DirectedDetail = {
  id?: number | string | null
  lineNumber?: number | null
  quantity?: number | null
  netUnitValue?: number | null
  netUnitValueRaw?: number | null
  totalUnitValue?: number | null
  netAmount?: number | null
  taxAmount?: number | null
  totalAmount?: number | null
  netDiscount?: number | null
  variant?: { id?: number | string | null; code?: string | null; description?: string | null } | null
}

class DirectedDocumentSelectionError extends Error {
  constructor(public status: 'INVALID_DOCUMENT' | 'AMBIGUOUS', message: string) {
    super(message)
    this.name = 'DirectedDocumentSelectionError'
  }
}

function directedDocumentTypeId(document: DirectedDocument) {
  return toNumber(document.documentTypeId ?? document.document_type?.id)
}

async function fetchDirectedDocument(companyId: string, invoiceNumber: string, scope?: { amount: number; emissionDate?: string; address?: string }): Promise<DirectedDocument | null> {
  const query = new URLSearchParams({ number: invoiceNumber, limit: '50' })
  const { baseUrl: dirBase, headers: dirHeaders } = bsaleConfig(companyId)
  const response = await fetch(`${dirBase}/documents.json?${query.toString()}`, {
    method: 'GET',
    headers: dirHeaders,
    signal: AbortSignal.timeout(30000),
  })

  if (response.status === 404) return null
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`Bsale API error ${response.status}: ${body.substring(0, 120)}`)
  }

  const data = await response.json() as { items?: DirectedDocument[] }
  const matches = (data.items || []).filter(document => String(document.number) === invoiceNumber)
  if (!scope) {
    const validInvoices = matches.filter(document => directedDocumentTypeId(document) === 5 && toNumber(document.state) === 0)
    if (validInvoices.length === 1) return validInvoices[0]
    if (validInvoices.length > 1) {
      throw new DirectedDocumentSelectionError('AMBIGUOUS', `Más de una factura electrónica vigente para el folio ${invoiceNumber}`)
    }
    if (matches.length > 0) {
      throw new DirectedDocumentSelectionError('INVALID_DOCUMENT', `No hay una factura electrónica vigente para el folio ${invoiceNumber}`)
    }
    return null
  }
  if (matches.length <= 1) return matches[0] || null
  const normalizedAddress = scope.address?.trim().toLocaleLowerCase()
  const contextualMatches = matches.filter(document => {
    const typeId = directedDocumentTypeId(document)
    const emissionDate = document.emissionDate == null ? null : new Date(document.emissionDate * 1000).toISOString().slice(0, 10)
    const amountMatches = Number(document.totalAmount) === scope.amount || Number(document.netAmount) === scope.amount
    const addressMatches = !normalizedAddress || documentAddress(document)?.trim().toLocaleLowerCase() === normalizedAddress
    return (typeId === 5 || typeId === 7) && Number(document.state) === 0 && emissionDate === scope.emissionDate && amountMatches && addressMatches
  })
  if (contextualMatches.length > 1) throw new Error(`Más de un documento Bsale coincide con la guía para el folio ${invoiceNumber}`)
  return contextualMatches[0] || null
}

function documentAddress(document: DirectedDocument) {
  return document.address ?? null
}

async function syncDirectedClient(companyId: string, clientId: number, runId: string) {
  const db = integrDb()
  const { data: existing, error: existingError } = await db
    .from('bsale_clients')
    .select('bsale_client_id')
    .eq('company_id', companyId)
    .eq('bsale_client_id', clientId)
    .maybeSingle()
  if (existingError) throw existingError
  if (existing) return true

  const { baseUrl: clientBase, headers: clientHeaders } = bsaleConfig(companyId)
  const response = await fetch(`${clientBase}/clients/${clientId}.json`, {
    method: 'GET',
    headers: clientHeaders,
    signal: AbortSignal.timeout(20000),
  })
  if (response.status === 404) return false
  if (!response.ok) throw new Error(`Bsale client API error ${response.status}`)
  const client = await response.json()
  const now = new Date().toISOString()
  const record = {
    company_id: companyId,
    bsale_client_id: client.id,
    code: client.code || null,
    code_clean: cleanCodeForSync(client.code),
    business_name: resolveBusinessNameForSync(client),
    first_name: client.firstName || null,
    last_name: client.lastName || null,
    email: client.email || null,
    phone: client.phone || null,
    mobile: null,
    address: client.address || null,
    city: client.city || null,
    commune: client.municipality || null,
    region: null,
    district: null,
    activity: client.activity || null,
    company: client.company || null,
    client_type: null,
    price_list_id: client.price_list?.id || null,
    payment_type_id: client.payment_type?.id || null,
    credit_limit: client.maxCredit ? Number(client.maxCredit) : null,
    credit_days: null,
    is_active_bsale: client.state === 0,
    raw_payload: client,
    payload_hash: crypto.createHash('sha256').update(JSON.stringify(client)).digest('hex'),
    last_seen_at: now,
    last_sync_at: now,
    bsale_sync_run_id: runId,
  }
  const { error } = await db.from('bsale_clients').upsert(record, {
    onConflict: 'company_id,bsale_client_id',
    ignoreDuplicates: false,
  })
  if (error) throw error
  await syncCommercialCustomerFromHydratedClient(companyId, client)
  return true
}

async function upsertDirectedDocument(companyId: string, runId: string, document: DirectedDocument) {
  await upsertBsaleDocument(integrDb(), companyId, runId, document)
}

async function fetchAndUpsertDirectedDetails(companyId: string, runId: string, document: DirectedDocument) {
  const { baseUrl: dBase, headers: dHeaders } = bsaleConfig(companyId)
  const response = await fetch(`${dBase}/documents/${document.id}/details.json?limit=50`, {
    method: 'GET',
    headers: dHeaders,
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error(`Detalles Bsale HTTP ${response.status}`)
  const data = await response.json() as { items?: DirectedDetail[] }
  const details = data.items || []
  if (details.length === 0) return 0
  await upsertBsaleDocumentDetails(integrDb(), companyId, runId, document.id, details)

  return details.length
}

async function convergeDirectedCustomerIdentity(companyId: string, invoiceNumber: string, customerId: number, scope?: { routeGuideId?: string; settlementId?: string }) {
  const db = integrDb()
  const { data: guideItems, error: guideError } = await db.schema('logistica')
    .from('route_guide_items')
    .select('id, customer_bsale_id')
    .eq('company_id', companyId)
    .eq('invoice_number', invoiceNumber)
    .match(scope?.routeGuideId ? { route_guide_id: scope.routeGuideId } : {})
  if (guideError) throw guideError

  const existingIds = [...new Set((guideItems || []).map(item => item.customer_bsale_id).filter((id): id is number => id != null))]
  if (existingIds.some(id => id !== customerId)) {
    return { guideUpdated: 0, settlementUpdated: 0, conflict: true }
  }
  const guideIds = (guideItems || []).map(item => item.id)
  let guideUpdated = 0
  if (guideIds.length > 0) {
    const { data, error } = await db.schema('logistica').from('route_guide_items')
      .update({ customer_bsale_id: customerId })
      .in('id', guideIds)
      .is('customer_bsale_id', null)
      .select('id')
    if (error) throw error
    guideUpdated = data?.length || 0
  }

  let settlementUpdated = 0
  if (guideIds.length > 0) {
    const { data, error } = await db.schema('adquisiciones').from('route_settlement_items')
      .update({ customer_bsale_id: customerId })
      .in('route_guide_item_id', guideIds)
      .match(scope?.settlementId ? { settlement_id: scope.settlementId } : {})
      .is('customer_bsale_id', null)
      .select('id')
    if (error) throw error
    settlementUpdated = data?.length || 0
  }
  return { guideUpdated, settlementUpdated, conflict: false }
}

async function loadLocallyReadyDirectedDocuments(companyId: string, invoiceNumbers: string[]) {
  const db = integrDb()
  const { data: localDocuments, error: documentError } = await db
    .from('bsale_documents')
    .select('bsale_id, number, document_type_id, state, client_id')
    .eq('company_id', companyId)
    .in('number', invoiceNumbers.map(Number).filter(Number.isFinite))
  if (documentError) throw documentError

  const uniqueDocuments = new Map<string, DirectedDocument>()
  for (const document of localDocuments || []) {
    const number = String(document.number)
    if (!uniqueDocuments.has(number)) uniqueDocuments.set(number, {
      id: document.bsale_id,
      number: document.number,
      documentTypeId: document.document_type_id,
      state: document.state,
      clientId: document.client_id,
    })
  }
  const documentIds = [...uniqueDocuments.values()].map(document => document.id)
  const { data: details, error: detailError } = documentIds.length > 0
    ? await db.from('bsale_document_details').select('bsale_document_id').eq('company_id', companyId).in('bsale_document_id', documentIds)
    : { data: [], error: null }
  if (detailError) throw detailError
  const detailCounts = new Map<number, number>()
  for (const detail of details || []) detailCounts.set(detail.bsale_document_id, (detailCounts.get(detail.bsale_document_id) || 0) + 1)

  const clientIds = [...new Set([...uniqueDocuments.values()].map(document => toNumber(document.clientId)).filter((id): id is number => id !== null))]
  const { data: clients, error: clientError } = clientIds.length > 0
    ? await db.from('bsale_clients').select('bsale_client_id').eq('company_id', companyId).in('bsale_client_id', clientIds)
    : { data: [], error: null }
  if (clientError) throw clientError
  const clientSet = new Set((clients || []).map(client => Number(client.bsale_client_id)))

  const ready = new Map<string, { document: DirectedDocument; detailsCount: number; customerId: number }>()
  for (const number of invoiceNumbers) {
    const document = uniqueDocuments.get(number)
    const customerId = document ? toNumber(document.clientId) : null
    if (document && directedDocumentTypeId(document) === 5 && toNumber(document.state) === 0 && customerId !== null && clientSet.has(customerId) && (detailCounts.get(document.id) || 0) > 0) {
      ready.set(number, { document, detailsCount: detailCounts.get(document.id) || 0, customerId })
    }
  }
  return ready
}

export async function syncBsaleDocumentsForRouteGuide(input: {
  company_id: string
  invoice_numbers: string[]
  route_guide_id?: string
  settlement_id?: string
}): Promise<DirectedBsaleSyncResult> {
  const requestedNumbers = [...new Set((input?.invoice_numbers || []).map(number => String(number).trim()).filter(Boolean))]
  const emptyResult = (error: string): DirectedBsaleSyncResult => ({ success: false, requested: requestedNumbers.length, ready: 0, missing: requestedNumbers.length, documents: [], error })
  if (!input?.company_id || requestedNumbers.length === 0) return emptyResult('company_id e invoice_numbers son requeridos')

  const session = await createServerSessionClient()
  const { data: { user } } = await session.auth.getUser()
  if (!user) return emptyResult('No autorizado')
  const { data: access, error: accessError } = await session.schema('core').rpc('has_company_access', {
    p_user_id: user.id, p_company_id: input.company_id,
  })
  if (accessError || !access) return emptyResult('No tiene acceso a esta empresa')
  for (const permission of ['logistica.route_guides.view', 'logistica.route_guides.sync_bsale']) {
    const { data, error } = await session.schema('core').rpc('has_permission_for_company', {
      p_user_id: user.id, p_company_id: input.company_id, p_permission_code: permission,
    })
    if (error || !data) return emptyResult(`Permiso requerido: ${permission}`)
  }

  let run: SyncRun | null = null
  const documents: DirectedBsaleDocumentResult[] = []
  try {
    run = await createSyncRun(input.company_id, 'ROUTE_GUIDE_DIRECTED')
    const locallyReady = await loadLocallyReadyDirectedDocuments(input.company_id, requestedNumbers)
    const routeGuideContext = new Map<string, { amount: number; emissionDate?: string; address?: string }>()
    if (input.route_guide_id) {
      const { data: guideItems, error: guideItemsError } = await integrDb().schema('logistica')
        .from('route_guide_items')
        .select('invoice_number, amount, customer_address, created_at')
        .eq('company_id', input.company_id)
        .eq('route_guide_id', input.route_guide_id)
        .in('invoice_number', requestedNumbers)
      if (guideItemsError) throw guideItemsError
      for (const item of guideItems ?? []) {
        routeGuideContext.set(String(item.invoice_number).trim(), {
          amount: Number(item.amount),
          emissionDate: item.created_at ? String(item.created_at).slice(0, 10) : undefined,
          address: item.customer_address ?? undefined,
        })
      }
    }
    for (const invoiceNumber of requestedNumbers) {
      try {
        const local = locallyReady.get(invoiceNumber)
        if (local) {
          const identity = await convergeDirectedCustomerIdentity(input.company_id, invoiceNumber, local.customerId, { routeGuideId: input.route_guide_id, settlementId: input.settlement_id })
          documents.push({ invoice_number: invoiceNumber, status: identity.conflict ? 'ERROR' : 'READY', bsale_document_id: local.document.id, customer_bsale_id: local.customerId, details_count: local.detailsCount, customer_identity_updated: identity.guideUpdated, settlement_identity_updated: identity.settlementUpdated, ...(identity.conflict ? { error: 'Conflicto de customer_bsale_id; no se modificaron identidades' } : {}) })
          continue
        }
        const document = await fetchDirectedDocument(input.company_id, invoiceNumber, routeGuideContext.get(invoiceNumber))
        if (!document) {
          documents.push({ invoice_number: invoiceNumber, status: 'NOT_FOUND' })
          continue
        }
        const documentTypeId = directedDocumentTypeId(document)
        const customerId = toNumber(document.client?.id ?? document.clientId)
        const contextualTypeAllowed = input.route_guide_id && documentTypeId === 7
        if ((documentTypeId !== 5 && !contextualTypeAllowed) || toNumber(document.state) !== 0 || customerId === null) {
          documents.push({ invoice_number: invoiceNumber, status: 'INVALID_DOCUMENT', bsale_document_id: document.id, customer_bsale_id: customerId })
          continue
        }
        if (!(await syncDirectedClient(input.company_id, customerId, run.id))) {
          documents.push({ invoice_number: invoiceNumber, status: 'CUSTOMER_UNAVAILABLE', bsale_document_id: document.id, customer_bsale_id: customerId })
          continue
        }
        await upsertDirectedDocument(input.company_id, run.id, document)
        const identity = await convergeDirectedCustomerIdentity(input.company_id, invoiceNumber, customerId, { routeGuideId: input.route_guide_id, settlementId: input.settlement_id })
        const detailsCount = await fetchAndUpsertDirectedDetails(input.company_id, run.id, document)
        if (detailsCount === 0) {
          documents.push({ invoice_number: invoiceNumber, status: 'DETAILS_UNAVAILABLE', bsale_document_id: document.id, customer_bsale_id: customerId, details_count: 0, customer_identity_updated: identity.guideUpdated, settlement_identity_updated: identity.settlementUpdated })
          continue
        }
        documents.push({ invoice_number: invoiceNumber, status: identity.conflict ? 'ERROR' : 'READY', bsale_document_id: document.id, customer_bsale_id: customerId, details_count: detailsCount, customer_identity_updated: identity.guideUpdated, settlement_identity_updated: identity.settlementUpdated, ...(identity.conflict ? { error: 'Conflicto de customer_bsale_id; no se modificaron identidades' } : {}) })
      } catch (error: unknown) {
        if (error instanceof DirectedDocumentSelectionError) {
          documents.push({ invoice_number: invoiceNumber, status: error.status, error: error.message })
        } else {
          documents.push({ invoice_number: invoiceNumber, status: 'ERROR', error: error instanceof Error ? error.message : String(error) })
        }
      }
    }
    const ready = documents.filter(document => document.status === 'READY').length
    const missing = documents.filter(document => document.status !== 'READY').length
    await finishSyncRun(run.id, documents.some(document => document.status !== 'READY') ? 'PARTIAL' : 'COMPLETED', { documents: ready, document_details_count: documents.reduce((sum, document) => sum + (document.details_count || 0), 0) })
    return { success: true, requested: requestedNumbers.length, ready, missing, documents }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    if (run?.id) await finishSyncRun(run.id, 'FAILED', {}, message).catch(() => undefined)
    return { success: false, requested: requestedNumbers.length, ready: 0, missing: requestedNumbers.length, documents, error: message }
  }
}

export async function syncBsalePaymentTypes(companyId: string): Promise<{ count: number; errors: number }> {
  const db = integrDb()
  const now = new Date().toISOString()
  let count = 0
  let errors = 0

  const paymentTypes = await bsaleFetchAll<BsalePaymentType>('/payment_types.json')

  for (let i = 0; i < paymentTypes.length; i += 100) {
    const batch = paymentTypes.slice(i, i + 100)
    const records: BsalePaymentTypeRecord[] = batch
      .map(paymentType => {
        const bsaleId = toNumber(paymentType.id)
        if (bsaleId === null) return null
        return {
          company_id: companyId,
          bsale_id: bsaleId,
          bsale_payment_type_id: bsaleId,
          name: paymentType.name || null,
          is_active: paymentType.state !== 1,
          raw_json: paymentType,
          synced_at: now,
          updated_at: now,
        }
      })
      .filter((record): record is BsalePaymentTypeRecord => record !== null)

    if (records.length === 0) continue

    const { error } = await db.from('bsale_payment_types').upsert(records, {
      onConflict: 'company_id, bsale_payment_type_id',
      ignoreDuplicates: false,
    })

    if (error) {
      errors += records.length
      console.error('[syncBsalePaymentTypes] upsert error:', error.message)
    } else {
      count += records.length
    }
  }

  return { count, errors }
}

async function getPaymentTypeNames(companyId: string) {
  const db = integrDb()
  const { data, error } = await db
    .from('bsale_payment_types')
    .select('bsale_payment_type_id, name')
    .eq('company_id', companyId)

  if (error) throw new Error(`Error leyendo payment types: ${error.message}`)
  return new Map((data || []).map(row => [Number(row.bsale_payment_type_id), row.name as string | null]))
}

async function getDocumentMetadata(companyId: string, documentIds: number[]) {
  const db = integrDb()
  const byId = new Map<number, { document_type_id: number | null; number: number | null; client_id: number | null }>()
  const uniqueIds = Array.from(new Set(documentIds)).filter(Number.isFinite)

  for (let i = 0; i < uniqueIds.length; i += 200) {
    const ids = uniqueIds.slice(i, i + 200)
    const { data, error } = await db
      .from('bsale_documents')
      .select('bsale_id, document_type_id, number, client_id')
      .eq('company_id', companyId)
      .in('bsale_id', ids)

    if (error) throw new Error(`Error leyendo documentos para pagos: ${error.message}`)
    for (const row of data || []) {
      byId.set(Number(row.bsale_id), {
        document_type_id: row.document_type_id ?? null,
        number: row.number ?? null,
        client_id: row.client_id ?? null,
      })
    }
  }

  return byId
}

export async function syncBsalePayments(
  companyId: string,
  options: BsalePaymentsSyncOptions = { mode: 'incremental', days: 14 }
): Promise<{ payments: number; documentPayments: number; days: number; errors: number }> {
  const db = integrDb()
  const now = new Date().toISOString()
  const dateTo = options.recordDateTo ? dateInputToDate(options.recordDateTo) : new Date()
  const dateFrom = options.recordDateFrom
    ? dateInputToDate(options.recordDateFrom)
    : new Date(dateTo.getTime() - (options.days || 14) * 86400000)
  const recordDates = eachUtcDay(dateFrom, dateTo)
  const paymentTypeNames = await getPaymentTypeNames(companyId)
  const seen = new Map<number, BsalePayment>()
  let errors = 0

  for (const recorddate of recordDates) {
    try {
      const payments = await bsaleFetchAll<BsalePayment>('/payments.json', { recorddate })
      for (const payment of payments) {
        const paymentId = toNumber(payment.id)
        if (paymentId !== null) seen.set(paymentId, payment)
      }
    } catch (err: unknown) {
      errors++
      console.error(`[syncBsalePayments] Error fetching recorddate=${recorddate}:`, err instanceof Error ? err.message : err)
    }
  }

  const payments = Array.from(seen.values())
  let paymentsCount = 0
  let documentPaymentsCount = 0

  for (let i = 0; i < payments.length; i += 100) {
    const batch = payments.slice(i, i + 100)
    const records: BsalePaymentRecord[] = batch
      .map(payment => {
        const paymentId = toNumber(payment.id)
        if (paymentId === null) return null
        const paymentTypeId = toNumber(payment.payment_type?.id)
        return {
          company_id: companyId,
          bsale_id: paymentId,
          bsale_payment_id: paymentId,
          bsale_document_id: toNumber(payment.document?.id),
          amount: toNumber(payment.amount),
          payment_date: epochToIso(payment.recordDate),
          record_date: epochToDate(payment.recordDate),
          payment_type_id: paymentTypeId,
          payment_type_bsale_id: paymentTypeId,
          payment_type_name: paymentTypeId !== null ? paymentTypeNames.get(paymentTypeId) || null : null,
          is_credit_payment: asBoolean(payment.isCreditPayment),
          state: toNumber(payment.state),
          created_at_bsale: epochToIso(payment.createdAt),
          operation_number: payment.operationNumber || null,
          check_date: payment.checkDate || null,
          check_number: toNumber(payment.checkNumber),
          raw_json: payment,
          synced_at: now,
          updated_at: now,
        }
      })
      .filter((record): record is BsalePaymentRecord => record !== null)

    if (records.length === 0) continue

    const { error } = await db.from('bsale_payments').upsert(records, {
      onConflict: 'company_id, bsale_payment_id',
      ignoreDuplicates: false,
    })

    if (error) {
      errors += records.length
      console.error('[syncBsalePayments] payment upsert error:', error.message)
    } else {
      paymentsCount += records.length
    }
  }

  const documentIds: number[] = []
  for (const payment of payments) {
    if (Array.isArray(payment.documents) && payment.documents.length > 0) {
      for (const document of payment.documents) {
        const documentId = toNumber(document.id)
        if (documentId !== null) documentIds.push(documentId)
      }
    } else {
      const documentId = toNumber(payment.document?.id)
      if (documentId !== null) documentIds.push(documentId)
    }
  }

  const documentMetadata = await getDocumentMetadata(companyId, documentIds)
  const allocationRecords: BsaleDocumentPaymentRecord[] = []
  const realPaymentDocumentIds = new Set<number>()

  for (const payment of payments) {
    if (!asBoolean(payment.isCreditPayment) || !Array.isArray(payment.documents)) continue
    for (const document of payment.documents) {
      const documentId = toNumber(document.id)
      if (documentId !== null) realPaymentDocumentIds.add(documentId)
    }
  }

  if (realPaymentDocumentIds.size > 0) {
    const realDocumentIds = Array.from(realPaymentDocumentIds)
    for (let i = 0; i < realDocumentIds.length; i += 200) {
      const ids = realDocumentIds.slice(i, i + 200)
      const { data, error } = await db
        .from('bsale_payments')
        .select('bsale_payment_id')
        .eq('company_id', companyId)
        .eq('is_credit_payment', false)
        .in('bsale_document_id', ids)

      if (error) {
        errors++
        console.error('[syncBsalePayments] Error reading initial payment allocations:', error.message)
        continue
      }

      const initialPaymentIds = (data || []).map(row => Number(row.bsale_payment_id)).filter(Number.isFinite)
      if (initialPaymentIds.length === 0) continue

      const { error: deleteError } = await db
        .from('bsale_document_payments')
        .delete()
        .eq('company_id', companyId)
        .in('bsale_document_id', ids)
        .in('bsale_payment_id', initialPaymentIds)

      if (deleteError) {
        errors++
        console.error('[syncBsalePayments] Error deleting initial payment allocations:', deleteError.message)
      }
    }
  }

  for (const payment of payments) {
    const paymentId = toNumber(payment.id)
    if (paymentId === null) continue


    const paymentTypeId = toNumber(payment.payment_type?.id)
    const paymentTypeName = paymentTypeId !== null ? paymentTypeNames.get(paymentTypeId) || null : null
    if (isInitialCreditPayment(payment, paymentTypeName)) continue

    const paymentRecordDate = epochToIso(payment.recordDate)

    if (Array.isArray(payment.documents) && payment.documents.length > 0) {
      const paymentAmount = toNumber(payment.amount) || 0
      const documentsTotal = payment.documents.reduce((sum, document) => sum + (toNumber(document.amount) || 0), 0)
      const allocationRatio = documentsTotal > 0 && paymentAmount > 0 ? paymentAmount / documentsTotal : 1

      for (const document of payment.documents) {
        const documentId = toNumber(document.id)
        if (documentId === null) continue
        const meta = documentMetadata.get(documentId)
        const documentAmount = toNumber(document.amount) || 0
        allocationRecords.push({
          company_id: companyId,
          bsale_payment_id: paymentId,
          bsale_document_id: documentId,
          document_type_id: meta?.document_type_id ?? null,
          document_number: meta?.number ?? null,
          client_id: meta?.client_id ?? null,
          payment_record_date: paymentRecordDate,
          amount_applied: documentAmount * allocationRatio,
          raw_json: { payment, document },
          synced_at: now,
          updated_at: now,
        })
      }
    } else {
      const documentId = toNumber(payment.document?.id)
      if (documentId === null) continue
      if (!asBoolean(payment.isCreditPayment) && realPaymentDocumentIds.has(documentId)) continue
      const meta = documentMetadata.get(documentId)
      allocationRecords.push({
        company_id: companyId,
        bsale_payment_id: paymentId,
        bsale_document_id: documentId,
        document_type_id: meta?.document_type_id ?? null,
        document_number: meta?.number ?? null,
        client_id: meta?.client_id ?? null,
        payment_record_date: paymentRecordDate,
        amount_applied: toNumber(payment.amount) || 0,
        raw_json: { payment, document: payment.document || null },
        synced_at: now,
        updated_at: now,
      })
    }
  }

  for (let i = 0; i < allocationRecords.length; i += 100) {
    const batch = allocationRecords.slice(i, i + 100)
    const { error } = await db.from('bsale_document_payments').upsert(batch, {
      onConflict: 'company_id, bsale_payment_id, bsale_document_id',
      ignoreDuplicates: false,
    })

    if (error) {
      errors += batch.length
      console.error('[syncBsalePayments] document payment upsert error:', error.message)
    } else {
      documentPaymentsCount += batch.length
    }
  }

  return { payments: paymentsCount, documentPayments: documentPaymentsCount, days: recordDates.length, errors }
}

export async function syncBsaleSales(
  companyId: string,
  options?: { days?: number, dateFrom?: string, dateTo?: string }
): Promise<{
  success: boolean
  runId?: string
  counts?: Record<string, number>
  error?: string
}> {
  if (!companyId) {
    return { success: false, error: 'companyId es requerido' }
  }

  const days = options?.days || 180
  let run: SyncRun | null = null

  try {
    run = await createSyncRun(companyId)
    const runId = run.id

    console.log(`[bsale-sync] Iniciando sync de ventas...`)
    const result = await syncDocuments(companyId, runId, options || { days })

    const counts: Record<string, number> = {
      documents: result.docsCount,
      document_errors: result.documentErrors,
      details: result.detailsCount,
      detail_errors: result.detailErrors,
      document_sellers: result.sellerSync.upserted,
      document_seller_errors: result.sellerSync.errors,
      pages: result.pages,
      document_payment_errors: result.documentPaymentErrors,
    }

    const syncStatus = result.documentErrors > 0 || result.detailErrors > 0 || result.documentPaymentErrors > 0 ? 'PARTIAL' : 'COMPLETED'
    await finishSyncRun(runId, syncStatus, {
      documents: result.docsCount,
      document_errors: result.documentErrors,
      document_details_count: result.detailsCount,
      detail_errors: result.detailErrors,
      document_payment_errors: result.documentPaymentErrors,
    })

    return { success: true, runId, counts }
  } catch (err: any) {
    const errMsg = err.message || 'Error desconocido'
    console.error('[bsale-sync] Error en syncSales:', errMsg)

    if (run?.id) {
      await finishSyncRun(run.id, 'FAILED', {}, errMsg).catch(e =>
        console.error('[bsale-sync] Error al finalizar sync run:', e.message)
      )
    }

    return { success: false, error: errMsg }
  }
}

// ─── Main sync function ───────────────────────────────────────────

export async function syncBsaleCatalog(companyId: string): Promise<{
  success: boolean
  runId?: string
  counts?: Record<string, number>
  error?: string
}> {
  if (!companyId) {
    return { success: false, error: 'companyId es requerido' }
  }

  let run: SyncRun | null = null

  try {
    run = await createSyncRun(companyId)
    const runId = run.id
    const counts: Record<string, number> = {}

    // 1. Sincronizar product types
    console.log('[bsale-sync] Iniciando sync de product types...')
    counts.product_types = await syncProductTypes(companyId, runId)
    console.log(`[bsale-sync] Product types sincronizados: ${counts.product_types}`)

    // 2. Sincronizar productos del catálogo
    console.log('[bsale-sync] Iniciando sync de productos...')
    counts.products = await syncProducts(companyId, runId)
    console.log(`[bsale-sync] Productos sincronizados: ${counts.products}`)

    // 2. Sincronizar variantes (contienen SKU)
    console.log('[bsale-sync] Iniciando sync de variantes...')
    counts.variants = await syncVariants(companyId, runId)
    console.log(`[bsale-sync] Variantes sincronizadas: ${counts.variants}`)


    // 3. Sincronizar stock actual
    console.log('[bsale-sync] Iniciando sync de stock...')
    counts.stocks = await syncStock(companyId, runId)
    console.log(`[bsale-sync] Stock sincronizado: ${counts.stocks}`)

    // 4. Sincronizar vendedores
    console.log('[bsale-sync] Iniciando sync de vendedores...')
    counts.sellers = await syncSellers(companyId, runId)
    console.log(`[bsale-sync] Vendedores sincronizados: ${counts.sellers}`)

    // 5. Auto-mapping producto → pseudoproveedor
    console.log('[bsale-sync] Iniciando auto-mapping...')
    const catalogResult = await runCatalogAutoSyncStep(companyId, 'MANUAL', 'CATALOG')
    counts.mappings_created = catalogResult.mappingResult.mappingsCreated
    counts.mappings_updated = catalogResult.mappingResult.mappingsUpdated
    counts.mappings_skipped = catalogResult.mappingResult.mappingsSkippedExisting + catalogResult.mappingResult.mappingsSkippedManualConflict
    counts.operative_suppliers_created = catalogResult.mappingResult.operativeSuppliersCreated
    console.log(`[bsale-sync] Mappings: created=${catalogResult.mappingResult.mappingsCreated} errors=${catalogResult.mappingResult.errors.length}`)

    await finishSyncRun(runId, 'COMPLETED', counts)

    return { success: true, runId, counts }
  } catch (err: any) {
    const errMsg = err.message || 'Error desconocido'
    console.error('[bsale-sync] Error:', errMsg)

    if (run?.id) {
      await finishSyncRun(run.id, 'FAILED', {}, errMsg).catch(e =>
        console.error('[bsale-sync] Error al finalizar sync run:', e.message)
      )
    }

    return { success: false, error: errMsg }
  }
}


// ─── Locking & Auto-Sync Orchestration (Fase 4B + SYNC-01) ──────

function inferOperationKindFromLockName(lockName: string): BsaleSyncOperationKind {
  if (lockName === 'bsale_replenishment_sync') return 'REPLENISHMENT_SYNC'
  if (lockName === 'bsale_warehouse_full_refresh') return 'WAREHOUSE_FULL_REFRESH'
  if (lockName === 'bsale_cobranza_manual_dispatch') return 'COBRANZA_SNAPSHOT'
  return 'OPERATIONAL_PREP_SYNC'
}

export async function acquireSyncLock(
  companyId: string,
  lockName: string,
  runId: string,
  ttlMinutes: number = 60,
  options?: {
    operationKind?: BsaleSyncOperationKind
    resourceKey?: string | null
    metadata?: Record<string, unknown>
  },
): Promise<boolean> {
  const rollout = getBsaleSyncRolloutConfig()
  if (!rollout.coordinatorEnabled) {
    const db = integrDb()
    await db.from('bsale_sync_locks')
      .delete()
      .eq('company_id', companyId)
      .eq('lock_name', lockName)
      .lt('expires_at', new Date().toISOString())
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString()
    const { error } = await db.from('bsale_sync_locks')
      .insert({
        company_id: companyId,
        lock_name: lockName,
        run_id: runId,
        acquired_at: new Date().toISOString(),
        expires_at: expiresAt,
      })
      .select('run_id')
      .single()
    return !error
  }

  const credentialScope = resolveBsaleCredentialScope(companyId)
  const resourceKey = options?.resourceKey ?? null
  const activeContexts = getActiveBsaleCoordinatorContexts()
  if (activeContexts.some(entry => entry.credentialScope === credentialScope && (entry.resourceKey === null || entry.resourceKey === resourceKey))) {
    return true
  }

  const operationKind = options?.operationKind ?? inferOperationKindFromLockName(lockName)
  const store = createSupabaseBsaleSyncCoordinatorStore()
  const result = await store.acquire({
    companyId,
    lockName,
    ownerToken: runId,
    operationKind,
    credentialScope,
    resourceKey,
    runId,
    ttlSeconds: Math.max(60, Math.round(ttlMinutes * 60)),
    incompatibleLockNames: getIncompatibleLockNames(operationKind),
    metadata: options?.metadata ?? {},
  })
  return result.acquired
}

export async function releaseSyncLock(companyId: string, lockName: string, runId: string): Promise<void> {
  const rollout = getBsaleSyncRolloutConfig()
  if (!rollout.coordinatorEnabled) {
    await integrDb().from('bsale_sync_locks')
      .delete()
      .eq('company_id', companyId)
      .eq('lock_name', lockName)
      .eq('run_id', runId)
    return
  }

  const credentialScope = resolveBsaleCredentialScope(companyId)
  const activeContexts = getActiveBsaleCoordinatorContexts()
  if (activeContexts.some(entry => entry.credentialScope === credentialScope && entry.ownerToken !== runId)) {
    return
  }

  const store = createSupabaseBsaleSyncCoordinatorStore()
  const res = await store.release({
    companyId,
    lockName,
    credentialScope,
    ownerToken: runId,
  })
  if (res.released && rollout.queueEnabled && rollout.supervisorEnabled) {
    ensureBsaleSyncQueueRuntimeRegistered().triggerBackgroundDrain()
  }
}

async function enqueueSyncWhenLockBusy(params: {
  companyId: string
  operationKind: BsaleSyncOperationKind
  lockName: string
  triggerType: string
  ttlSeconds: number
  resourceKey?: string | null
  requestedBy?: string | null
  payload?: Record<string, unknown>
}) {
  const rollout = getBsaleSyncRolloutConfig()
  if (!rollout.queueEnabled) return null
  try {
    const queueManager = ensureBsaleSyncQueueRuntimeRegistered()
    return await queueManager.enqueue({
      companyId: params.companyId,
      operationKind: params.operationKind,
      lockName: params.lockName,
      triggerType: params.triggerType,
      ttlSeconds: params.ttlSeconds,
      resourceKey: params.resourceKey ?? null,
      requestedBy: params.requestedBy ?? null,
      payload: params.payload ?? {},
    })
  } catch (queueErr) {
    console.error(`[bsale-sync] Error al registrar solicitud en espera (${params.operationKind}):`, queueErr)
    return null
  }
}

async function fetchBsaleSyncResponseWithSignal(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  contextLabel: string,
): Promise<Response> {
  const response = await bsaleProtectedFetch(url, {
    method: 'GET',
    headers,
    timeoutMs,
  })
  if (response.status === 429) {
    const body = await response.text().catch(() => '')
    const retryAfter = parseBsaleRetryAfterSeconds(response.headers.get('retry-after'), body)
    throw new BsaleRateLimitError(`${contextLabel} HTTP 429`, retryAfter, body)
  }
  return response
}

async function materializePreparationAfterSalesSync(companyId: string, runId?: string) {
  assertActiveBsaleCoordinatorLease()
  const { data, error } = await integrDb()
    .schema('logistica')
    .rpc('reconcile_bodega_preparation_cards', { p_company_id: companyId })

  if (error) throw new Error(`Error reconciliando preparación: ${error.message}`)

  // La verificación comercial ocurre después de actualizar el espejo y
  // reconciliar tarjetas. Un fallo aquí no debe romper la sincronización Bsale.
  let verificationError: string | null = null
  try {
    const verification = await integrDb()
      .schema('logistica')
      .rpc('verify_open_preparation_incidents_v1', {
        p_company_id: companyId,
        p_bsale_nv_ids: null,
      })
    verificationError = verification.error?.message ?? null
  } catch (error) {
    verificationError = error instanceof Error ? error.message : String(error)
  }

  if (verificationError) {
    const message = `Error verificando incidencias comerciales: ${verificationError}`
    console.error('[materializePreparationAfterSalesSync]', message)
    if (runId) {
      try {
        const { error: logError } = await integrDb()
          .schema('integraciones')
          .from('sync_errors')
          .insert({
            sync_run_id: runId,
            company_id: companyId,
            provider: 'BSALE',
            entity: 'PREPARATION_INCIDENTS',
            error_code: 'VERIFICATION_FAILED',
            error_message: message,
          })
        if (logError) console.error('[materializePreparationAfterSalesSync] sync_errors insert failed:', logError.message)
      } catch (logError) {
        console.error('[materializePreparationAfterSalesSync] sync_errors insert failed:', logError)
      }
    }
  }

  return data as {
    discovered?: number
    skipped_invoiced?: number
    created?: number
    relations_created?: number
    closed_invoiced?: number
    closed_cancelled?: number
    closed_non_operational?: number
    movements_created?: number
  }
}

async function fetchPreparationDocumentDetails(
  baseUrl: string,
  headers: Record<string, string>,
  documentId: number,
  onRequest?: () => void
): Promise<BsalePreparationDetail[]> {
  const details: BsalePreparationDetail[] = []
  let offset = 0
  const limit = 50

  while (true) {
    const url = `${baseUrl}/documents/${documentId}/details.json?limit=${limit}&offset=${offset}`
    onRequest?.()
    const response = await fetchBsaleSyncResponseWithSignal(url, headers, 20000, `Detalles Bsale (${documentId})`)
    if (!response.ok) throw new Error(`Detalles Bsale HTTP ${response.status}`)
    const data = await response.json() as { items?: unknown[] }
    if (!Array.isArray(data.items)) throw new Error('Respuesta de detalles Bsale sin items')
    details.push(...data.items.filter(isBsalePreparationDetail))
    if (data.items.length < limit) break
    offset += limit
  }

  return details
}

function completeExpandedPreparationDetails(document: BsalePreparationDocument): BsalePreparationDetail[] | null {
  if (Array.isArray(document.details)) {
    return document.details.filter(isBsalePreparationDetail)
  }
  const envelope = document.details
  if (!envelope || !Array.isArray(envelope.items)) return null
  const items = envelope.items.filter(isBsalePreparationDetail)
  const reportedCount = Number(envelope.count)
  // Bsale's expand envelope is limited (observed limit: 25). Never accept a
  // truncated expansion; fall back to the paginated details endpoint.
  if (!Number.isFinite(reportedCount) || reportedCount !== items.length) return null
  return items
}

type WorkerBsaleBoletaReconciliation = {
  scanned: number
  created: number
  already_exists: number
  unmatched: number
  ambiguous: number
  invalid: number
}

async function reconcileWorkerBsaleBoletas(companyId: string): Promise<WorkerBsaleBoletaReconciliation> {
  const { data, error } = await integrDb()
    .schema('mermas')
    .rpc('reconcile_worker_bsale_boletas', { p_company_id: companyId })

  if (error) throw new Error(`Error reconciliando Boletas Bsale de trabajadores: ${error.message}`)
  return data as WorkerBsaleBoletaReconciliation
}

async function refreshClientMetricsSnapshot(companyId: string) {
  const startedAt = Date.now()
  console.log(`[runReplenishmentBsaleSync] Iniciando refresh client_metrics_snapshot para ${companyId}`)

  const { data, error } = await comercialDb().rpc('refresh_client_metrics_snapshot', {
    p_company_id: companyId,
  })

  if (error) {
    console.error(`[runReplenishmentBsaleSync] Error en refresh client_metrics_snapshot para ${companyId}:`, error.message)
    throw new Error(`Error refrescando métricas de clientes: ${error.message}`)
  }

  console.log(`[runReplenishmentBsaleSync] Refresh client_metrics_snapshot completado para ${companyId} en ${Date.now() - startedAt}ms`)
  return data
}

export async function runReplenishmentBsaleSync(
  companyId: string,
  trigger: string = 'SCHEDULED',
  options?: { fromQueueWorker?: boolean },
): Promise<{
  success: boolean;
  status: string;
  runId?: string;
  counts?: any;
  error?: string;
  duration?: number;
  queued?: boolean;
  queueRequestId?: string;
  deduplicated?: boolean;
}> {
  ensureBsaleSyncQueueRuntimeRegistered();
  const startTime = Date.now();
  let run: { id: string } | null = null;
  const lockName = 'bsale_replenishment_sync';

  try {
    run = await createSyncRun(companyId, trigger);
    const runId = run.id;

    const coordResult = await runWithBsaleSyncCoordinator({
      companyId,
      operationKind: 'REPLENISHMENT_SYNC',
      lockName,
      runId,
      triggerType: trigger,
      ttlSeconds: 60 * 60,
      execute: async (lease) => {

    let finalStatus: 'COMPLETED' | 'PARTIAL' | 'FAILED' = 'COMPLETED';
    let errorMessage = '';
    let commercialSyncConsistent = true;

    lease.assertActive();
    // 0a-0c. Catalog auto-sync: product types → products → auto-mapping
    const catalogResult = await runCatalogAutoSyncStep(companyId, trigger, 'SCHEDULED');
    if (catalogResult.finalStatus === 'PARTIAL') {
      finalStatus = 'PARTIAL';
      errorMessage += (errorMessage ? ' | ' : '') + catalogResult.errorMessage;
    }

    lease.assertActive();
    // 1. Sync Clients (before documents to reduce orphans)
    console.log('[runReplenishmentBsaleSync] Iniciando syncBsaleClients...');
    let clientStats = { bsaleTotal: 0, bsaleFetched: 0, insertedCount: 0, updatedCount: 0, skippedCount: 0, errorCount: 0 };
    try {
      const mappedTrigger = trigger === 'SCHEDULED' ? 'SCHEDULED' : (trigger === 'MANUAL' ? 'MANUAL' : 'SCHEDULED')
      const clientsRes = await syncBsaleClients({
        companyId,
        triggerType: mappedTrigger,
        isDryRun: false,
        recordDryRun: true,
      });
      if (clientsRes.stats) {
        clientStats = clientsRes.stats;
      }
      if (clientsRes.status === 'FAILED') {
        console.error('[runReplenishmentBsaleSync] syncBsaleClients failed:', clientsRes.message);
        finalStatus = 'PARTIAL';
        commercialSyncConsistent = false;
        errorMessage += (errorMessage ? ' | ' : '') + 'Clients: ' + clientsRes.message;
      } else if (clientsRes.status === 'SKIPPED') {
        console.log('[runReplenishmentBsaleSync] syncBsaleClients skipped (lock):', clientsRes.message);
        finalStatus = 'PARTIAL';
        commercialSyncConsistent = false;
        errorMessage += (errorMessage ? ' | ' : '') + 'Clients: ' + clientsRes.message;
      }
      console.log(`[runReplenishmentBsaleSync] Clients: fetched=${clientStats.bsaleFetched} ins=${clientStats.insertedCount} upd=${clientStats.updatedCount}`);
    } catch (clientsErr: any) {
      console.error('[runReplenishmentBsaleSync] Error en clients:', clientsErr);
      finalStatus = 'PARTIAL';
      commercialSyncConsistent = false;
      errorMessage += (errorMessage ? ' | ' : '') + 'Error en clients: ' + clientsErr.message;
    }

    lease.assertActive();
    // 2. Sync Sales (14 days)
    console.log('[runReplenishmentBsaleSync] Iniciando syncBsaleSales (14 days)...');
    const salesRes = await syncBsaleSales(companyId, { days: 14 });

    if (!salesRes.success) {
      finalStatus = 'FAILED';
      commercialSyncConsistent = false;
      errorMessage = salesRes.error || 'Error en ventas';
    } else if ((salesRes.counts?.document_errors || 0) > 0 || (salesRes.counts?.detail_errors || 0) > 0) {
      finalStatus = 'PARTIAL';
      commercialSyncConsistent = false;
      errorMessage += (errorMessage ? ' | ' : '') + `Ventas: document_errors=${salesRes.counts?.document_errors || 0} detail_errors=${salesRes.counts?.detail_errors || 0}`;
    }

    // 2a. Document COGS runs only after the local document mirror is refreshed.
    let documentCogsResult: DocumentCogsSyncResult | null = null;
    let creditNoteCogsResult: CreditNoteCogsSyncResult | null = null;
    if (salesRes.success && finalStatus !== 'FAILED') {
      try {
        const cogsYear = new Date().getUTCFullYear();
        documentCogsResult = await syncRecentDocumentCogs({
          companyId,
          year: cogsYear,
          client: integrDb() as any,
          persistenceClient: integrDb() as any,
          recentDays: 30,
          catchUpLimit: 100,
        });
        if (documentCogsResult.errorsRecent > 0) {
          finalStatus = 'PARTIAL';
          errorMessage += (errorMessage ? ' | ' : '') + `Document COGS: recent_errors=${documentCogsResult.errorsRecent}`;
        }
      } catch (documentCogsError: unknown) {
        finalStatus = 'PARTIAL';
        errorMessage += (errorMessage ? ' | ' : '') + 'Document COGS: ' + (documentCogsError instanceof Error ? documentCogsError.message : String(documentCogsError));
        console.error('[runReplenishmentBsaleSync] Error en document COGS:', documentCogsError);
      }
      try {
        const cogsYear = new Date().getUTCFullYear();
        creditNoteCogsResult = await syncRecentCreditNoteCogs({
          companyId,
          year: cogsYear,
          client: integrDb() as any,
          persistenceClient: integrDb() as any,
          recentDays: 30,
          catchUpLimit: 100,
        });
        if (creditNoteCogsResult.errors > 0 || creditNoteCogsResult.pendingRecentCreditNotes > 0) {
          finalStatus = 'PARTIAL';
          errorMessage += (errorMessage ? ' | ' : '') + `Credit Note COGS: recent_pending=${creditNoteCogsResult.pendingRecentCreditNotes} errors=${creditNoteCogsResult.errors}`;
        }
      } catch (creditNoteCogsError: unknown) {
        finalStatus = 'PARTIAL';
        errorMessage += (errorMessage ? ' | ' : '') + 'Credit Note COGS: ' + (creditNoteCogsError instanceof Error ? creditNoteCogsError.message : String(creditNoteCogsError));
        console.error('[runReplenishmentBsaleSync] Error en Credit Note COGS:', creditNoteCogsError);
      }
    }

    // 3. Materialize eligible sales orders only after their documents are available locally.
    lease.assertActive();
    let preparationResult: Awaited<ReturnType<typeof materializePreparationAfterSalesSync>> | null = null;
    if (finalStatus !== 'FAILED') {
      try {
        preparationResult = await materializePreparationAfterSalesSync(companyId, runId);
        console.log(`[runReplenishmentBsaleSync] Preparation: created=${preparationResult.created || 0} discovered=${preparationResult.discovered || 0}`);
      } catch (preparationErr: unknown) {
        finalStatus = 'PARTIAL';
        errorMessage += (errorMessage ? ' | ' : '') + 'Preparation: ' + (preparationErr instanceof Error ? preparationErr.message : String(preparationErr));
      }
    }

    // 4. Sync payments after documents because payment allocations reference document IDs.
    let paymentTypesResult = { count: 0, errors: 0 };
    let paymentsResult = { payments: 0, documentPayments: 0, days: 0, errors: 0 };
    if (finalStatus !== 'FAILED') {
      console.log('[runReplenishmentBsaleSync] Iniciando sync de payment types y payments (14 days)...');
      try {
        paymentTypesResult = await syncBsalePaymentTypes(companyId);
        paymentsResult = await syncBsalePayments(companyId, { mode: 'incremental', days: 14 });
        if (paymentTypesResult.errors > 0 || paymentsResult.errors > 0) {
          finalStatus = 'PARTIAL';
          commercialSyncConsistent = false;
          errorMessage += (errorMessage ? ' | ' : '') + `Payments: type_errors=${paymentTypesResult.errors} payment_errors=${paymentsResult.errors}`;
        }
        console.log(`[runReplenishmentBsaleSync] Payments: types=${paymentTypesResult.count} payments=${paymentsResult.payments} allocations=${paymentsResult.documentPayments}`);
      } catch (paymentsErr: unknown) {
        console.error('[runReplenishmentBsaleSync] Error en payments:', paymentsErr);
        finalStatus = 'PARTIAL';
        commercialSyncConsistent = false;
        errorMessage += (errorMessage ? ' | ' : '') + 'Error en payments: ' + (paymentsErr instanceof Error ? paymentsErr.message : String(paymentsErr));
      }
    }

    // 5. Hydrate orphan clients detected after document sync
    let orphanResult = { hydrated: 0, errors: 0, orphanIds: [] as number[] };
    if (finalStatus !== 'FAILED') {
      console.log('[runReplenishmentBsaleSync] Hydrating orphan clients...');
      try {
        orphanResult = await hydrateOrphanClients(companyId, runId);
        if (orphanResult.hydrated > 0) {
          console.log(`[runReplenishmentBsaleSync] Hydrated ${orphanResult.hydrated} orphan clients`);
        }
      } catch (orphanErr: any) {
        console.error('[runReplenishmentBsaleSync] Error hydrating orphans:', orphanErr);
        finalStatus = 'PARTIAL';
        commercialSyncConsistent = false;
        errorMessage += (errorMessage ? ' | ' : '') + 'Error hydrating orphans: ' + orphanErr.message;
      }
    }

    // Client 360 reads only the commercial sources above. Keep the previous
    // snapshot when any of those sources completed only partially.
    if (orphanResult.errors > 0) {
      finalStatus = 'PARTIAL';
      commercialSyncConsistent = false;
      errorMessage += (errorMessage ? ' | ' : '') + `Orphans: errors=${orphanResult.errors}`;
    }

    let workerAccountReconciliation: WorkerBsaleBoletaReconciliation | null = null;
    const salesMirrorReady = salesRes.success
      && (salesRes.counts?.document_errors || 0) === 0
      && clientStats.errorCount === 0
      && orphanResult.errors === 0;
    if (salesMirrorReady && finalStatus !== 'FAILED') {
      try {
        workerAccountReconciliation = await reconcileWorkerBsaleBoletas(companyId);
        console.log('[runReplenishmentBsaleSync] Worker account Boleta reconciliation:', workerAccountReconciliation);
      } catch (reconciliationErr: unknown) {
        finalStatus = 'PARTIAL';
        errorMessage += (errorMessage ? ' | ' : '') + 'Worker account Boletas: ' + (reconciliationErr instanceof Error ? reconciliationErr.message : String(reconciliationErr));
        console.error('[runReplenishmentBsaleSync] Error reconciliando Boletas de trabajadores:', reconciliationErr);
      }
    }

    if (canRefreshClientMetricsSnapshot(commercialSyncConsistent) && finalStatus !== 'FAILED') {
      try {
        await refreshClientMetricsSnapshot(companyId);
      } catch (refreshErr: unknown) {
        finalStatus = 'FAILED';
        errorMessage += (errorMessage ? ' | ' : '') + (refreshErr instanceof Error ? refreshErr.message : String(refreshErr));
      }
    }

    // 6. Sync Stock
    let stockCount = 0;
    let kardexResult: Awaited<ReturnType<typeof syncBsaleStockKardex>> | null = null;
    let priceListsResult: Awaited<ReturnType<typeof syncBsalePriceLists>> | null = null;
    let variantCostsResult: Awaited<ReturnType<typeof syncBsaleCosts>> | null = null;
    if (finalStatus !== 'FAILED') {
      console.log('[runReplenishmentBsaleSync] Iniciando syncStock...');
      try {
         stockCount = await syncStock(companyId, runId);
         if (finalStatus === 'COMPLETED') {
           const snapshotCount = await captureDailyStockSnapshot(companyId, runId)
           console.log(`[runReplenishmentBsaleSync] Snapshot diario CASA MATRIZ: ${snapshotCount} SKUs`)
         }
      } catch (stockErr: any) {
         console.error('[runReplenishmentBsaleSync] Error en stock:', stockErr);
         finalStatus = 'PARTIAL';
         errorMessage += (errorMessage ? ' | ' : '') + 'Error en stock: ' + stockErr.message;
      }
    }

    if (finalStatus !== 'FAILED') {
      try {
        const kardexTo = new Date()
        const kardexFrom = new Date(kardexTo)
        kardexFrom.setUTCDate(kardexFrom.getUTCDate() - 1)
        kardexResult = await syncBsaleStockKardex({
          companyId,
          officeId: 1,
          dateFrom: kardexFrom.toISOString().slice(0, 10),
          dateTo: kardexTo.toISOString().slice(0, 10),
          bsaleSyncRunId: runId,
        })
        if (!kardexResult.success) {
          finalStatus = 'PARTIAL'
          errorMessage += (errorMessage ? ' | ' : '') + `Kardex: ${kardexResult.error || `${kardexResult.errors} errores`}`
        }
      } catch (kardexErr: unknown) {
        finalStatus = 'PARTIAL'
        errorMessage += (errorMessage ? ' | ' : '') + 'Error en Kardex: ' + (kardexErr instanceof Error ? kardexErr.message : String(kardexErr))
      }
    }

    // 6b. Listas de precios activas (state=0): cadencia horaria dentro del mismo lease.
    if (finalStatus !== 'FAILED') {
      try {
        console.log('[runReplenishmentBsaleSync] Iniciando syncBsalePriceLists...')
        priceListsResult = await syncBsalePriceLists({ companyId })
        if (!priceListsResult.success) {
          finalStatus = 'PARTIAL'
          errorMessage += (errorMessage ? ' | ' : '') + `Listas de precios: ${priceListsResult.errorMessages.slice(0, 2).join('; ')}`
        }
        console.log(`[runReplenishmentBsaleSync] Listas de precios: lists=${priceListsResult.listsUpserted} details=${priceListsResult.detailsUpserted} removed=${priceListsResult.staleDetailsDeleted} errors=${priceListsResult.errors}`)
      } catch (priceListsErr: unknown) {
        finalStatus = 'PARTIAL'
        errorMessage += (errorMessage ? ' | ' : '') + 'Listas de precios: ' + (priceListsErr instanceof Error ? priceListsErr.message : String(priceListsErr))
      }
    }

    // 6c. Costo promedio Bsale: cadencia diaria (>= 24h desde el último synced_at).
    if (finalStatus !== 'FAILED') {
      try {
        if (await shouldRunDailyVariantCostSync(companyId)) {
          console.log('[runReplenishmentBsaleSync] Iniciando syncBsaleCosts (throttle 24h)...')
          variantCostsResult = await syncBsaleCosts(companyId, { trigger: 'SCHEDULED' })
          if (!variantCostsResult.success) {
            finalStatus = 'PARTIAL'
            errorMessage += (errorMessage ? ' | ' : '') + `Costos promedio: ${variantCostsResult.error || 'error'}`
          }
        }
      } catch (variantCostsErr: unknown) {
        finalStatus = 'PARTIAL'
        errorMessage += (errorMessage ? ' | ' : '') + 'Costos promedio: ' + (variantCostsErr instanceof Error ? variantCostsErr.message : String(variantCostsErr))
      }
    }

    if (finalStatus === 'COMPLETED') {
      try {
        const refreshTo = new Date()
        const refreshFrom = new Date(refreshTo)
        refreshFrom.setUTCDate(refreshFrom.getUTCDate() - 7)
        const { error: refresh12mError } = await integrDb()
          .schema('public')
          .rpc('proveedores_refresh_stock_break_intervals_12m_v1', {
            p_company_id: companyId,
            p_from: refreshFrom.toISOString().slice(0, 10),
            p_to: refreshTo.toISOString().slice(0, 10),
            p_office_ids: [1],
            p_since_ingested_at: refreshFrom.toISOString(),
            p_enable_reconstruction: false,
          })
        if (refresh12mError) {
          console.warn('[runReplenishmentBsaleSync] Refresco incremental 12M:', refresh12mError.message)
        }
      } catch (refresh12mErr: unknown) {
        console.warn('[runReplenishmentBsaleSync] Error no bloqueante en refresco 12M:', refresh12mErr)
      }
    }

    const counts = {
      productTypes: catalogResult.productTypesResult,
      products: catalogResult.productsResult,
      mappings: catalogResult.mappingResult,
      clients: clientStats,
      sales: salesRes.counts,
      payments: paymentsResult,
      payment_types: paymentTypesResult,
      preparation: preparationResult,
      orphans: orphanResult,
      worker_account_boletas: workerAccountReconciliation,
      stocks: stockCount,
      document_cogs: documentCogsResult,
      credit_note_cogs: creditNoteCogsResult,
      price_lists: priceListsResult,
      variant_costs: variantCostsResult,
    };

    await finishSyncRun(runId, finalStatus, {
       products: (catalogResult.productsResult.stats as any)?.newProducts || 0,
       variants: (catalogResult.productsResult.stats as any)?.bsaleFetched || 0,
       clients_fetched: clientStats.bsaleFetched,
       clients_inserted: clientStats.insertedCount,
       clients_updated: clientStats.updatedCount,
        documents: salesRes.counts?.documents || 0,
        document_errors: salesRes.counts?.document_errors || 0,
        document_details_count: salesRes.counts?.details || 0,
        costs: documentCogsResult ? documentCogsResult.observed + documentCogsResult.missing : 0,
       detail_errors: salesRes.counts?.detail_errors || 0,
       orphans_hydrated: orphanResult.hydrated,
       stocks: stockCount,
        kardex: kardexResult?.events || 0
     }, errorMessage || undefined, documentCogsResult || creditNoteCogsResult ? {
       cogs_eligible_recent: documentCogsResult?.eligibleRecent ?? 0,
       cogs_observed_recent: documentCogsResult?.observedRecent ?? 0,
       cogs_missing_recent: documentCogsResult?.missingRecent ?? 0,
       cogs_no_cost_row_recent: documentCogsResult?.noCostRowRecent ?? 0,
       cogs_errors_recent: documentCogsResult?.errorsRecent ?? 0,
       cogs_historical_catchup_selected: documentCogsResult?.historicalCatchUpSelected ?? 0,
       cogs_requests: documentCogsResult?.requests ?? 0,
       cogs_retries: documentCogsResult?.retries ?? 0,
       cogs_rate_limits: documentCogsResult?.rateLimits ?? 0,
       cogs_transient_errors: documentCogsResult?.transientErrors ?? 0,
       cogs_observed: documentCogsResult?.observed ?? 0,
       cogs_missing: documentCogsResult?.missing ?? 0,
       cogs_errors: documentCogsResult?.errors ?? 0,
       cogs_nc_eligible: creditNoteCogsResult?.eligibleCreditNotes ?? 0,
       cogs_nc_resolved: creditNoteCogsResult?.resolvedCreditNotes ?? 0,
       cogs_nc_pending: creditNoteCogsResult?.pendingCreditNotes ?? 0,
       cogs_nc_pending_recent: creditNoteCogsResult?.pendingRecentCreditNotes ?? 0,
       cogs_nc_ambiguous: creditNoteCogsResult?.ambiguousCreditNotes ?? 0,
       cogs_nc_requests: creditNoteCogsResult?.requests ?? 0,
       cogs_nc_retries: creditNoteCogsResult?.retries ?? 0,
       cogs_nc_errors: creditNoteCogsResult?.errors ?? 0,
     } : undefined);

    return {
      success: finalStatus !== 'FAILED',
      status: finalStatus,
      runId,
      counts,
      duration: Date.now() - startTime
    };
      },
    });

    if (coordResult.status === 'LOCK_BUSY') {
      console.log(`[runReplenishmentBsaleSync] Lock ocupado para ${companyId}: ${coordResult.error}`);
      const enqueued = options?.fromQueueWorker
        ? null
        : await enqueueSyncWhenLockBusy({
          companyId,
          operationKind: 'REPLENISHMENT_SYNC',
          lockName,
          triggerType: trigger,
          ttlSeconds: 60 * 60,
        });
      await finishSyncRun(runId, 'FAILED', {}, `SKIPPED_LOCKED: ${coordResult.error}`);
      return {
        success: false,
        status: 'SKIPPED_LOCKED',
        error: coordResult.error,
        duration: Date.now() - startTime,
        queued: Boolean(enqueued?.enqueued),
        queueRequestId: enqueued?.requestId ?? undefined,
        deduplicated: enqueued?.deduplicated,
      };
    }
    if (coordResult.status === 'TECHNICAL_ERROR') {
      throw coordResult.cause instanceof Error ? coordResult.cause : new Error(coordResult.error);
    }
    return coordResult.data;

  } catch (err: any) {
    if (run?.id) {
       await finishSyncRun(run.id, 'FAILED', {}, err.message || 'Error inesperado');
    }
    return { success: false, status: 'FAILED', error: err.message, duration: Date.now() - startTime };
  }
}

type WarehousePreparationSyncOptions = {
  trigger: 'WAREHOUSE_INCREMENTAL' | 'WAREHOUSE_OPERATIONAL'
  discoverRecent: boolean
  refreshActiveBoard: boolean
  // Reparación móvil de documentos de cierre (Boleta=1, Guía=7) por generation_date.
  // Sólo se usa cuando discoverRecent=false (flujo operacional). Con discoverRecent=true
  // (incremental) los tipos 1/7 usan la misma ventana incremental + solape existente.
  closureDocsRepairDays?: number
  fromQueueWorker?: boolean
}

const DEFAULT_WAREHOUSE_PREPARATION_SYNC_OPTIONS: WarehousePreparationSyncOptions = {
  trigger: 'WAREHOUSE_OPERATIONAL',
  discoverRecent: true,
  refreshActiveBoard: true,
  closureDocsRepairDays: 90,
}

// Tipos de documento que pueden CERRAR una NV (Boleta, Factura, Guía). Se sincronizan
// completos (sin filtrar state) para que la futura regla de cobertura decida con state=0.
const WAREHOUSE_CLOSURE_DOCUMENT_TYPE_IDS = [1, 7] as const

export async function syncBsaleSalesOrdersForPreparation(
  companyId: string,
  options: WarehousePreparationSyncOptions = DEFAULT_WAREHOUSE_PREPARATION_SYNC_OPTIONS,
): Promise<{
  success: boolean
  status?: string
  counts?: {
    discovery: number
    refresh: number
    get_requests: number
    documents: number
    details: number
    detail_errors: number
    reference_errors: number
    missing_details: number
    new_cards: number
    skipped_invoiced: number
    relations_created: number
    closed_invoiced: number
    closed_cancelled: number
    closed_non_operational: number
    duration_ms: number
    errors: number
  }
  error?: string
  queued?: boolean
  alreadyRunning?: boolean
  queueStatus?: string | null
  queueRequestId?: string
  deduplicated?: boolean
}> {
  ensureBsaleSyncQueueRuntimeRegistered()
  const startTime = Date.now()
  if (!companyId) return { success: false, error: 'company_id es requerido' }
  const runTrigger = options.trigger
  const lockName = 'bsale_operational_prep_sync'
  let run: SyncRun | null = null

  try {
    run = await createSyncRun(companyId, runTrigger)
    const runId = run.id

    const coordResult = await runWithBsaleSyncCoordinator({
      companyId,
      operationKind: 'OPERATIONAL_PREP_SYNC',
      lockName,
      runId,
      triggerType: runTrigger,
      ttlSeconds: 10 * 60,
      execute: async (lease) => {
    lease.assertActive()

    const db = integrDb()
    const admin = integrDb()

    const dateTo = new Date()
    const { data: checkpoint } = options.discoverRecent
      ? await db.from('bsale_sync_runs')
        .select('completed_at')
        .eq('company_id', companyId)
        .eq('trigger', 'WAREHOUSE_INCREMENTAL')
        .eq('status', 'COMPLETED')
        .not('completed_at', 'is', null)
        .order('completed_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      : { data: null }

    const { data: localLatest } = options.discoverRecent
      ? await db.from('bsale_documents')
        .select('generation_date')
        .eq('company_id', companyId)
        .eq('document_type_id', 23)
        .not('generation_date', 'is', null)
        .order('generation_date', { ascending: false })
        .limit(1)
        .maybeSingle()
      : { data: null }

    const checkpointDate = checkpoint?.completed_at
      ? new Date(checkpoint.completed_at)
      : localLatest?.generation_date
        ? new Date(localLatest.generation_date)
        : new Date(dateTo.getTime() - 2 * 86400000)
    const dateFrom = new Date(checkpointDate.getTime() - 10 * 60000)
    const rangeEncoded = encodeURIComponent(`[${Math.floor(dateFrom.getTime() / 1000)},${Math.floor(dateTo.getTime() / 1000)}]`)

    // Ventana para documentos de cierre (Boleta=1, Guía=7):
    // - incremental (discoverRecent=true): misma ventana incremental + solape de 10 min.
    // - operacional (discoverRecent=false): reparación móvil de los últimos N días de generation_date.
    const closureRepairDays = options.closureDocsRepairDays ?? 0
    const closureRangeFrom = options.discoverRecent
      ? dateFrom
      : closureRepairDays > 0
        ? new Date(dateTo.getTime() - closureRepairDays * 86400000)
        : null
    const closureRangeEncoded = closureRangeFrom
      ? encodeURIComponent(`[${Math.floor(closureRangeFrom.getTime() / 1000)},${Math.floor(dateTo.getTime() / 1000)}]`)
      : null

    const { error: windowError } = await db.from('bsale_sync_runs').update({
      date_from: dateFrom.toISOString().slice(0, 10),
      date_to: dateTo.toISOString().slice(0, 10),
    }).eq('id', runId)
    if (windowError) throw new Error(`Error guardando ventana de sync: ${windowError.message}`)

    let offset = 0
    const bsaleDocsMap = new Map<number, BsalePreparationDocument>()
    const invoiceDocsMap = new Map<number, BsalePreparationDocument>()
    const closureDocsMap = new Map<number, BsalePreparationDocument>()

    const { baseUrl: prepBase, headers: prepHeaders } = bsaleConfig(companyId)
    let bsaleGetRequests = 0

    // Documentos de cierre (1/7): se persisten completos, SIN filtrar por state.
    // La regla de cobertura decidirá con state=0; el sync sólo refleja el estado real.
    async function discoverClosureDocuments(documentTypeId: number, range: string) {
      let closureOffset = 0
      while (true) {
        const url = `${prepBase}/documents.json?documenttypeid=${documentTypeId}&limit=50&offset=${closureOffset}&generationdaterange=${range}&expand=details`
        bsaleGetRequests++
        const response = await fetchBsaleSyncResponseWithSignal(url, prepHeaders, 30000, `Bsale closure discovery (documenttypeid=${documentTypeId})`)
        if (!response.ok) throw new Error(`Bsale closure discovery error ${response.status} (documenttypeid=${documentTypeId})`)
        const data = await response.json() as { items?: unknown[] }
        if (!Array.isArray(data.items)) throw new Error(`Bsale closure discovery response missing items (documenttypeid=${documentTypeId})`)
        const items = data.items.filter(isBsalePreparationDocument)
        for (const doc of items) {
          const documentTypeIdValue = Number(doc.documentTypeId ?? doc.document_type?.id)
          if (documentTypeIdValue === documentTypeId) closureDocsMap.set(doc.id, doc)
        }
        if (data.items.length < 50) break
        closureOffset += 50
      }
    }

    if (options.discoverRecent) {
      while (true) {
        const url = `${prepBase}/documents.json?documenttypeid=23&limit=50&offset=${offset}&generationdaterange=${rangeEncoded}&expand=details`
        bsaleGetRequests++
        const response = await fetchBsaleSyncResponseWithSignal(url, prepHeaders, 30000, 'Bsale discovery')
        if (!response.ok) throw new Error(`Bsale discovery error ${response.status}`)
        const data = await response.json() as { items?: unknown[] }
        if (!Array.isArray(data.items)) throw new Error('Bsale discovery response missing items')
        const items = data.items.filter(isBsalePreparationDocument)
        items.forEach((doc) => {
          const documentTypeId = Number(doc.documentTypeId ?? doc.document_type?.id)
          if (documentTypeId === 23 && Number(doc.state) === 0) bsaleDocsMap.set(doc.id, doc)
        })
        if (items.length < 50) break
        offset += 50
      }
    }
    const discoveryCount = bsaleDocsMap.size

    // 2. Refresco: NV activas en Preparación (no finalizadas)
    // The board view is the operational contract. The base table contains
    // legacy/invoiced rows that must never be refreshed every 30 minutes.
    const { data: activeCards } = options.refreshActiveBoard
      ? await admin.schema('logistica').from('vw_sales_order_preparation_board')
        .select('nv_bsale_id')
        .eq('company_id', companyId)
        .in('status', ['PENDING_ROUTE_PREP', 'IN_PREPARATION', 'IN_AUDIT'])
      : { data: [] }

    const activeNvIds = options.refreshActiveBoard
      ? [...new Set((activeCards || []).map((c: BsalePreparationBoardRow) => Number(c.nv_bsale_id)).filter(Number.isFinite))]
      : []
    let refreshErrors = 0
    const refreshedDocuments = await mapWithConcurrency(
      activeNvIds,
      PREPARATION_REFRESH_CONCURRENCY,
      async (bsaleId) => {
        const url = `${prepBase}/documents/${bsaleId}.json?expand=details`
        bsaleGetRequests++
        const response = await fetchBsaleSyncResponseWithSignal(url, prepHeaders, 15000, `Refresh NV ${bsaleId}`)
        if (!response.ok) {
          refreshErrors++
          console.error(`[syncBsaleSalesOrdersForPreparation] Refresh NV ${bsaleId} HTTP ${response.status}`)
          return null
        }
        const doc = await response.json() as unknown
        if (!isBsalePreparationDocument(doc)) {
          refreshErrors++
          console.error(`[syncBsaleSalesOrdersForPreparation] Refresh NV ${bsaleId} respuesta inválida`)
          return null
        }
        return doc
      }
    )
    for (const doc of refreshedDocuments) {
      if (doc) bsaleDocsMap.set(doc.id, doc)
    }
    const refreshCount = activeNvIds.length

    // Invoice details are sufficient for the canonical NV -> Factura resolver;
    // references are maintained by the generic commercial sync, not Bodega.
    const referenceErrors = 0
    if (options.discoverRecent) {
      let invoiceOffset = 0
      while (true) {
        const url = `${prepBase}/documents.json?documenttypeid=5&limit=50&offset=${invoiceOffset}&generationdaterange=${rangeEncoded}&expand=details`
        bsaleGetRequests++
        const response = await fetchBsaleSyncResponseWithSignal(url, prepHeaders, 30000, 'Bsale invoice discovery')
        if (!response.ok) throw new Error(`Bsale invoice discovery error ${response.status}`)
        const data = await response.json() as { items?: unknown[] }
        if (!Array.isArray(data.items)) throw new Error('Bsale invoice discovery response missing items')

        for (const invoice of data.items.filter(isBsalePreparationDocument)) {
          if (Number(invoice.documentTypeId ?? invoice.document_type?.id) === 5) {
            invoiceDocsMap.set(invoice.id, invoice)
          }
        }
        if (data.items.length < 50) break
        invoiceOffset += 50
      }
    }

    // Documentos de cierre Boleta(1)/Guía(7). Se solicitan SIEMPRE (incremental y operacional),
    // sin filtrar state, para que la cobertura NV pueda reevaluarse con el estado real.
    if (closureRangeEncoded) {
      for (const closureTypeId of WAREHOUSE_CLOSURE_DOCUMENT_TYPE_IDS) {
        await discoverClosureDocuments(closureTypeId, closureRangeEncoded)
      }
    }
    const closureDiscoveryCount = closureDocsMap.size

    // Invoice details are part of the canonical NV -> Factura resolver because
    // BSale exposes the source line through relatedDetailId.
    const allDocs = Array.from(new Map([
      ...Array.from(bsaleDocsMap.values()),
      ...Array.from(invoiceDocsMap.values()),
      ...Array.from(closureDocsMap.values()),
    ].map((doc) => [doc.id, doc] as const)).values())

    let detailErrors = 0
    let detailsCount = 0
    let documentErrors = 0
    // Errores específicos de documentos de cierre (1/7): si ocurren, NO se ejecuta reconcile
    // (no se decide cobertura sobre una fotografía de cierre conocida como incompleta).
    let closureDocumentErrors = 0
    let closureDetailErrors = 0
    const isClosureDocument = (doc: BsalePreparationDocument) =>
      (WAREHOUSE_CLOSURE_DOCUMENT_TYPE_IDS as readonly number[]).includes(
        Number(doc.documentTypeId ?? doc.document_type?.id)
      )

    if (allDocs.length > 0) {
      // Upsert documentos
      for (let i = 0; i < allDocs.length; i += 50) {
        lease.assertActive()
        const batch = allDocs.slice(i, i + 50)
        const records = batch.map((d) => ({
          company_id: companyId,
          bsale_id: d.id,
          number: d.number ?? null,
          emission_date: d.emissionDate ? new Date(d.emissionDate * 1000).toISOString().slice(0, 10) : null,
          generation_date: d.generationDate ? new Date(d.generationDate * 1000).toISOString() : null,
          total_amount: d.totalAmount ?? null,
          net_amount: d.netAmount ?? null,
          tax_amount: d.taxAmount ?? null,
          exempt_amount: d.exemptAmount ?? null,
          document_type_id: d.documentTypeId ?? d.document_type?.id ?? null,
          client_id: d.client?.id ?? d.clientId ?? null,
          office_id: d.office?.id ?? d.officeId ?? null,
          state: d.state ?? null,
          tracking_number: d.trackingNumber || null,
          url_pdf: d.urlPdf || null,
          raw_json: d,
          bsale_sync_run_id: runId,
          synced_at: new Date().toISOString(),
        }))
         const { error } = await db.from('bsale_documents').upsert(records, { onConflict: 'company_id, bsale_id', ignoreDuplicates: false })
         if (error) {
           documentErrors += records.length
           const closureInBatch = batch.filter(isClosureDocument).length
           console.error(`[syncBsaleSalesOrdersForPreparation] Document upsert error:`, error.message)
           if (closureInBatch > 0) {
             closureDocumentErrors += closureInBatch
             // Un documento de cierre (Boleta/Guía) no persistido deja la cobertura NV incompleta:
             // abortar para no ejecutar reconcile sobre una fotografía conocida como incompleta.
             throw new Error(`Closure document upsert error (${closureInBatch}): ${error.message}`)
           }
         }
      }

      // Detalles y reconciliación. Deletes are only allowed after every page
      // completed successfully and the complete Bsale set is available.
      const detailResults = await mapWithConcurrency(
        allDocs,
        PREPARATION_REFRESH_CONCURRENCY,
         async (doc) => {
           try {
             const expandedDetails = completeExpandedPreparationDetails(doc)
             if (expandedDetails) return { doc, details: expandedDetails, error: null }
             return { doc, details: await fetchPreparationDocumentDetails(prepBase, prepHeaders, doc.id, () => { bsaleGetRequests++ }), error: null }
          } catch (error) {
            return { doc, details: [], error: error instanceof Error ? error.message : String(error) }
          }
        }
      )

      for (const result of detailResults) {
         const { doc, details, error: detailError } = result
         try {
           lease.assertActive()
           if (detailError) throw new Error(detailError)

           const detailRecords = details.map((detail, idx) => ({
             company_id: companyId,
             bsale_id: detail.id,
             bsale_document_id: doc.id,
             related_detail_bsale_id: normalizeBsaleRelatedDetailId(detail.relatedDetailId),
             line_number: detail.lineNumber ?? idx,
            quantity: detail.quantity ?? 0,
            net_unit_value: detail.netUnitValue ?? detail.netUnitValueRaw ?? 0,
            total_unit_value: detail.totalUnitValue ?? 0,
            net_amount: detail.netAmount ?? 0,
            tax_amount: detail.taxAmount ?? 0,
            total_amount: detail.totalAmount ?? 0,
            net_discount: detail.netDiscount ?? 0,
            variant_id: toNumber(detail.variant?.id),
            variant_code: detail.variant?.code ? normalizeSku(detail.variant.code) : null,
            variant_description: detail.variant?.description || null,
            raw_json: detail,
            bsale_sync_run_id: runId,
            synced_at: new Date().toISOString(),
           }))
           if (detailRecords.length > 0) {
             const { error: upsertError } = await db.from('bsale_document_details').upsert(detailRecords, { onConflict: 'company_id,bsale_id', ignoreDuplicates: false })
             if (upsertError) throw new Error(`Detalle DB: ${upsertError.message}`)
           }

           // An empty, successfully paged response is a valid zero-line NV.
           const fetchedIds = detailRecords.map((r) => r.bsale_id)
           const deleteQuery = db.from('bsale_document_details').delete()
             .eq('company_id', companyId)
             .eq('bsale_document_id', doc.id)
           const { error: deleteError } = fetchedIds.length > 0
             ? await deleteQuery.not('bsale_id', 'in', `(${fetchedIds.join(',')})`)
             : await deleteQuery
           if (deleteError) throw new Error(`Detalle delete: ${deleteError.message}`)
           detailsCount += detailRecords.length
          } catch (error) {
            detailErrors++
            console.error(`[syncBsaleSalesOrdersForPreparation] Details error for ${doc.id}:`, error instanceof Error ? error.message : error)
            // No delete occurs on any fetch, parse, pagination, upsert, or delete failure.
            if (isClosureDocument(doc)) {
              closureDetailErrors++
              // Detalles de cierre (Boleta/Guía) incompletos: abortar para que no se ejecute
              // reconcile con cobertura parcial conocida.
              throw new Error(`Closure document details incomplete for ${doc.id}: ${error instanceof Error ? error.message : String(error)}`)
            }
         }
      }
    }

    // Materialization is the existing single preparation projection step.
    const preparationResult = await materializePreparationAfterSalesSync(companyId, runId)
    const totalErrors = documentErrors + detailErrors + referenceErrors + refreshErrors
    const finalStatus = totalErrors > 0 ? 'PARTIAL' : 'COMPLETED'
    const durationMs = Date.now() - startTime
    await finishSyncRun(runId, finalStatus, {
      documents: allDocs.length - documentErrors,
      document_errors: documentErrors,
      detail_errors: detailErrors,
      document_details_count: detailsCount,
    }, totalErrors > 0
      ? `Operational sync partial: document_errors=${documentErrors} detail_errors=${detailErrors} reference_errors=${referenceErrors} refresh_errors=${refreshErrors}`
      : undefined,
    {
      discovery: discoveryCount,
      closure_discovery: closureDiscoveryCount,
      closure_document_errors: closureDocumentErrors,
      closure_detail_errors: closureDetailErrors,
      cards_refreshed: refreshCount,
      get_requests: bsaleGetRequests,
      documents_updated: allDocs.length - documentErrors,
      details_updated: detailsCount,
      relations_created: preparationResult?.relations_created || 0,
      cards_created: preparationResult?.created || 0,
      cards_closed: (preparationResult?.closed_invoiced || 0) + (preparationResult?.closed_cancelled || 0) + (preparationResult?.closed_non_operational || 0),
      errors: totalErrors,
      duration_ms: durationMs,
    })
    console.log(`[syncBsaleSalesOrdersForPreparation] closure_docs discovered=${closureDiscoveryCount} doc_errors=${closureDocumentErrors} detail_errors=${closureDetailErrors} reconcile_ran=true`)

    return {
      success: true,
      counts: {
        discovery: discoveryCount,
        refresh: refreshCount,
        get_requests: bsaleGetRequests,
        documents: allDocs.length - documentErrors,
        details: detailsCount,
        detail_errors: detailErrors,
        reference_errors: referenceErrors,
        missing_details: detailErrors,
        new_cards: preparationResult?.created || 0,
        skipped_invoiced: preparationResult?.skipped_invoiced || 0,
        relations_created: preparationResult?.relations_created || 0,
        closed_invoiced: preparationResult?.closed_invoiced || 0,
        closed_cancelled: preparationResult?.closed_cancelled || 0,
        closed_non_operational: preparationResult?.closed_non_operational || 0,
        duration_ms: durationMs,
        errors: totalErrors,
      },
    }
      },
    })

    if (coordResult.status === 'LOCK_BUSY') {
      const queueOp: BsaleSyncOperationKind = options.trigger === 'WAREHOUSE_INCREMENTAL'
        ? 'WAREHOUSE_INCREMENTAL'
        : 'WAREHOUSE_OPERATIONAL'
      const enqueued = options.fromQueueWorker
        ? null
        : await enqueueSyncWhenLockBusy({
          companyId,
          operationKind: queueOp,
          lockName,
          triggerType: runTrigger,
          ttlSeconds: 10 * 60,
          payload: {
            discoverRecent: options.discoverRecent,
            refreshActiveBoard: options.refreshActiveBoard,
            closureDocsRepairDays: options.closureDocsRepairDays,
          },
        })
      await finishSyncRun(runId, 'FAILED', {}, `SKIPPED_LOCKED: ${coordResult.error}`)
      return {
        success: false,
        status: 'SKIPPED_LOCKED',
        error: coordResult.error,
        queued: Boolean(enqueued?.enqueued),
        alreadyRunning: Boolean(enqueued?.alreadyRunning),
        queueStatus: enqueued?.status ?? null,
        queueRequestId: enqueued?.requestId ?? undefined,
        deduplicated: Boolean(enqueued?.deduplicated),
      }
    }
    if (coordResult.status === 'TECHNICAL_ERROR') {
      throw coordResult.cause instanceof Error ? coordResult.cause : new Error(coordResult.error)
    }
    return coordResult.data
  } catch (err: unknown) {
    if (run?.id) {
      const message = err instanceof Error ? err.message : String(err)
      await finishSyncRun(run.id, 'FAILED', {}, message)
    }
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function runIncrementalWarehouseBsaleRefresh(
  companyId: string,
  options?: { fromQueueWorker?: boolean },
) {
  return syncBsaleSalesOrdersForPreparation(companyId, {
    trigger: 'WAREHOUSE_INCREMENTAL',
    discoverRecent: true,
    refreshActiveBoard: false,
    fromQueueWorker: options?.fromQueueWorker,
  })
}

export async function runOperationalWarehouseBsaleRefresh(
  companyId: string,
  options?: { closureDocsRepairDays?: number; fromQueueWorker?: boolean }
) {
  return syncBsaleSalesOrdersForPreparation(companyId, {
    trigger: 'WAREHOUSE_OPERATIONAL',
    discoverRecent: false,
    refreshActiveBoard: true,
    closureDocsRepairDays: options?.closureDocsRepairDays ?? 90,
    fromQueueWorker: options?.fromQueueWorker,
  })
}

export async function runManualWarehouseBsaleRefresh(
  companyId: string,
  options?: { fromQueueWorker?: boolean },
) {
  ensureBsaleSyncQueueRuntimeRegistered()
  const coordResult = await runWithBsaleSyncCoordinator({
    companyId,
    operationKind: 'WAREHOUSE_MANUAL',
    lockName: 'bsale_operational_prep_sync',
    triggerType: 'WAREHOUSE_MANUAL',
    ttlSeconds: 15 * 60,
    execute: async (lease) => {
      lease.assertActive()
      const incremental = await runIncrementalWarehouseBsaleRefresh(companyId)
      if (!incremental.success || !incremental.counts) return incremental

      lease.assertActive()
      const operational = await runOperationalWarehouseBsaleRefresh(companyId, {
        closureDocsRepairDays: 30,
      })

      const incrementalCounts = incremental.counts
      const operationalCounts = operational.counts
      const combinedCounts = operationalCounts ? {
        ...operationalCounts,
        discovery: incrementalCounts.discovery,
        refresh: operationalCounts.refresh,
        get_requests: incrementalCounts.get_requests + operationalCounts.get_requests,
        documents: incrementalCounts.documents + operationalCounts.documents,
        details: incrementalCounts.details + operationalCounts.details,
        detail_errors: incrementalCounts.detail_errors + operationalCounts.detail_errors,
        reference_errors: incrementalCounts.reference_errors + operationalCounts.reference_errors,
        missing_details: incrementalCounts.missing_details + operationalCounts.missing_details,
        new_cards: incrementalCounts.new_cards + operationalCounts.new_cards,
        skipped_invoiced: incrementalCounts.skipped_invoiced + operationalCounts.skipped_invoiced,
        relations_created: incrementalCounts.relations_created + operationalCounts.relations_created,
        closed_invoiced: incrementalCounts.closed_invoiced + operationalCounts.closed_invoiced,
        closed_cancelled: incrementalCounts.closed_cancelled + operationalCounts.closed_cancelled,
        closed_non_operational: incrementalCounts.closed_non_operational + operationalCounts.closed_non_operational,
        errors: incrementalCounts.errors + operationalCounts.errors,
        duration_ms: incrementalCounts.duration_ms + operationalCounts.duration_ms,
      } : incrementalCounts

      if (!operational.success) {
        return {
          success: false,
          status: operational.status,
          error: operational.error ?? 'Error en conciliación operacional',
          partial: true,
          counts: combinedCounts,
        }
      }

      return {
        ...operational,
        counts: combinedCounts,
      }
    },
  })

  if (coordResult.status === 'LOCK_BUSY') {
    const enqueued = options?.fromQueueWorker
      ? null
      : await enqueueSyncWhenLockBusy({
        companyId,
        operationKind: 'WAREHOUSE_MANUAL',
        lockName: 'bsale_operational_prep_sync',
        triggerType: 'WAREHOUSE_MANUAL',
        ttlSeconds: 15 * 60,
      })
    return {
      success: false,
      status: 'SKIPPED_LOCKED',
      error: coordResult.error,
      queued: Boolean(enqueued?.enqueued),
      alreadyRunning: Boolean(enqueued?.alreadyRunning),
      queueStatus: enqueued?.status ?? null,
      queueRequestId: enqueued?.requestId ?? null,
      deduplicated: Boolean(enqueued?.deduplicated),
      counts: undefined,
    }
  }
  if (coordResult.status === 'TECHNICAL_ERROR') {
    return {
      success: false,
      error: coordResult.error,
    }
  }
  return coordResult.data
}

/**
 * Authoritative, read-only-from-Bsale full mirror refresh for Bodega.
 *
 * It deliberately does not infer deletions from a missing list item. Every
 * successful page is upserted immediately, so a retry after a partial failure
 * is safe and converges without truncating the mirror or preparation history.
 */
export async function runFullWarehouseBsaleRefresh(
  companyId: string,
  options?: { fromQueueWorker?: boolean },
): Promise<WarehouseFullRefreshResult> {
  ensureBsaleSyncQueueRuntimeRegistered()
  const startedAt = Date.now()
  const lockName = 'bsale_warehouse_full_refresh'
  let run: SyncRun | null = null
  const metrics: Record<string, number> = {
    pages: 0,
    documents_seen: 0,
    sales_orders_seen: 0,
    invoices_seen: 0,
    details_seen: 0,
    details_from_expand: 0,
    invoice_reference_requests: 0,
    document_seller_requests: 0,
    client_get_requests: 0,
    documents_updated: 0,
    open_documents_refreshed: 0,
    known_documents_refreshed: 0,
    links_created: 0,
    cards_created: 0,
    cards_closed: 0,
    unresolved_related_details: 0,
    errors: 0,
    get_requests: 0,
    duration_ms: 0,
  }

  try {
    if (!companyId) throw new Error('company_id es requerido')
    run = await createSyncRun(companyId, 'WAREHOUSE_FULL')
    const runId = run.id
    const coordResult = await runWithBsaleSyncCoordinator<WarehouseFullRefreshResult>({
      companyId,
      operationKind: 'WAREHOUSE_FULL_REFRESH',
      lockName,
      runId,
      triggerType: 'WAREHOUSE_FULL',
      ttlSeconds: 60 * 60,
      execute: async (lease) => {
    lease.assertActive()

    const db = integrDb()
    const { baseUrl, headers } = bsaleConfig(companyId)
    const salesOrders: BsalePreparationDocument[] = []
    const invoices: BsalePreparationDocument[] = []

    const upsertPage = async (items: BsalePreparationDocument[]) => {
      if (!items.length) return
      lease.assertActive()
      const records = items.map((doc) => ({
        company_id: companyId,
        bsale_id: doc.id,
        number: doc.number ?? null,
        emission_date: epochToDate(doc.emissionDate),
        generation_date: epochToIso(doc.generationDate),
        total_amount: doc.totalAmount ?? null,
        net_amount: doc.netAmount ?? null,
        tax_amount: doc.taxAmount ?? null,
        exempt_amount: doc.exemptAmount ?? null,
        document_type_id: Number(doc.documentTypeId ?? doc.document_type?.id) || null,
        client_id: toNumber(doc.client?.id ?? doc.clientId),
        office_id: toNumber(doc.office?.id ?? doc.officeId),
        state: toNumber(doc.state),
        tracking_number: doc.trackingNumber || null,
        url_pdf: doc.urlPdf || null,
        raw_json: doc,
        bsale_sync_run_id: runId,
        synced_at: new Date().toISOString(),
      }))
      const { error } = await db.from('bsale_documents').upsert(records, {
        onConflict: 'company_id,bsale_id',
        ignoreDuplicates: false,
      })
      if (error) throw new Error(`Error upserting página FULL: ${error.message}`)
      metrics.documents_updated += records.length
    }

    await bsaleFetchAllForCompany<BsalePreparationDocument>(
      { companyId, path: '/documents.json', params: { documenttypeid: 23, expand: 'details' } },
      async (page, items) => {
        metrics.pages++
        metrics.get_requests++
        const valid = items.filter(isBsalePreparationDocument)
        salesOrders.push(...valid)
        metrics.sales_orders_seen += valid.length
        metrics.documents_seen += valid.length
        await upsertPage(valid)
        console.log(`[runFullWarehouseBsaleRefresh] NV page=${page} items=${valid.length}`)
      },
    )

    await bsaleFetchAllForCompany<BsalePreparationDocument>(
      { companyId, path: '/documents.json', params: { documenttypeid: 5, expand: 'details' } },
      async (page, items) => {
        metrics.pages++
        metrics.get_requests++
        const valid = items.filter(isBsalePreparationDocument)
        invoices.push(...valid)
        metrics.invoices_seen += valid.length
        metrics.documents_seen += valid.length
        await upsertPage(valid)
        console.log(`[runFullWarehouseBsaleRefresh] invoice page=${page} items=${valid.length}`)
      },
    )

    // A list is not treated as exhaustive for operational purposes: special
    // states may be omitted by Bsale. Refresh every open card by ID and merge
    // the authoritative response into the same upsert path.
    const listedSalesOrderIds = new Set(salesOrders.map((document) => document.id))
    const knownMirrorIds = new Set<number>()
    for (let mirrorOffset = 0; ; mirrorOffset += 1000) {
      const { data: mirrorPage, error: mirrorError } = await db.from('bsale_documents')
        .select('bsale_id')
        .eq('company_id', companyId)
        .eq('document_type_id', 23)
        .range(mirrorOffset, mirrorOffset + 999)
      if (mirrorError) throw new Error(`Error leyendo NV conocidas para FULL: ${mirrorError.message}`)
      for (const document of mirrorPage || []) knownMirrorIds.add(Number(document.bsale_id))
      if (!mirrorPage || mirrorPage.length < 1000) break
    }
    const knownMissingIds = [...knownMirrorIds].filter((id) => Number.isFinite(id) && !listedSalesOrderIds.has(id))

    const { data: activeCards, error: activeCardsError } = await db.schema('logistica')
      .from('vw_sales_order_preparation_board')
      .select('nv_bsale_id')
      .eq('company_id', companyId)
      .in('status', ['PENDING_ROUTE_PREP', 'IN_PREPARATION', 'IN_AUDIT'])
    if (activeCardsError) throw new Error(`Error leyendo cards abiertas para FULL: ${activeCardsError.message}`)
    const activeIds = [...new Set((activeCards || []).map((card: BsalePreparationBoardRow) => Number(card.nv_bsale_id)).filter(Number.isFinite))]
    const directRefreshIds = [...new Set([...activeIds, ...knownMissingIds])]
    const openDocuments = await mapWithConcurrency(directRefreshIds, PREPARATION_REFRESH_CONCURRENCY, async (bsaleId) => {
      try {
        metrics.get_requests++
        const response = await fetchBsaleSyncResponseWithSignal(
          `${baseUrl}/documents/${bsaleId}.json?expand=details`,
          headers,
          20000,
          `Full refresh open NV ${bsaleId}`,
        )
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const document = await response.json() as unknown
        if (!isBsalePreparationDocument(document)) throw new Error('Respuesta inválida')
        await upsertPage([document])
        return document
      } catch (error) {
        metrics.errors++
        console.error(`[runFullWarehouseBsaleRefresh] open NV ${bsaleId}:`, error)
        return null
      }
    })
    for (const document of openDocuments) {
      if (!document || Number(document.documentTypeId ?? document.document_type?.id) !== 23) continue
      const existingIndex = salesOrders.findIndex((existing) => existing.id === document.id)
      if (existingIndex >= 0) salesOrders[existingIndex] = document
      else salesOrders.push(document)
    }
    metrics.open_documents_refreshed = activeIds.filter((id) => openDocuments.some((document) => document?.id === id)).length
    metrics.known_documents_refreshed = knownMissingIds.filter((id) => openDocuments.some((document) => document?.id === id)).length

    const uniqueClientIds = [...new Set(salesOrders
      .map((document) => toNumber(document.client?.id ?? document.clientId))
      .filter((clientId): clientId is number => clientId !== null))]
    const clientResult = await hydrateOrphanClients(companyId, runId, uniqueClientIds)
    metrics.clients_seen = uniqueClientIds.length
    metrics.client_get_requests = uniqueClientIds.length
    metrics.get_requests += uniqueClientIds.length
    metrics.clients_updated = clientResult.hydrated
    metrics.errors += clientResult.errors

    const sellerResult = await syncSellersForCompanyFull(companyId, runId)
    metrics.sellers_seen = sellerResult.count
    metrics.seller_catalog_requests = sellerResult.pages
    metrics.get_requests += sellerResult.pages

    const allDocuments = [...salesOrders, ...invoices]

    const detailResults = await mapWithConcurrency(
      allDocuments,
      PREPARATION_REFRESH_CONCURRENCY,
      async (doc) => {
        try {
          const expandedDetails = completeExpandedPreparationDetails(doc)
          if (expandedDetails) {
            metrics.details_from_expand += expandedDetails.length
            return { doc, details: expandedDetails, error: null }
          }
          metrics.get_requests++
          const details = await fetchPreparationDocumentDetails(baseUrl, headers, doc.id, () => { metrics.get_requests++ })
          return { doc, details, error: null }
        } catch (error) {
          return { doc, details: [], error: error instanceof Error ? error.message : String(error) }
        }
      },
    )

    for (const result of detailResults) {
      if (result.error) {
        metrics.errors++
        console.error(`[runFullWarehouseBsaleRefresh] details ${result.doc.id}: ${result.error}`)
        continue
      }
      const records = result.details.map((detail, index) => ({
        company_id: companyId,
        bsale_id: detail.id,
        bsale_document_id: result.doc.id,
        related_detail_bsale_id: normalizeBsaleRelatedDetailId(detail.relatedDetailId),
        line_number: detail.lineNumber ?? index,
        quantity: detail.quantity ?? 0,
        net_unit_value: detail.netUnitValue ?? detail.netUnitValueRaw ?? 0,
        total_unit_value: detail.totalUnitValue ?? 0,
        net_amount: detail.netAmount ?? 0,
        tax_amount: detail.taxAmount ?? 0,
        total_amount: detail.totalAmount ?? 0,
        net_discount: detail.netDiscount ?? 0,
        variant_id: toNumber(detail.variant?.id),
        variant_code: detail.variant?.code ? normalizeSku(detail.variant.code) : null,
        variant_description: detail.variant?.description || null,
        raw_json: detail,
        bsale_sync_run_id: runId,
        synced_at: new Date().toISOString(),
      }))
      if (records.length) {
        const { error } = await db.from('bsale_document_details').upsert(records, {
          onConflict: 'company_id,bsale_id',
          ignoreDuplicates: false,
        })
        if (error) {
          metrics.errors++
          console.error(`[runFullWarehouseBsaleRefresh] detail upsert ${result.doc.id}: ${error.message}`)
          continue
        }
      }
      // Details are a current Bsale projection, not preparation history. Only
      // replace lines for a document after its complete detail pagination succeeded.
      const fetchedIds = records.map((record) => record.bsale_id)
      const deleteQuery = db.from('bsale_document_details').delete()
        .eq('company_id', companyId)
        .eq('bsale_document_id', result.doc.id)
      const { error: deleteError } = fetchedIds.length
        ? await deleteQuery.not('bsale_id', 'in', `(${fetchedIds.join(',')})`)
        : await deleteQuery
      if (deleteError) {
        metrics.errors++
        console.error(`[runFullWarehouseBsaleRefresh] stale detail cleanup ${result.doc.id}: ${deleteError.message}`)
        continue
      }
      metrics.details_seen += records.length
    }

    // Never project a partial mirror into the Kanban. Re-running the FULL will
    // finish the mirror first, then reconcile from a complete Bsale snapshot.
    const preparation = metrics.errors === 0
      ? await materializePreparationAfterSalesSync(companyId, run?.id)
      : null
    metrics.links_created = preparation?.relations_created || 0
    metrics.cards_created = preparation?.created || 0
    metrics.cards_closed = (preparation?.closed_invoiced || 0) + (preparation?.closed_cancelled || 0) + (preparation?.closed_non_operational || 0)
    metrics.duration_ms = Date.now() - startedAt
    const finalStatus = metrics.errors > 0 ? 'PARTIAL' : 'COMPLETED'
    await finishSyncRun(runId, finalStatus, {
      documents: metrics.documents_updated,
      document_details_count: metrics.details_seen,
    }, metrics.errors ? `Warehouse FULL partial: errors=${metrics.errors}` : undefined, metrics)
    return { success: metrics.errors === 0, status: finalStatus, runId, metrics }
      },
    })

    if (coordResult.status === 'LOCK_BUSY') {
      const enqueued = options?.fromQueueWorker
        ? null
        : await enqueueSyncWhenLockBusy({
          companyId,
          operationKind: 'WAREHOUSE_FULL_REFRESH',
          lockName,
          triggerType: 'WAREHOUSE_FULL',
          ttlSeconds: 60 * 60,
        })
      await finishSyncRun(runId, 'FAILED', {}, `SKIPPED_LOCKED: ${coordResult.error}`, metrics)
      return {
        success: false,
        status: 'SKIPPED_LOCKED',
        runId,
        metrics,
        error: coordResult.error,
        queued: Boolean(enqueued?.enqueued),
        queueRequestId: enqueued?.requestId ?? undefined,
        deduplicated: enqueued?.deduplicated,
      }
    }
    if (coordResult.status === 'TECHNICAL_ERROR') {
      throw coordResult.cause instanceof Error ? coordResult.cause : new Error(coordResult.error)
    }
    return coordResult.data
  } catch (error) {
    metrics.errors++
    metrics.duration_ms = Date.now() - startedAt
    const message = error instanceof Error ? error.message : String(error)
    if (run?.id) {
      await finishSyncRun(run.id, 'FAILED', {}, message, metrics).catch(() => {})
    }
    return { success: false, status: 'FAILED', runId: run?.id, metrics, error: message }
  }
}
