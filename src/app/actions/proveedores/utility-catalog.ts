'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery } from '@/app/actions/comercial/analysis/utils'
import { getBsaleConfigForCompany } from '@/lib/bsale/company-config'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { canViewHistoricalPurchases } from '@/modules/proveedores/lib/historical-purchases'
import type {
  ApplyUtilityPricesResponse,
  SupplierUtilityCatalog,
  UtilityCatalogItem,
  UtilityPriceListOption,
  UtilityPriceUpdateItem,
  UtilityPriceUpdateResult,
  UtilitySalePriceSource,
} from '@/modules/proveedores/lib/utility-catalog'

const DEFAULT_PRICE_LIST_ID = 4
const OFFICE_ID = 1
const DETAIL_LOOKUP_CHUNK = 200
const BSALE_PUT_MAX_ATTEMPTS = 3
const BSALE_PUT_TIMEOUT_MS = 15_000

type RpcRow = {
  product_id: string | null
  sku: string
  description: string | null
  variant_id: number | string | null
  stock_total: number | string | null
  stock_reserved: number | string | null
  stock_synced_at: string | null
  last_purchase_cost: number | string | null
  last_purchase_date: string | null
  avg_warehouse_cost: number | string | null
  avg_cost_synced_at: string | null
  sale_price_net: number | string | null
  sale_price_with_taxes: number | string | null
  sale_price_synced_at: string | null
  sale_price_source: string | null
}

type PriceListRow = {
  price_list_id: number | string
  name: string | null
  state: number | string | null
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function toNullableInteger(value: unknown): number | null {
  const parsed = toNullableNumber(value)
  return parsed === null ? null : Math.trunc(parsed)
}

function toSalePriceSource(value: unknown): UtilitySalePriceSource | null {
  return value === 'PRICE_LIST' || value === 'LAST_INVOICE' ? value : null
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

async function isSuperUsuario(admin: ReturnType<typeof createAdminClient>, userId: string): Promise<boolean> {
  const { data, error } = await admin.schema('portal').rpc('is_super_usuario', { p_user_id: userId })
  return !error && data === true
}

function retryDelayMs(retryAfterHeader: string | null, attempt: number): number {
  const raw = retryAfterHeader?.trim()
  if (raw) {
    if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.min(30_000, Math.max(0, Math.ceil(Number(raw) * 1000)))
    const dateMs = Date.parse(raw)
    if (Number.isFinite(dateMs)) return Math.min(30_000, Math.max(0, dateMs - Date.now()))
  }
  return Math.min(30_000, 500 * 2 ** attempt)
}

type BsalePriceListDetailPutResponse = {
  id?: number | string | null
  variantValue?: number | string | null
  variantValueWithTaxes?: number | string | null
}

async function putBsalePriceListDetail(params: {
  companyId: string
  priceListId: number
  detailId: number
  newNetPrice: number
}): Promise<{ detailId: number; variantValue: number; variantValueWithTaxes: number }> {
  const { companyId, priceListId, detailId, newNetPrice } = params
  const { baseUrl, accessToken } = getBsaleConfigForCompany(companyId)
  const roundedNet = Number(newNetPrice.toFixed(6))
  if (!Number.isFinite(roundedNet) || roundedNet <= 0) {
    throw new Error('Precio neto inválido para enviar a Bsale.')
  }
  const url = `${baseUrl}/price_lists/${priceListId}/details/${detailId}.json`
  let lastError = ''

  for (let attempt = 0; attempt < BSALE_PUT_MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), BSALE_PUT_TIMEOUT_MS)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'PUT',
        headers: {
          access_token: accessToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ variantValue: roundedNet, id: detailId }),
        signal: controller.signal,
      })
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      if (attempt < BSALE_PUT_MAX_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs(null, attempt)))
        continue
      }
      throw new Error(`No se pudo conectar con Bsale: ${lastError}`)
    } finally {
      clearTimeout(timeout)
    }

    if (response.ok) {
      const data = await response.json() as BsalePriceListDetailPutResponse
      const variantValue = Number(data.variantValue)
      const variantValueWithTaxes = Number(data.variantValueWithTaxes)
      if (!Number.isFinite(variantValue) || !Number.isFinite(variantValueWithTaxes)) {
        throw new Error('Bsale devolvió una respuesta inválida al actualizar el detalle de lista de precios.')
      }
      const responseDetailId = Number(data.id)
      return {
        detailId: Number.isFinite(responseDetailId) && responseDetailId > 0 ? Math.trunc(responseDetailId) : detailId,
        variantValue,
        variantValueWithTaxes,
      }
    }

    const responseBody = await response.text().catch(() => '')
    lastError = `Bsale HTTP ${response.status}${responseBody ? `: ${responseBody.slice(0, 200)}` : ''}`
    const transient = response.status === 429 || response.status >= 500
    if (transient && attempt < BSALE_PUT_MAX_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(response.headers.get('retry-after'), attempt)))
      continue
    }
    throw new Error(lastError)
  }

  throw new Error(lastError || 'No se pudo actualizar el precio en Bsale.')
}

export async function getSupplierUtilityCatalog(params: {
  supplierId: string
  priceListId?: number
}): Promise<{ ok: true; data: SupplierUtilityCatalog } | { ok: false; error: string }> {
  const supplierId = params.supplierId?.trim()
  const priceListId = params.priceListId ?? DEFAULT_PRICE_LIST_ID

  if (!supplierId) {
    return { ok: false, error: 'Proveedor inválido.' }
  }
  if (!Number.isInteger(priceListId) || priceListId <= 0) {
    return { ok: false, error: 'Lista de precios inválida.' }
  }

  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (authError || !user) {
    return { ok: false, error: 'Sesión no autenticada.' }
  }

  const admin = createAdminClient()
  const { data: permissions, error: permissionError } = await admin.rpc('get_user_permissions', {
    p_user_id: user.id,
  })
  if (permissionError) {
    return { ok: false, error: 'No se pudieron verificar los permisos.' }
  }
  const codes = ((permissions ?? []) as { permission_code: string }[]).map((row) => row.permission_code)
  if (!canViewHistoricalPurchases(codes)) {
    return { ok: false, error: 'Permisos insuficientes para consultar utilidad del proveedor.' }
  }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) {
    return { ok: false, error: 'No hay empresa activa seleccionada.' }
  }

  try {
    const { data: supplier, error: supplierError } = await adqQuery('suppliers')
      .select('id')
      .eq('company_id', companyId)
      .eq('id', supplierId)
      .maybeSingle()
    if (supplierError) throw supplierError
    if (!supplier) {
      return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }
    }

    const [rpcResult, priceListsResult, superUserResult] = await Promise.all([
      admin.schema('public').rpc('proveedores_utility_catalog_v1', {
        p_company_id: companyId,
        p_supplier_id: supplierId,
        p_price_list_id: priceListId,
        p_office_id: OFFICE_ID,
      }),
      admin
        .schema('integraciones')
        .from('bsale_price_lists')
        .select('price_list_id,name,state')
        .eq('company_id', companyId)
        .eq('state', 0),
      admin.schema('portal').rpc('is_super_usuario', { p_user_id: user.id }),
    ])

    if (rpcResult.error) throw rpcResult.error
    if (priceListsResult.error) throw priceListsResult.error
    const canPublishPricesToBsale = !superUserResult.error && superUserResult.data === true

    const priceLists: UtilityPriceListOption[] = ((priceListsResult.data ?? []) as PriceListRow[])
      .map((row) => ({
        priceListId: Number(row.price_list_id),
        name: row.name?.trim() || `Lista ${row.price_list_id}`,
        state: Number(row.state ?? 0),
      }))
      .filter((row) => Number.isFinite(row.priceListId))
      .sort((a, b) => {
        if (a.priceListId === DEFAULT_PRICE_LIST_ID && b.priceListId !== DEFAULT_PRICE_LIST_ID) return -1
        if (b.priceListId === DEFAULT_PRICE_LIST_ID && a.priceListId !== DEFAULT_PRICE_LIST_ID) return 1
        return a.name.localeCompare(b.name, 'es')
      })

    const items: UtilityCatalogItem[] = ((rpcResult.data ?? []) as RpcRow[]).map((row) => ({
      productId: row.product_id,
      sku: row.sku.trim(),
      description: row.description?.trim() || row.sku.trim(),
      variantId: toNullableInteger(row.variant_id),
      stockTotal: toNullableNumber(row.stock_total),
      stockReserved: toNullableNumber(row.stock_reserved),
      stockSyncedAt: row.stock_synced_at,
      lastPurchaseCost: toNullableNumber(row.last_purchase_cost),
      lastPurchaseDate: row.last_purchase_date,
      avgWarehouseCost: toNullableNumber(row.avg_warehouse_cost),
      avgCostSyncedAt: row.avg_cost_synced_at,
      salePriceNet: toNullableNumber(row.sale_price_net),
      salePriceWithTaxes: toNullableNumber(row.sale_price_with_taxes),
      salePriceSyncedAt: row.sale_price_synced_at,
      salePriceSource: toSalePriceSource(row.sale_price_source),
    }))

    return {
      ok: true,
      data: {
        supplierId,
        priceListId,
        priceLists,
        items,
        canPublishPricesToBsale,
      },
    }
  } catch (error) {
    console.error('getSupplierUtilityCatalog', error)
    return { ok: false, error: 'No se pudo cargar el catálogo de utilidad.' }
  }
}

export async function applySupplierUtilityPricesToBsale(params: {
  supplierId: string
  priceListId: number
  items: UtilityPriceUpdateItem[]
}): Promise<ApplyUtilityPricesResponse> {
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (authError || !user) {
    return { ok: false, error: 'Sesión no autenticada.' }
  }

  const admin = createAdminClient()
  if (!(await isSuperUsuario(admin, user.id))) {
    return { ok: false, error: 'Solo SUPER_USUARIO puede actualizar precios en Bsale.' }
  }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) {
    return { ok: false, error: 'No hay empresa activa seleccionada.' }
  }

  const supplierId = params.supplierId?.trim()
  const priceListId = Number(params.priceListId)
  if (!supplierId) return { ok: false, error: 'Proveedor inválido.' }
  if (!Number.isInteger(priceListId) || priceListId <= 0) {
    return { ok: false, error: 'Lista de precios inválida.' }
  }
  if (!Array.isArray(params.items) || params.items.length === 0) {
    return { ok: false, error: 'No hay productos para actualizar en Bsale.' }
  }

  const normalizedItems: UtilityPriceUpdateItem[] = []
  const seenVariants = new Set<number>()
  for (const rawItem of params.items) {
    const variantId = Number(rawItem?.variantId)
    const sku = typeof rawItem?.sku === 'string' ? rawItem.sku.trim() : ''
    const newNetPrice = Number(rawItem?.newNetPrice)
    if (!Number.isInteger(variantId) || variantId <= 0) {
      return { ok: false, error: 'Uno de los productos tiene una variante Bsale inválida.' }
    }
    if (!sku) {
      return { ok: false, error: 'Uno de los productos no tiene SKU.' }
    }
    if (!Number.isFinite(newNetPrice) || newNetPrice <= 0) {
      return { ok: false, error: `El precio neto de ${sku} no es válido.` }
    }
    if (seenVariants.has(variantId)) {
      return { ok: false, error: `La variante ${variantId} está duplicada en la solicitud.` }
    }
    seenVariants.add(variantId)

    let expectedGrossPrice: number | undefined
    if (rawItem.expectedGrossPrice !== undefined && rawItem.expectedGrossPrice !== null) {
      const parsedGross = Number(rawItem.expectedGrossPrice)
      if (!Number.isFinite(parsedGross) || parsedGross <= 0) {
        return { ok: false, error: `El total con IVA esperado de ${sku} no es válido.` }
      }
      expectedGrossPrice = parsedGross
    }

    normalizedItems.push({
      variantId,
      sku,
      newNetPrice,
      ...(expectedGrossPrice !== undefined ? { expectedGrossPrice } : {}),
    })
  }

  try {
    const { data: supplier, error: supplierError } = await adqQuery('suppliers')
      .select('id')
      .eq('company_id', companyId)
      .eq('id', supplierId)
      .maybeSingle()
    if (supplierError) throw supplierError
    if (!supplier) return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }

    const { data: priceList, error: priceListError } = await admin
      .schema('integraciones')
      .from('bsale_price_lists')
      .select('price_list_id')
      .eq('company_id', companyId)
      .eq('price_list_id', priceListId)
      .eq('state', 0)
      .maybeSingle()
    if (priceListError) throw priceListError
    if (!priceList) return { ok: false, error: 'Lista de precios no encontrada o inactiva en el espejo local.' }

    const { data: universeRows, error: universeError } = await admin
      .schema('public')
      .rpc('proveedores_utility_catalog_v1', {
        p_company_id: companyId,
        p_supplier_id: supplierId,
        p_price_list_id: priceListId,
        p_office_id: OFFICE_ID,
      })
    if (universeError) throw universeError
    const allowedVariantIds = new Set(
      ((universeRows ?? []) as Array<{ variant_id?: number | string | null }>)
        .map((row) => Number(row.variant_id))
        .filter((id) => Number.isFinite(id)),
    )
    const invalidItem = normalizedItems.find((item) => !allowedVariantIds.has(item.variantId))
    if (invalidItem) {
      return {
        ok: false,
        error: `El producto ${invalidItem.sku} no pertenece al proveedor seleccionado en la empresa activa.`,
      }
    }

    const detailIds = new Map<number, number>()
    const variantIds = normalizedItems.map((item) => item.variantId)
    for (const variantChunk of chunk(variantIds, DETAIL_LOOKUP_CHUNK)) {
      const { data: detailRows, error: detailError } = await admin
        .schema('integraciones')
        .from('bsale_price_list_details')
        .select('variant_id,detail_id')
        .eq('company_id', companyId)
        .eq('price_list_id', priceListId)
        .in('variant_id', variantChunk)
      if (detailError) throw detailError
      for (const row of (detailRows ?? []) as Array<{ variant_id: number | string; detail_id: number | string | null }>) {
        const variantId = Number(row.variant_id)
        const detailId = Number(row.detail_id)
        if (Number.isFinite(variantId) && Number.isFinite(detailId) && detailId > 0) {
          detailIds.set(variantId, Math.trunc(detailId))
        }
      }
    }

    const results: UtilityPriceUpdateResult[] = []
    for (const item of normalizedItems) {
      const detailId = detailIds.get(item.variantId)
      if (!detailId) {
        results.push({
          sku: item.sku,
          variantId: item.variantId,
          ok: false,
          newNetPrice: item.newNetPrice,
          newGrossPrice: null,
          error: 'El SKU no existe como detalle en esta lista de precios de Bsale; no es posible crearlo automáticamente porque la API no soporta POST de detalles.',
        })
        continue
      }

      try {
        const updated = await putBsalePriceListDetail({
          companyId,
          priceListId,
          detailId,
          newNetPrice: item.newNetPrice,
        })
        const { error: mirrorError } = await admin
          .schema('integraciones')
          .from('bsale_price_list_details')
          .upsert(
            {
              company_id: companyId,
              price_list_id: priceListId,
              variant_id: item.variantId,
              detail_id: updated.detailId,
              variant_value: updated.variantValue,
              variant_value_with_taxes: updated.variantValueWithTaxes,
              synced_at: new Date().toISOString(),
            },
            { onConflict: 'company_id,price_list_id,variant_id' },
          )
        if (mirrorError) {
          throw new Error(`Precio actualizado en Bsale, pero falló la actualización del espejo local: ${mirrorError.message}`)
        }
        results.push({
          sku: item.sku,
          variantId: item.variantId,
          ok: true,
          newNetPrice: updated.variantValue,
          newGrossPrice: updated.variantValueWithTaxes,
        })
      } catch (error) {
        results.push({
          sku: item.sku,
          variantId: item.variantId,
          ok: false,
          newNetPrice: item.newNetPrice,
          newGrossPrice: null,
          error: error instanceof Error ? error.message : 'No se pudo actualizar el precio en Bsale.',
        })
      }
    }

    const updatedCount = results.filter((result) => result.ok).length
    return {
      ok: true,
      updatedCount,
      failedCount: results.length - updatedCount,
      results,
    }
  } catch (error) {
    console.error('applySupplierUtilityPricesToBsale', error)
    return { ok: false, error: 'No se pudieron actualizar los precios en Bsale.' }
  }
}
