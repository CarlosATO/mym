import { createClient } from '@supabase/supabase-js'
import { getBsaleConfigForCompany } from '@/lib/bsale/company-config'
import { bsaleProtectedFetch } from './bsale-sync-coordinator'

const PAGE_LIMIT = 50
const DB_CHUNK_SIZE = 500
const MAX_FETCH_ATTEMPTS = 4
const REQUEST_TIMEOUT_MS = 20_000
const MAX_BACKOFF_MS = 30_000

type BsalePriceList = {
  id: string | number
  name?: string | null
  state?: number | string | null
  base?: number | null
  coin?: { id?: string | number | null } | null
  [key: string]: unknown
}

type BsalePriceListDetail = {
  id?: string | number | null
  variantValue?: number | string | null
  variantValueWithTaxes?: number | string | null
  variant?: { id?: string | number | null } | null
  [key: string]: unknown
}

export type BsalePriceListsSyncResult = {
  success: boolean
  listsProcessed: number
  listsUpserted: number
  detailsFetched: number
  detailsUpserted: number
  staleDetailsDeleted: number
  listsRemoved: number
  errors: number
  errorMessages: string[]
}

function integrDb() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    db: { schema: 'integraciones' },
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function parseRetryAfterMs(header: string | null, attempt: number): number {
  const raw = header?.trim()
  if (raw) {
    if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.min(MAX_BACKOFF_MS, Math.max(0, Math.ceil(Number(raw) * 1000)))
    const dateMs = Date.parse(raw)
    if (Number.isFinite(dateMs)) return Math.min(MAX_BACKOFF_MS, Math.max(0, dateMs - Date.now()))
  }
  return Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt)
}

async function fetchBsaleJson<T>(url: string, accessToken: string): Promise<T> {
  let lastError: Error | null = null
  for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
    try {
      const response = await bsaleProtectedFetch(url, {
        method: 'GET',
        headers: {
          access_token: accessToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        timeoutMs: REQUEST_TIMEOUT_MS,
      })

      if (response.ok) {
        return await response.json() as T
      }

      const body = await response.text().catch(() => '')
      const transient = response.status === 429 || response.status >= 500
      if (transient && attempt < MAX_FETCH_ATTEMPTS - 1) {
        await sleep(parseRetryAfterMs(response.headers.get('retry-after'), attempt))
        continue
      }
      throw new Error(`Bsale price lists HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      const message = lastError.message
      const transient = /HTTP (429|5\d\d)\b/.test(message) || lastError.name === 'AbortError' || /fetch failed|timeout/i.test(message)
      if (!transient || attempt >= MAX_FETCH_ATTEMPTS - 1) throw lastError
      await sleep(parseRetryAfterMs(null, attempt))
    }
  }
  throw lastError ?? new Error('No se pudo consultar Bsale price lists')
}

async function fetchActivePriceLists(baseUrl: string, accessToken: string): Promise<BsalePriceList[]> {
  const all: BsalePriceList[] = []
  let offset = 0
  while (true) {
    const url = new URL(`${baseUrl}/price_lists.json`)
    url.searchParams.set('state', '0')
    url.searchParams.set('limit', String(PAGE_LIMIT))
    url.searchParams.set('offset', String(offset))
    const page = await fetchBsaleJson<{ count?: number; items?: BsalePriceList[] }>(url.toString(), accessToken)
    const items = Array.isArray(page.items) ? page.items : []
    all.push(...items)
    if (items.length < PAGE_LIMIT) break
    offset += items.length
    if (typeof page.count === 'number' && all.length >= page.count) break
  }
  return all
}

async function fetchPriceListDetails(baseUrl: string, accessToken: string, priceListId: number): Promise<BsalePriceListDetail[]> {
  const all: BsalePriceListDetail[] = []
  let offset = 0
  while (true) {
    const url = new URL(`${baseUrl}/price_lists/${priceListId}/details.json`)
    url.searchParams.set('limit', String(PAGE_LIMIT))
    url.searchParams.set('offset', String(offset))
    const page = await fetchBsaleJson<{ count?: number; items?: BsalePriceListDetail[] }>(url.toString(), accessToken)
    const items = Array.isArray(page.items) ? page.items : []
    all.push(...items)
    if (items.length < PAGE_LIMIT) break
    offset += items.length
    if (typeof page.count === 'number' && all.length >= page.count) break
  }
  return all
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

async function listExistingDetailVariantIds(
  db: ReturnType<typeof integrDb>,
  companyId: string,
  priceListId: number,
): Promise<number[]> {
  const ids: number[] = []
  let from = 0
  while (true) {
    const { data, error } = await db
      .from('bsale_price_list_details')
      .select('variant_id')
      .eq('company_id', companyId)
      .eq('price_list_id', priceListId)
      .range(from, from + 999)
    if (error) throw new Error(`Error leyendo detalles existentes de lista ${priceListId}: ${error.message}`)
    const rows = (data ?? []) as Array<{ variant_id: number | string }>
    ids.push(...rows.map(row => Number(row.variant_id)).filter(Number.isFinite))
    if (rows.length < 1000) break
    from += 1000
  }
  return ids
}

/**
 * Sincroniza las listas de precios activas de Bsale (state=0) y todos sus detalles.
 * Debe ejecutarse bajo el lease/coordinador Bsale cuando se invoque desde el ciclo automático.
 */
export async function syncBsalePriceLists(options: { companyId: string }): Promise<BsalePriceListsSyncResult> {
  const { companyId } = options
  const db = integrDb()
  const { baseUrl, accessToken } = getBsaleConfigForCompany(companyId)
  const startedAt = new Date().toISOString()

  const result: BsalePriceListsSyncResult = {
    success: true,
    listsProcessed: 0,
    listsUpserted: 0,
    detailsFetched: 0,
    detailsUpserted: 0,
    staleDetailsDeleted: 0,
    listsRemoved: 0,
    errors: 0,
    errorMessages: [],
  }

  const lists = await fetchActivePriceLists(baseUrl, accessToken)
  const activeListIds: number[] = []

  for (const list of lists) {
    const priceListId = Number(list.id)
    if (!Number.isFinite(priceListId) || priceListId <= 0) continue
    activeListIds.push(priceListId)
  }

  const listRows = lists
    .map(list => {
      const priceListId = Number(list.id)
      if (!Number.isFinite(priceListId) || priceListId <= 0) return null
      return {
        company_id: companyId,
        price_list_id: priceListId,
        name: String(list.name ?? `Lista ${priceListId}`),
        coin_id: toNullableNumber(list.coin?.id),
        state: toNullableNumber(list.state) ?? 0,
        raw_json: list,
        synced_at: startedAt,
      }
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)

  if (listRows.length > 0) {
    const { error } = await db
      .from('bsale_price_lists')
      .upsert(listRows, { onConflict: 'company_id,price_list_id' })
    if (error) {
      result.success = false
      result.errors++
      result.errorMessages.push(`Upsert listas: ${error.message}`)
      throw new Error(`Error guardando listas de precios: ${error.message}`)
    }
    result.listsUpserted = listRows.length
  }

  for (const priceListId of activeListIds) {
    result.listsProcessed++
    try {
      const details = await fetchPriceListDetails(baseUrl, accessToken, priceListId)
      const fetchedAt = new Date().toISOString()
      const rowsByVariant = new Map<number, {
        company_id: string
        price_list_id: number
        variant_id: number
        detail_id: number | null
        variant_value: number
        variant_value_with_taxes: number | null
        synced_at: string
      }>()

      for (const detail of details) {
        const variantId = Number(detail.variant?.id)
        if (!Number.isFinite(variantId) || variantId <= 0) continue
        const variantValue = toNullableNumber(detail.variantValue) ?? 0
        const variantValueWithTaxes = toNullableNumber(detail.variantValueWithTaxes)
        const detailId = toNullableNumber(detail.id)
        rowsByVariant.set(variantId, {
          company_id: companyId,
          price_list_id: priceListId,
          variant_id: variantId,
          detail_id: detailId === null ? null : Math.trunc(detailId),
          variant_value: variantValue,
          variant_value_with_taxes: variantValueWithTaxes,
          synced_at: fetchedAt,
        })
      }

      const rows = [...rowsByVariant.values()]
      result.detailsFetched += details.length

      for (let index = 0; index < rows.length; index += DB_CHUNK_SIZE) {
        const chunk = rows.slice(index, index + DB_CHUNK_SIZE)
        const { error } = await db
          .from('bsale_price_list_details')
          .upsert(chunk, { onConflict: 'company_id,price_list_id,variant_id' })
        if (error) throw new Error(`Upsert detalles lista ${priceListId}: ${error.message}`)
        result.detailsUpserted += chunk.length
      }

      const existingIds = await listExistingDetailVariantIds(db, companyId, priceListId)
      const fetchedIds = new Set(rows.map(row => row.variant_id))
      const staleIds = existingIds.filter(variantId => !fetchedIds.has(variantId))
      for (let index = 0; index < staleIds.length; index += 200) {
        const chunk = staleIds.slice(index, index + 200)
        const { error } = await db
          .from('bsale_price_list_details')
          .delete()
          .eq('company_id', companyId)
          .eq('price_list_id', priceListId)
          .in('variant_id', chunk)
        if (error) throw new Error(`Eliminar detalles obsoletos lista ${priceListId}: ${error.message}`)
        result.staleDetailsDeleted += chunk.length
      }
    } catch (error) {
      result.success = false
      result.errors++
      const message = error instanceof Error ? error.message : String(error)
      result.errorMessages.push(`Lista ${priceListId}: ${message}`)
    }
  }

  if (result.errors === 0) {
    const { data: existingLists, error: existingError } = await db
      .from('bsale_price_lists')
      .select('price_list_id')
      .eq('company_id', companyId)
    if (existingError) {
      result.success = false
      result.errors++
      result.errorMessages.push(`Leyendo listas existentes: ${existingError.message}`)
    } else {
      const activeSet = new Set(activeListIds)
      const removedIds = ((existingLists ?? []) as Array<{ price_list_id: number | string }>)
        .map(row => Number(row.price_list_id))
        .filter(id => Number.isFinite(id) && !activeSet.has(id))
      if (removedIds.length > 0) {
        const { error: detailsDeleteError } = await db
          .from('bsale_price_list_details')
          .delete()
          .eq('company_id', companyId)
          .in('price_list_id', removedIds)
        if (detailsDeleteError) {
          result.success = false
          result.errors++
          result.errorMessages.push(`Eliminar detalles de listas inactivas: ${detailsDeleteError.message}`)
        }
        const { error: listsDeleteError } = await db
          .from('bsale_price_lists')
          .delete()
          .eq('company_id', companyId)
          .in('price_list_id', removedIds)
        if (listsDeleteError) {
          result.success = false
          result.errors++
          result.errorMessages.push(`Eliminar listas inactivas: ${listsDeleteError.message}`)
        }
        if (!detailsDeleteError && !listsDeleteError) result.listsRemoved = removedIds.length
      }
    }
  }

  return result
}
