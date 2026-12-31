'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery, fetchAll, integQuery } from '@/app/actions/comercial/analysis/utils'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { canViewHistoricalPurchases } from '@/modules/proveedores/lib/historical-purchases'
import type { ProductRankingItem, ProductRankingResult } from '@/modules/proveedores/lib/product-ranking'
import { buildMonthWindows, diffDaysInclusive, validateProviderRange, type StockBreakType } from '@/modules/proveedores/lib/purchases-sales-series'
import { normalizeRut } from '@/modules/proveedores/lib/territorial-sales'

const canonicalRut = (value: unknown) =>
  normalizeRut(value)?.replace(/^0+(?=\d)/, '') ?? null

// Registro de prueba confirmado (SKU 11 'Prueba 2', sin espejo Bsale ni movimientos)
const CONFIRMED_TEST_PRODUCT_IDS = new Set(['b63ed5b6-2cd5-48f2-b9bc-746962e2484a'])

function chunkArray<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size))
  }
  return result
}

type RpcRankingRow = {
  sku: string
  description: string | null
  variant_id: number | null
  units_sold: number | string | null
  units_uncertain: boolean | null
  sales_net: number | string | null
  cogs_net: number | string | null
  profit_net: number | string | null
  margin_pct: number | string | null
  cogs_complete: boolean | null
  stock_available: number | string | null
  stockout_days: number | null
  stockout_break_types?: string[] | null
}

function isMissingRpcError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    Boolean(error.message?.includes('proveedores_product_ranking_v1'))
  )
}

export type GetSupplierProductRankingResponse =
  | { ok: true; data: ProductRankingResult }
  | { ok: false; error: string }

export async function getSupplierProductRanking(params: {
  supplierId: string
  from: string
  to: string
}): Promise<GetSupplierProductRankingResponse> {
  const supplierId = params.supplierId?.trim()
  const from = params.from?.trim() ?? ''
  const to = params.to?.trim() ?? ''
  const rangeValidation = validateProviderRange(from, to)

  if (!supplierId) {
    return { ok: false, error: 'Proveedor inválido.' }
  }
  if (!rangeValidation.ok) {
    return { ok: false, error: rangeValidation.error }
  }
  const cutoffDate = to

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

  const codes = ((permissions ?? []) as { permission_code: string }[]).map(
    (row) => row.permission_code
  )
  if (!canViewHistoricalPurchases(codes)) {
    return {
      ok: false,
      error: 'Permisos insuficientes para consultar el ranking de productos.',
    }
  }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) {
    return { ok: false, error: 'No hay empresa activa seleccionada.' }
  }

  try {
    const [{ data: supplier, error: supplierError }, { data: company, error: companyError }] =
      await Promise.all([
        adqQuery('suppliers')
          .select('id')
          .eq('company_id', companyId)
          .eq('id', supplierId)
          .maybeSingle(),
        admin.schema('core').from('companies').select('rut').eq('id', companyId).maybeSingle(),
      ])

    if (supplierError) throw supplierError
    if (companyError) throw companyError
    if (!supplier) {
      return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }
    }

    const internalRuts = new Set(
      ['76717676-7', canonicalRut((company as { rut?: string | null } | null)?.rut)].filter(
        Boolean
      )
    )
    const internalRutList = [...internalRuts].filter((value): value is string => Boolean(value))
    const rangeWindow = buildMonthWindows(from, to)

    // 1. Intentar RPC consolidada
    const { data: rpcRows, error: rpcError } = await admin
      .schema('public')
      .rpc('proveedores_product_ranking_v1', {
        p_company_id: companyId,
        p_supplier_id: supplierId,
        p_from: rangeWindow.from,
        p_to: rangeWindow.to,
        p_internal_ruts: internalRutList,
      })

    if (!rpcError && Array.isArray(rpcRows)) {
      const items: ProductRankingItem[] = (rpcRows as RpcRankingRow[]).map((r) => ({
        sku: r.sku,
        description: r.description?.trim() || r.sku,
        variantId: r.variant_id !== null ? Number(r.variant_id) : null,
        unitsSold: r.units_sold !== null ? Number(r.units_sold) : null,
        unitsUncertain: Boolean(r.units_uncertain),
        salesNet: r.sales_net !== null ? Number(r.sales_net) : null,
        cogsNet: r.cogs_net !== null ? Number(r.cogs_net) : null,
        profitNet: r.profit_net !== null ? Number(r.profit_net) : null,
        marginPct: r.margin_pct !== null ? Number(r.margin_pct) : null,
        cogsComplete: r.cogs_complete ?? true,
        stockAvailable: r.stock_available !== null ? Number(r.stock_available) : null,
        stockoutDays: r.stockout_days !== null ? Number(r.stockout_days) : null,
        ...(r.stockout_break_types?.length
          ? {
              stockoutBreakTypes: r.stockout_break_types.filter(
                (t): t is StockBreakType => t === 'PHYSICAL' || t === 'COMMERCIAL' || t === 'BOTH'
              ),
            }
          : {}),
      }))

      return {
        ok: true,
        data: {
          supplierId,
          cutoffDate,
          from: rangeWindow.from,
          to: rangeWindow.to,
          items,
        },
      }
    }

    if (rpcError && !isMissingRpcError(rpcError)) {
      throw rpcError
    }

    // 2. Fallback consolidado en una sola pasada si la RPC aún no ha sido desplegada
    const items = await buildRankingFallback({
      companyId,
      supplierId,
      from: rangeWindow.from,
      to: rangeWindow.to,
      internalRuts: new Set(internalRutList),
    })

    return {
      ok: true,
      data: {
        supplierId,
        cutoffDate,
        from: rangeWindow.from,
        to: rangeWindow.to,
        items,
      },
    }
  } catch (error) {
    console.error('getSupplierProductRanking', error)
    return { ok: false, error: 'No se pudo cargar el ranking de productos.' }
  }
}

async function buildRankingFallback(params: {
  companyId: string
  supplierId: string
  from: string
  to: string
  internalRuts: Set<string>
}): Promise<ProductRankingItem[]> {
  const { companyId, supplierId, from, to, internalRuts } = params

  const { data: children, error: childrenError } = await adqQuery('suppliers')
    .select('id')
    .eq('company_id', companyId)
    .eq('parent_supplier_id', supplierId)
    .eq('is_active', true)
  if (childrenError) throw childrenError

  const supplierIds = [
    supplierId,
    ...((children ?? []) as { id: string }[]).map((c) => c.id),
  ]

  const { data: mappings, error: mappingsError } = await adqQuery('product_supplier_mappings')
    .select('sku')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .in('supplier_id', supplierIds)
  if (mappingsError) throw mappingsError

  const skus = [
    ...new Set(
      ((mappings ?? []) as { sku: string | null }[])
        .map((m) => m.sku?.trim() ?? '')
        .filter(Boolean)
    ),
  ]
  if (skus.length === 0) return []

  const productRows: Array<{
    id: string
    sku: string
    description: string | null
    bsale_variant_id: number | null
  }> = []
  for (const skuChunk of chunkArray(skus, 250)) {
    const { data, error } = await adqQuery('products')
      .select('id,sku,description,bsale_variant_id')
      .eq('company_id', companyId)
      .in('sku', skuChunk)
    if (error) throw error
    productRows.push(
      ...((data ?? []) as Array<{
        id: string
        sku: string
        description: string | null
        bsale_variant_id: number | null
      }>).filter((p) => !CONFIRMED_TEST_PRODUCT_IDS.has(p.id))
    )
  }

  const productMap = new Map<string, { description: string; variantId: number | null }>()
  const skuByVariant = new Map<number, string>()
  for (const p of productRows) {
    const sku = p.sku.trim()
    const variantId =
      p.bsale_variant_id !== null && Number.isFinite(p.bsale_variant_id)
        ? Number(p.bsale_variant_id)
        : null
    if (!productMap.has(sku)) {
      productMap.set(sku, {
        description: p.description?.trim() || sku,
        variantId,
      })
    }
    if (variantId !== null && !skuByVariant.has(variantId)) {
      skuByVariant.set(variantId, sku)
    }
  }

  const skuSet = new Set(skus)
  const variantIds = [...skuByVariant.keys()]

  // Consultas consolidadas en paralelo: detalles de venta, stock actual, cobertura y quiebres
  type DetailRow = {
    bsale_id: number
    bsale_document_id: number
    variant_code: string | null
    variant_id: number | null
    quantity: number | string | null
    net_amount: number | string | null
  }
  const detailById = new Map<number, { row: DetailRow; sku: string }>()

  const stockByVariant = new Map<number, { total: number; hasNull: boolean }>()
  const coverageByVariant = new Map<number, number>()
  const breakDaysByVariant = new Map<number, number>()
  const breakTypesByVariant = new Map<number, Set<StockBreakType>>()

  await Promise.all([
    (async () => {
      for (const skuChunk of chunkArray(skus, 200)) {
        const rows = await fetchAll<DetailRow>(
          integQuery('bsale_document_details')
            .select('bsale_id,bsale_document_id,variant_code,variant_id,quantity,net_amount')
            .eq('company_id', companyId)
            .in('variant_code', skuChunk)
            .order('bsale_id')
        )
        for (const r of rows) {
          if (r.variant_code && skuSet.has(r.variant_code)) {
            detailById.set(r.bsale_id, { row: r, sku: r.variant_code })
          }
        }
      }
      for (const vChunk of chunkArray(variantIds, 200)) {
        const rows = await fetchAll<DetailRow>(
          integQuery('bsale_document_details')
            .select('bsale_id,bsale_document_id,variant_code,variant_id,quantity,net_amount')
            .eq('company_id', companyId)
            .in('variant_id', vChunk)
            .order('bsale_id')
        )
        for (const r of rows) {
          if (r.variant_code && skuSet.has(r.variant_code)) continue
          const mappedSku = r.variant_id !== null ? skuByVariant.get(Number(r.variant_id)) : undefined
          if (mappedSku) {
            detailById.set(r.bsale_id, { row: r, sku: mappedSku })
          }
        }
      }
    })(),
    (async () => {
      for (const vChunk of chunkArray(variantIds, 200)) {
        const rows = await fetchAll<{
          variant_id: number
          quantity_available: number | string | null
        }>(
          integQuery('bsale_stock_current')
            .select('variant_id,quantity_available')
            .eq('company_id', companyId)
            .eq('office_id', 1)
            .in('variant_id', vChunk)
        )
        for (const r of rows) {
          const vid = Number(r.variant_id)
          const curr = stockByVariant.get(vid) ?? { total: 0, hasNull: false }
          if (r.quantity_available === null || r.quantity_available === '') {
            curr.hasNull = true
          } else {
            curr.total += Number(r.quantity_available)
          }
          stockByVariant.set(vid, curr)
        }
      }
    })(),
    (async () => {
      for (const vChunk of chunkArray(variantIds, 200)) {
        const { data, error } = await integQuery('bsale_stock_break_coverage_12m')
          .select('variant_id,observed_days_count,kardex_from,snapshots_from,coverage_to')
          .eq('company_id', companyId)
          .eq('office_id', 1)
          .in('variant_id', vChunk)
          .gt('observed_days_count', 0)
          .gte('coverage_to', from)
        if (error) {
          if (error.code === 'PGRST205' || error.code === '42P01') break
          throw error
        }
        for (const r of (data ?? []) as Array<{
          variant_id: number
          observed_days_count: number
          kardex_from?: string | null
          snapshots_from: string | null
          coverage_to: string | null
        }>) {
          const candidates = [r.kardex_from, r.snapshots_from, r.coverage_to].filter((d): d is string => Boolean(d))
          const effectiveStart = candidates.length > 0 ? candidates.sort()[0] : null
          if (effectiveStart && effectiveStart > to) continue
          const vid = Number(r.variant_id)
          coverageByVariant.set(vid, (coverageByVariant.get(vid) ?? 0) + Number(r.observed_days_count ?? 0))
        }
      }
    })(),
    (async () => {
      for (const vChunk of chunkArray(variantIds, 200)) {
        type IntervalRow = { variant_id: number; start_date: string; end_date: string; break_type?: StockBreakType | null }
        let data: IntervalRow[] = []
        let error: { code?: string; message?: string } | null = null
        const withType = await integQuery('bsale_stock_break_intervals_12m')
          .select('variant_id,start_date,end_date,evidence_level,break_type')
          .eq('company_id', companyId)
          .in('variant_id', vChunk)
          .eq('evidence_level', 'OBSERVED')
          .lte('start_date', to)
          .gte('end_date', from)
        if (withType.error && (withType.error.code === '42703' || withType.error.message?.includes('break_type'))) {
          const withoutType = await integQuery('bsale_stock_break_intervals_12m')
            .select('variant_id,start_date,end_date,evidence_level')
            .eq('company_id', companyId)
            .in('variant_id', vChunk)
            .eq('evidence_level', 'OBSERVED')
            .lte('start_date', to)
            .gte('end_date', from)
          data = (withoutType.data ?? []) as IntervalRow[]
          error = withoutType.error
        } else {
          data = (withType.data ?? []) as IntervalRow[]
          error = withType.error
        }
        if (error) {
          if (error.code === 'PGRST205' || error.code === '42P01') break
          throw error
        }
        for (const r of data) {
          const vid = Number(r.variant_id)
          const s = r.start_date < from ? from : r.start_date
          const e = r.end_date > to ? to : r.end_date
          if (s <= e) {
            breakDaysByVariant.set(vid, (breakDaysByVariant.get(vid) ?? 0) + diffDaysInclusive(s, e))
            if (r.break_type) {
              const set = breakTypesByVariant.get(vid) ?? new Set<StockBreakType>()
              set.add(r.break_type)
              breakTypesByVariant.set(vid, set)
            }
          }
        }
      }
    })(),
  ])

  const docIds = [...new Set([...detailById.values()].map((d) => Number(d.row.bsale_document_id)))]
  const docMap = new Map<
    number,
    { bsale_id: number; document_type_id: number; client_id: number | null }
  >()
  for (const docChunk of chunkArray(docIds, 250)) {
    const rows = await fetchAll<{
      bsale_id: number
      document_type_id: number
      client_id: number | null
    }>(
      integQuery('bsale_documents')
        .select('bsale_id,document_type_id,client_id')
        .eq('company_id', companyId)
        .eq('state', 0)
        .in('document_type_id', [1, 2, 5])
        .gte('emission_date', from)
        .lte('emission_date', to)
        .in('bsale_id', docChunk)
        .order('bsale_id')
    )
    for (const r of rows) docMap.set(Number(r.bsale_id), r)
  }

  const ncIds = [...docMap.values()]
    .filter((d) => d.document_type_id === 2)
    .map((d) => Number(d.bsale_id))
  const excludedNc = new Set<number>()
  const ncRefCode = new Map<number, string>()

  if (ncIds.length > 0) {
    const refs: Array<{
      bsale_id: number
      bsale_document_id: number
      referenced_document_id: number | null
      reference_code: string | null
    }> = []
    for (const ncChunk of chunkArray(ncIds, 250)) {
      const { data, error } = await integQuery('bsale_document_references')
        .select('bsale_id,bsale_document_id,referenced_document_id,reference_code')
        .eq('company_id', companyId)
        .in('bsale_document_id', ncChunk)
        .order('bsale_id', { ascending: false })
      if (error) throw error
      refs.push(...((data ?? []) as typeof refs))
    }

    const refDocIds = [
      ...new Set(
        refs
          .map((r) => r.referenced_document_id)
          .filter((id): id is number => id !== null && Number.isFinite(id))
      ),
    ]
    const excludedRefDocIds = new Set<number>()
    for (const refChunk of chunkArray(refDocIds, 250)) {
      const { data, error } = await integQuery('bsale_documents')
        .select('bsale_id,document_type_id')
        .eq('company_id', companyId)
        .in('bsale_id', refChunk)
        .in('document_type_id', [7, 23])
      if (error) throw error
      for (const r of (data ?? []) as { bsale_id: number }[]) {
        excludedRefDocIds.add(Number(r.bsale_id))
      }
    }

    for (const ref of refs) {
      const ncId = Number(ref.bsale_document_id)
      if (!ncRefCode.has(ncId) && ref.reference_code) {
        ncRefCode.set(ncId, String(ref.reference_code).trim())
      }
      if (ref.referenced_document_id && excludedRefDocIds.has(Number(ref.referenced_document_id))) {
        excludedNc.add(ncId)
      }
    }
  }

  const clientIds = [
    ...new Set(
      [...docMap.values()]
        .map((d) => d.client_id)
        .filter((id): id is number => id !== null && Number.isFinite(id))
    ),
  ]
  const clientMap = new Map<number, { code: string | null; code_clean: string | null }>()
  for (const clientChunk of chunkArray(clientIds, 250)) {
    const { data, error } = await integQuery('bsale_clients')
      .select('bsale_client_id,code,code_clean')
      .eq('company_id', companyId)
      .in('bsale_client_id', clientChunk)
    if (error) throw error
    for (const c of (data ?? []) as Array<{
      bsale_client_id: number
      code: string | null
      code_clean: string | null
    }>) {
      clientMap.set(Number(c.bsale_client_id), c)
    }
  }

  const salesBySku = new Map<
    string,
    {
      salesNet: number
      unitsSold: number
      unitsUncertain: boolean
      count: number
      grossDocs: Set<number>
      ncDocs: Set<number>
    }
  >()
  const eligibleGrossDocs = new Set<number>()
  const eligibleNcDocs = new Set<number>()

  for (const { row, sku } of detailById.values()) {
    const doc = docMap.get(Number(row.bsale_document_id))
    if (!doc) continue
    if (doc.document_type_id === 2 && excludedNc.has(Number(doc.bsale_id))) continue

    if (doc.client_id !== null) {
      const client = clientMap.get(Number(doc.client_id))
      const rut = canonicalRut(client?.code || client?.code_clean)
      if (rut && internalRuts.has(rut)) continue
    }

    if (doc.document_type_id === 1 || doc.document_type_id === 5) {
      eligibleGrossDocs.add(Number(doc.bsale_id))
    } else if (doc.document_type_id === 2) {
      eligibleNcDocs.add(Number(doc.bsale_id))
    }

    const amountSign = doc.document_type_id === 2 ? -1 : 1
    const refCode = doc.document_type_id === 2 ? ncRefCode.get(Number(doc.bsale_id)) ?? '' : ''
    const unitSign = doc.document_type_id === 2 ? (refCode === '1' ? -1 : 0) : 1
    const uncertain = doc.document_type_id === 2 && !['1', '2', '3'].includes(refCode)

    const curr = salesBySku.get(sku) ?? {
      salesNet: 0,
      unitsSold: 0,
      unitsUncertain: false,
      count: 0,
      grossDocs: new Set<number>(),
      ncDocs: new Set<number>(),
    }
    curr.salesNet += Number(row.net_amount ?? 0) * amountSign
    curr.unitsSold += Number(row.quantity ?? 0) * unitSign
    curr.unitsUncertain = curr.unitsUncertain || uncertain
    curr.count += 1
    if (doc.document_type_id === 1 || doc.document_type_id === 5) curr.grossDocs.add(Number(doc.bsale_id))
    else if (doc.document_type_id === 2) curr.ncDocs.add(Number(doc.bsale_id))
    salesBySku.set(sku, curr)
  }

  // COGS observado consolidado por variante (incluyendo reversión proporcional de NC resueltas)
  const cogsByVariant = new Map<number, { cogsNet: number; docCount: number }>()
  const ncCogsBySku = new Map<string, { reversalCogs: number; resolvedCount: number }>()

  if (eligibleGrossDocs.size > 0 && variantIds.length > 0) {
    const grossIds = [...eligibleGrossDocs]
    const observedCostDocs = new Set<number>()
    for (const docChunk of chunkArray(grossIds, 250)) {
      const { data, error } = await integQuery('bsale_document_costs')
        .select('bsale_document_id')
        .eq('company_id', companyId)
        .in('bsale_document_id', docChunk)
        .in('status', ['OBSERVED', 'ZERO_WITH_EVIDENCE'])
      if (error) throw error
      for (const r of (data ?? []) as { bsale_document_id: number }[]) {
        observedCostDocs.add(Number(r.bsale_document_id))
      }
    }

    if (observedCostDocs.size > 0) {
      const variantSet = new Set(variantIds)
      const docsPerVariant = new Map<number, Set<number>>()
      for (const docChunk of chunkArray([...observedCostDocs], 200)) {
        const rows = await fetchAll<{
          bsale_document_id: number
          bsale_variant_id: number | null
          total_cost: number | string | null
        }>(
          integQuery('bsale_document_cost_details')
            .select('bsale_document_id,bsale_variant_id,total_cost')
            .eq('company_id', companyId)
            .in('bsale_document_id', docChunk)
            .order('bsale_document_id')
        )
        for (const r of rows) {
          if (!r.bsale_variant_id || !variantSet.has(Number(r.bsale_variant_id))) continue
          const vid = Number(r.bsale_variant_id)
          const curr = cogsByVariant.get(vid) ?? { cogsNet: 0, docCount: 0 }
          curr.cogsNet += Number(r.total_cost ?? 0)
          cogsByVariant.set(vid, curr)
          let docSet = docsPerVariant.get(vid)
          if (!docSet) {
            docSet = new Set<number>()
            docsPerVariant.set(vid, docSet)
          }
          docSet.add(Number(r.bsale_document_id))
        }
      }
      for (const [vid, docSet] of docsPerVariant.entries()) {
        const curr = cogsByVariant.get(vid)
        if (curr) curr.docCount = docSet.size
      }
    }
  }

  if (eligibleNcDocs.size > 0) {
    const ncList = [...eligibleNcDocs]
    const resolvedNc = new Map<number, number>()
    for (const ncChunk of chunkArray(ncList, 250)) {
      const { data, error } = await integQuery('bsale_credit_note_cogs_resolutions')
        .select('bsale_credit_note_id,reversal_cogs,resolution_status')
        .eq('company_id', companyId)
        .in('bsale_credit_note_id', ncChunk)
        .in('resolution_status', [
          'RESOLVED_PHYSICAL_RETURN',
          'RESOLVED_PRICE_ADJUSTMENT',
          'RESOLVED_NO_STOCK_REENTRY',
          'RESOLVED_MIXED',
        ])
      if (error) throw error
      for (const r of (data ?? []) as Array<{
        bsale_credit_note_id: number
        reversal_cogs: number | string
      }>) {
        resolvedNc.set(Number(r.bsale_credit_note_id), Number(r.reversal_cogs ?? 0))
      }
    }

    if (resolvedNc.size > 0) {
      const totalNcNet = new Map<number, number>()
      for (const ncChunk of chunkArray([...resolvedNc.keys()], 200)) {
        const rows = await fetchAll<{ bsale_document_id: number; net_amount: number | string | null }>(
          integQuery('bsale_document_details')
            .select('bsale_document_id,net_amount')
            .eq('company_id', companyId)
            .in('bsale_document_id', ncChunk)
        )
        for (const r of rows) {
          const id = Number(r.bsale_document_id)
          totalNcNet.set(id, (totalNcNet.get(id) ?? 0) + Number(r.net_amount ?? 0))
        }
      }

      const skuNcNet = new Map<string, number>()
      for (const { row, sku } of detailById.values()) {
        const id = Number(row.bsale_document_id)
        if (!resolvedNc.has(id)) continue
        const key = `${sku}|${id}`
        skuNcNet.set(key, (skuNcNet.get(key) ?? 0) + Number(row.net_amount ?? 0))
      }
      for (const [key, part] of skuNcNet.entries()) {
        const [sku, idStr] = key.split('|')
        const id = Number(idStr)
        const total = totalNcNet.get(id) ?? 0
        const rev = resolvedNc.get(id) ?? 0
        const share = total > 0 ? Math.min(1, Math.max(0, part / total)) : 0
        const curr = ncCogsBySku.get(sku) ?? { reversalCogs: 0, resolvedCount: 0 }
        curr.reversalCogs += rev * share
        curr.resolvedCount += 1
        ncCogsBySku.set(sku, curr)
      }
    }
  }

  const items: ProductRankingItem[] = [...productMap.entries()].map(([sku, meta]) => {
    const s = salesBySku.get(sku)
    const c = meta.variantId !== null ? cogsByVariant.get(meta.variantId) : undefined
    const ncC = ncCogsBySku.get(sku)
    const stk = meta.variantId !== null ? stockByVariant.get(meta.variantId) : undefined
    const covDays = meta.variantId !== null ? coverageByVariant.get(meta.variantId) ?? 0 : 0
    const brkDays = meta.variantId !== null ? breakDaysByVariant.get(meta.variantId) ?? 0 : 0
    const brkTypes = meta.variantId !== null ? [...(breakTypesByVariant.get(meta.variantId) ?? [])] : []

    const salesNet = s && s.count > 0 ? Math.round(s.salesNet * 100) / 100 : null
    const hasObservedCogs = Boolean((c && c.docCount > 0) || (ncC && ncC.resolvedCount > 0))
    const cogsNet = hasObservedCogs
      ? Math.round(((c?.cogsNet ?? 0) - (ncC?.reversalCogs ?? 0)) * 100) / 100
      : null
    const profitNet =
      salesNet !== null && cogsNet !== null ? Math.round((salesNet - cogsNet) * 100) / 100 : null
    const marginPct =
      profitNet !== null && salesNet !== null && salesNet > 0
        ? Math.round((profitNet / salesNet) * 1000) / 10
        : null
    const cogsComplete =
      (s?.grossDocs.size ?? 0) <= (c?.docCount ?? 0) &&
      (s?.ncDocs.size ?? 0) <= (ncC?.resolvedCount ?? 0)

    return {
      sku,
      description: meta.description,
      variantId: meta.variantId,
      unitsSold: s && s.count > 0 ? Math.round(s.unitsSold * 100) / 100 : null,
      unitsUncertain: s?.unitsUncertain ?? false,
      salesNet,
      cogsNet,
      profitNet,
      marginPct,
      cogsComplete,
      stockAvailable: stk && !stk.hasNull ? Math.round(stk.total * 100) / 100 : null,
      stockoutDays: brkDays > 0 ? brkDays : covDays > 0 ? 0 : null,
      ...(brkTypes.length > 0 ? { stockoutBreakTypes: brkTypes } : {}),
    }
  })

  return items.sort((a, b) => {
    if (a.salesNet === null && b.salesNet === null) return a.sku.localeCompare(b.sku, 'es')
    if (a.salesNet === null) return 1
    if (b.salesNet === null) return -1
    if (b.salesNet !== a.salesNet) return b.salesNet - a.salesNet
    return a.sku.localeCompare(b.sku, 'es')
  })
}
