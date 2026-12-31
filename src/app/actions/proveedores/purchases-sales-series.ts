'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery, fetchAll, integQuery } from '@/app/actions/comercial/analysis/utils'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { canViewHistoricalPurchases, type PurchaseDocument } from '@/modules/proveedores/lib/historical-purchases'
import {
  buildMonthWindows,
  buildQuarterWindows,
  mergeStockoutIntervals,
  validateProviderRange,
  type MonthlyPurchasesSalesPoint,
  type PurchasesSalesSeriesResult,
  type RawStockoutIntervalInput,
  type StockoutBand,
} from '@/modules/proveedores/lib/purchases-sales-series'
import { normalizeRut } from '@/modules/proveedores/lib/territorial-sales'

const CAYLO_COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'
const BLOCKED_SII_STATUS = new Set(['RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO'])
// Registro de prueba confirmado (SKU 11 'Prueba 2', sin espejo Bsale ni movimientos)
const CONFIRMED_TEST_PRODUCT_IDS = new Set(['b63ed5b6-2cd5-48f2-b9bc-746962e2484a'])

const canonicalRut = (value: unknown) =>
  normalizeRut(value)?.replace(/^0+(?=\d)/, '') ?? null

function chunkArray<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size))
  }
  return result
}

type RpcSeriesRow = {
  month_key: string
  purchases_net: number | string | null
  purchases_doc_count: number | null
  purchases_source_covered: boolean | null
  sales_net: number | string | null
  sales_movement_count: number | null
  cogs_net: number | string | null
  gross_doc_count: number | null
  cogs_doc_count: number | null
  nc_doc_count: number | null
  nc_cogs_resolved_count: number | null
}

function buildProfitNote(args: {
  salesNet: number | null
  profitNet: number | null
  grossDocCount: number
  cogsDocCount: number
  ncDocCount: number
  ncResolvedCount: number
}): string | null {
  if (args.salesNet === null) return 'Sin ventas observadas'
  if (args.profitNet === null) return 'Sin costo de ventas (COGS) observado'
  const grossPartial = args.cogsDocCount < args.grossDocCount
  const ncPartial = args.ncResolvedCount < args.ncDocCount
  if (grossPartial || ncPartial) {
    return `Utilidad parcial (COGS: ${args.cogsDocCount}/${args.grossDocCount} ventas, ${args.ncResolvedCount}/${args.ncDocCount} NC)`
  }
  return null
}

type RawPurchaseRow = PurchaseDocument & {
  bsale_document_id: number
  emission_date: string
}

type RawProductRow = {
  id: string
  sku: string
  bsale_variant_id: number | null
}

type RawDetailRow = {
  bsale_id: number
  bsale_document_id: number
  variant_code: string | null
  variant_id: number | null
  net_amount: number | string | null
}

type RawDocRow = {
  bsale_id: number
  document_type_id: number
  emission_date: string
  client_id: number | null
}

type RawRefRow = {
  bsale_id: number
  bsale_document_id: number
  referenced_document_id: number | null
}

type RawClientRow = {
  bsale_client_id: number
  code: string | null
  code_clean: string | null
}

export type GetPurchasesSalesSeriesResponse =
  | { ok: true; data: PurchasesSalesSeriesResult; source: 'rpc' | 'fallback' }
  | { ok: false; error: string }

function isMissingRpcError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    Boolean(error.message?.includes('proveedores_purchases_sales_series_v1')) ||
    Boolean(error.message?.includes('proveedores_sku_series_v1'))
  )
}

export async function getPurchasesSalesSeries(params: {
  supplierId: string
  from: string
  to: string
  sku?: string
}): Promise<GetPurchasesSalesSeriesResponse> {
  const supplierId = params.supplierId?.trim()
  const from = params.from?.trim() ?? ''
  const to = params.to?.trim() ?? ''
  const selectedSku = params.sku?.trim() || null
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
      error: 'Permisos insuficientes para consultar compras y ventas de proveedores.',
    }
  }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) {
    return { ok: false, error: 'No hay empresa activa seleccionada.' }
  }

  try {
    const [{ data: rawSupplier, error: supplierError }, { data: company, error: companyError }] =
      await Promise.all([
        adqQuery('suppliers')
          .select('id,rut,rut_normalized')
          .eq('company_id', companyId)
          .eq('id', supplierId)
          .maybeSingle(),
        admin.schema('core').from('companies').select('rut').eq('id', companyId).maybeSingle(),
      ])

    if (supplierError) throw supplierError
    if (companyError) throw companyError

    const supplier = rawSupplier as { rut: string | null; rut_normalized: string | null } | null
    if (!supplier) {
      return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }
    }

    const supplierRutRaw = (supplier.rut_normalized || supplier.rut || '')
      .replace(/[^0-9kK]/g, '')
      .toUpperCase()
      .replace(/^0+(?=\d)/, '')
    const hasValidSupplierRut = /^\d{6,8}[0-9K]$/.test(supplierRutRaw)
    const supplierRut = hasValidSupplierRut ? supplierRutRaw : null

    const internalRuts = new Set(
      ['76717676-7', canonicalRut((company as { rut?: string | null } | null)?.rut)].filter(
        Boolean
      )
    )
    const internalRutList = [...internalRuts].filter((value): value is string => Boolean(value))

    const rangeWindow = buildMonthWindows(from, to)
    const isCaylo = companyId === CAYLO_COMPANY_ID

    // 1. Si no hay SKU específico, intentar vía RPC consolidada de proveedor
    if (!selectedSku) {
      const [{ data: rpcRows, error: rpcError }, stockoutResult] = await Promise.all([
        admin
          .schema('public')
          .rpc('proveedores_purchases_sales_series_v1', {
            p_company_id: companyId,
            p_supplier_id: supplierId,
            p_from: rangeWindow.from,
            p_to: rangeWindow.to,
            p_supplier_rut: supplierRut,
            p_internal_ruts: internalRutList,
          }),
        fetchSupplierStockoutBands({
          companyId,
          supplierId,
          from: rangeWindow.from,
          to: rangeWindow.to,
        }),
      ])

      if (!rpcError && Array.isArray(rpcRows)) {
        const byMonth = new Map<string, RpcSeriesRow>()
        for (const row of rpcRows as RpcSeriesRow[]) {
          byMonth.set(row.month_key, row)
        }

        const months: MonthlyPurchasesSalesPoint[] = rangeWindow.months.map((m) => {
          const row = byMonth.get(m.monthKey)
          const purchasesDocCount = Number(row?.purchases_doc_count ?? 0)
          const purchasesCovered = Boolean(row?.purchases_source_covered)
          const salesMovementCount = Number(row?.sales_movement_count ?? 0)

          const purchasesBeforeSource = m.to < '2026-01-01'
          const purchasesNet =
            !isCaylo || !supplierRut || purchasesBeforeSource
              ? null
              : purchasesDocCount > 0
                ? Number(row?.purchases_net ?? 0)
                : purchasesCovered
                  ? 0
                  : null

          const purchasesNote = !isCaylo
            ? 'Fuente tributaria no disponible para esta empresa'
            : !supplierRut
              ? 'Proveedor sin RUT verificable'
              : purchasesBeforeSource
                ? 'Fuente tributaria disponible desde 2026'
                : purchasesDocCount > 0
                  ? null
                  : purchasesCovered
                    ? 'Sin compras registradas (período con cobertura SII)'
                    : 'Sin cobertura de espejo tributario SII en este mes'

          const salesNet = salesMovementCount === 0 ? null : Number(row?.sales_net ?? 0)
          const salesNote = salesMovementCount === 0 ? 'Sin movimientos comerciales observados' : null
          const grossDocCount = Number(row?.gross_doc_count ?? 0)
          const cogsDocCount = Number(row?.cogs_doc_count ?? 0)
          const ncDocCount = Number(row?.nc_doc_count ?? 0)
          const ncResolvedCount = Number(row?.nc_cogs_resolved_count ?? 0)
          const cogsNet = row?.cogs_net !== null && row?.cogs_net !== undefined ? Number(row.cogs_net) : null
          const profitNet =
            salesNet === null
              ? null
              : (cogsDocCount > 0 || ncResolvedCount > 0) && cogsNet !== null
                ? Math.round((salesNet - cogsNet) * 100) / 100
                : null
          const profitNote = buildProfitNote({
            salesNet,
            profitNet,
            grossDocCount,
            cogsDocCount,
            ncDocCount,
            ncResolvedCount,
          })

          return {
            ...m,
            purchasesNet,
            purchasesDocCount,
            purchasesNote,
            salesNet,
            salesMovementCount,
            salesNote,
            profitNet,
            profitNote,
          }
        })

        return {
          ok: true,
          source: 'rpc',
          data: buildSeriesResult({
            supplierId,
            cutoffDate,
            from: rangeWindow.from,
            to: rangeWindow.to,
            isCaylo,
            hasValidSupplierRut,
            selectedSku: null,
            months,
            stockoutBands: stockoutResult.bands,
            stockoutIntervals: stockoutResult.intervals,
          }),
        }
      }

      if (rpcError && !isMissingRpcError(rpcError)) {
        throw rpcError
      }
    }

    // 1b. Si hay SKU específico, intentar vía RPC especializada por SKU (1 round-trip)
    if (selectedSku) {
      const [{ data: skuRpcRows, error: skuRpcError }, stockoutResult] = await Promise.all([
        admin
          .schema('public')
          .rpc('proveedores_sku_series_v1', {
            p_company_id: companyId,
            p_supplier_id: supplierId,
            p_sku: selectedSku,
            p_from: rangeWindow.from,
            p_to: rangeWindow.to,
            p_internal_ruts: internalRutList,
          }),
        fetchSupplierStockoutBands({
          companyId,
          supplierId,
          from: rangeWindow.from,
          to: rangeWindow.to,
          onlySku: selectedSku,
        }),
      ])

      if (!skuRpcError && Array.isArray(skuRpcRows)) {
        const byMonth = new Map<string, RpcSeriesRow>()
        for (const row of skuRpcRows as RpcSeriesRow[]) {
          byMonth.set(row.month_key, row)
        }

        const months: MonthlyPurchasesSalesPoint[] = rangeWindow.months.map((m) => {
          const row = byMonth.get(m.monthKey)
          const salesMovementCount = Number(row?.sales_movement_count ?? 0)
          const salesNet = salesMovementCount === 0 ? null : Number(row?.sales_net ?? 0)
          const salesNote = salesMovementCount === 0 ? 'Sin movimientos comerciales observados' : null
          const grossDocCount = Number(row?.gross_doc_count ?? 0)
          const cogsDocCount = Number(row?.cogs_doc_count ?? 0)
          const ncDocCount = Number(row?.nc_doc_count ?? 0)
          const ncResolvedCount = Number(row?.nc_cogs_resolved_count ?? 0)
          const cogsNet = row?.cogs_net !== null && row?.cogs_net !== undefined ? Number(row.cogs_net) : null
          const profitNet =
            salesNet === null
              ? null
              : (cogsDocCount > 0 || ncResolvedCount > 0) && cogsNet !== null
                ? Math.round((salesNet - cogsNet) * 100) / 100
                : null
          const profitNote = buildProfitNote({
            salesNet,
            profitNet,
            grossDocCount,
            cogsDocCount,
            ncDocCount,
            ncResolvedCount,
          })

          return {
            ...m,
            purchasesNet: null,
            purchasesDocCount: 0,
            purchasesNote: 'Compras no disponibles por SKU (solo consolidadas por proveedor)',
            salesNet,
            salesMovementCount,
            salesNote,
            profitNet,
            profitNote,
          }
        })

        return {
          ok: true,
          source: 'rpc',
          data: buildSeriesResult({
            supplierId,
            cutoffDate,
            from: rangeWindow.from,
            to: rangeWindow.to,
            isCaylo,
            hasValidSupplierRut,
            selectedSku,
            months,
            stockoutBands: stockoutResult.bands,
            stockoutIntervals: stockoutResult.intervals,
          }),
        }
      }

      if (skuRpcError && !isMissingRpcError(skuRpcError)) {
        throw skuRpcError
      }
    }

    // 2. Consulta por SKU individual (fallback) o fallback acotado de proveedor
    const purchasesFrom = rangeWindow.from < '2026-01-01' ? '2026-01-01' : rangeWindow.from
    const canQueryPurchases = !selectedSku && isCaylo && Boolean(supplierRut) && purchasesFrom <= rangeWindow.to

    const [purchaseDocs, salesResult, stockoutResult] = await Promise.all([
      canQueryPurchases && supplierRut
        ? fetchAll<RawPurchaseRow>(
            integQuery('bsale_third_party_documents')
              .select(
                'bsale_document_id,emission_date,code_sii,document_folio,net_amount,exempt_amount,canceled,sii_status'
              )
              .eq('company_id', companyId)
              .eq('issuer_rut_normalized', supplierRut)
              .in('code_sii', ['33', '34', '61'])
              .gte('emission_date', purchasesFrom)
              .lte('emission_date', rangeWindow.to)
              .order('bsale_document_id')
          )
        : Promise.resolve([] as RawPurchaseRow[]),
      fetchConsolidatedSalesByMonth({
        companyId,
        supplierId,
        from: rangeWindow.from,
        to: rangeWindow.to,
        internalRuts: new Set(internalRutList),
        onlySku: selectedSku,
      }),
      fetchSupplierStockoutBands({
        companyId,
        supplierId,
        from: rangeWindow.from,
        to: rangeWindow.to,
        onlySku: selectedSku,
      }),
    ])

    // Deduplicación de compras por (code_sii, folio sin ceros a la izquierda)
    const uniquePurchases = new Map<string, { monthKey: string; cents: number }>()
    for (const doc of purchaseDocs) {
      const code = String(doc.code_sii).trim()
      if (
        !['33', '34', '61'].includes(code) ||
        Number(doc.canceled) !== 0 ||
        (doc.sii_status ?? []).some((st) => BLOCKED_SII_STATUS.has(st.trim().toUpperCase()))
      ) {
        continue
      }
      const net = Number(doc.net_amount ?? 0)
      const exempt = Number(doc.exempt_amount ?? 0)
      if (!Number.isFinite(net) || !Number.isFinite(exempt) || net < 0 || exempt < 0) continue
      const folio = String(doc.document_folio ?? '').trim().replace(/^0+(?=\d)/, '')
      if (!/^\d+$/.test(folio)) continue
      const dedupKey = `${code}:${folio}`
      const sign = code === '61' ? -1 : 1
      const cents = (Math.round(net * 100) + Math.round(exempt * 100)) * sign
      uniquePurchases.set(dedupKey, {
        monthKey: doc.emission_date.slice(0, 7),
        cents,
      })
    }

    const purchaseMonthAgg = new Map<string, { cents: number; count: number }>()
    for (const item of uniquePurchases.values()) {
      const curr = purchaseMonthAgg.get(item.monthKey) ?? { cents: 0, count: 0 }
      curr.cents += item.cents
      curr.count += 1
      purchaseMonthAgg.set(item.monthKey, curr)
    }

    // Verificar cobertura real del espejo SII en los meses >= 2026-01 con 0 documentos del proveedor
    const uncoveredZeroMonths =
      !selectedSku && isCaylo && supplierRut
        ? rangeWindow.months.filter(
            (m) => m.to >= '2026-01-01' && (purchaseMonthAgg.get(m.monthKey)?.count ?? 0) === 0
          )
        : []
    const companyCoveredMonths = new Set<string>()
    if (uncoveredZeroMonths.length > 0) {
      await Promise.all(
        uncoveredZeroMonths.map(async (m) => {
          const monthFrom = m.from < '2026-01-01' ? '2026-01-01' : m.from
          const { data } = await integQuery('bsale_third_party_documents')
            .select('bsale_document_id')
            .eq('company_id', companyId)
            .gte('emission_date', monthFrom)
            .lte('emission_date', m.to)
            .limit(1)
          if (Array.isArray(data) && data.length > 0) {
            companyCoveredMonths.add(m.monthKey)
          }
        })
      )
    }

    const months: MonthlyPurchasesSalesPoint[] = rangeWindow.months.map((m) => {
      const pAgg = purchaseMonthAgg.get(m.monthKey)
      const sAgg = salesResult.get(m.monthKey)
      const purchasesDocCount = pAgg?.count ?? 0
      const purchasesCovered = purchasesDocCount > 0 || companyCoveredMonths.has(m.monthKey)
      const salesMovementCount = sAgg?.count ?? 0
      const purchasesBeforeSource = m.to < '2026-01-01'

      const purchasesNet =
        selectedSku || !isCaylo || !supplierRut || purchasesBeforeSource
          ? null
          : purchasesDocCount > 0
            ? Math.round(pAgg?.cents ?? 0) / 100
            : purchasesCovered
              ? 0
              : null

      const purchasesNote = selectedSku
        ? 'Compras no disponibles por SKU (solo consolidadas por proveedor)'
        : !isCaylo
          ? 'Fuente tributaria no disponible para esta empresa'
          : !supplierRut
            ? 'Proveedor sin RUT verificable'
            : purchasesBeforeSource
              ? 'Fuente tributaria disponible desde 2026'
              : purchasesDocCount > 0
                ? null
                : purchasesCovered
                  ? 'Sin compras registradas (período con cobertura SII)'
                  : 'Sin cobertura de espejo tributario SII en este mes'

      const salesNet =
        salesMovementCount === 0 ? null : Math.round((sAgg?.net ?? 0) * 100) / 100
      const salesNote = salesMovementCount === 0 ? 'Sin movimientos comerciales observados' : null
      const cogsDocCount = sAgg?.cogsDocCount ?? 0
      const cogsNet = sAgg?.cogsNet ?? 0
      const profitNet =
        salesNet === null
          ? null
          : cogsDocCount > 0
            ? Math.round((salesNet - cogsNet) * 100) / 100
            : null
      const profitNote =
        salesNet === null
          ? 'Sin ventas observadas'
          : profitNet === null
            ? 'Sin costo de ventas (COGS) observado'
            : null

      return {
        ...m,
        purchasesNet,
        purchasesDocCount,
        purchasesNote,
        salesNet,
        salesMovementCount,
        salesNote,
        profitNet,
        profitNote,
      }
    })

    return {
      ok: true,
      source: 'fallback',
      data: buildSeriesResult({
        supplierId,
        cutoffDate,
        from: rangeWindow.from,
        to: rangeWindow.to,
        isCaylo,
        hasValidSupplierRut,
        selectedSku,
        months,
        stockoutBands: stockoutResult.bands,
        stockoutIntervals: stockoutResult.intervals,
      }),
    }
  } catch (error) {
    console.error('getPurchasesSalesSeries', error)
    return { ok: false, error: 'No se pudo cargar la serie mensual de compras y ventas.' }
  }
}

function buildSeriesResult(args: {
  supplierId: string
  cutoffDate: string
  from: string
  to: string
  isCaylo: boolean
  hasValidSupplierRut: boolean
  selectedSku: string | null
  months: MonthlyPurchasesSalesPoint[]
  stockoutBands: StockoutBand[]
  stockoutIntervals: RawStockoutIntervalInput[]
}): PurchasesSalesSeriesResult {
  const observedPurchases = args.months.filter((m) => m.purchasesNet !== null)
  const observedSales = args.months.filter((m) => m.salesNet !== null)
  const observedProfit = args.months.filter((m) => m.profitNet !== null)
  const stockoutTotalDays = args.stockoutBands.reduce((acc, band) => acc + band.durationDays, 0)

  return {
    supplierId: args.supplierId,
    cutoffDate: args.cutoffDate,
    from: args.from,
    to: args.to,
    purchasesSourceAvailable: !args.selectedSku && args.isCaylo && args.hasValidSupplierRut,
    purchasesSourceNote: args.selectedSku
      ? 'Compras no disponibles por SKU (espejo tributario SII solo consolida por proveedor).'
      : !args.isCaylo
        ? 'Fuente tributaria de compras disponible solo para Caylo.'
        : !args.hasValidSupplierRut
          ? 'El proveedor no tiene RUT verificable para conciliar compras.'
          : 'Espejo tributario SII (33, 34, -61), neto sin IVA desde 2026.',
    salesSourceAvailable: true,
    salesSourceNote:
      'Ventas netas sin IVA consolidadas empresa (documentos 1 y 5, menos NC tipo 2), excluyendo NC sobre guías (7, 23) y RUTs internos.',
    stockoutSourceNote:
      'Quiebres confirmados desde intervalos consolidados de inventario (bsale_stock_break_intervals_12m).',
    months: args.months,
    stockoutBands: args.stockoutBands,
    stockoutIntervals: args.stockoutIntervals,
    totals: {
      purchasesNet:
        observedPurchases.length > 0
          ? Math.round(
              observedPurchases.reduce((acc, m) => acc + (m.purchasesNet ?? 0), 0) * 100
            ) / 100
          : null,
      purchasesObservedMonths: observedPurchases.length,
      salesNet:
        observedSales.length > 0
          ? Math.round(observedSales.reduce((acc, m) => acc + (m.salesNet ?? 0), 0) * 100) /
            100
          : null,
      salesObservedMonths: observedSales.length,
      profitNet:
        observedProfit.length > 0
          ? Math.round(observedProfit.reduce((acc, m) => acc + (m.profitNet ?? 0), 0) * 100) /
            100
          : null,
      profitObservedMonths: observedProfit.length,
      stockoutEventsCount: args.stockoutBands.length,
      stockoutTotalDays,
    },
  }
}

type RawStockoutIntervalRow = {
  variant_id: number
  start_date: string
  end_date: string
  is_open: boolean | null
  break_type?: 'PHYSICAL' | 'COMMERCIAL' | 'BOTH' | null
}

async function fetchSupplierStockoutBands(params: {
  companyId: string
  supplierId: string
  from: string
  to: string
  onlySku?: string | null
}): Promise<{ bands: StockoutBand[]; intervals: RawStockoutIntervalInput[] }> {
  const { companyId, supplierId, from, to, onlySku } = params

  try {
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

    const mappings = await fetchAll<{ sku: string | null }>(adqQuery('product_supplier_mappings')
      .select('sku')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .in('supplier_id', supplierIds).order('sku').order('id'))

    const skus = [
      ...new Set(
        ((mappings ?? []) as { sku: string | null }[])
          .map((m) => m.sku?.trim() ?? '')
          .filter((sku) => Boolean(sku) && (!onlySku || sku === onlySku))
      ),
    ]
    if (skus.length === 0) return { bands: [], intervals: [] }

    const skuByVariant = new Map<number, string>()
    for (const skuChunk of chunkArray(skus, 250)) {
      const data = await fetchAll<RawProductRow>(adqQuery('products')
        .select('id,sku,bsale_variant_id')
        .eq('company_id', companyId)
        .in('sku', skuChunk).order('id'))
      for (const row of (data ?? []) as RawProductRow[]) {
        if (CONFIRMED_TEST_PRODUCT_IDS.has(row.id)) continue
        if (row.bsale_variant_id && Number.isFinite(row.bsale_variant_id)) {
          const variant = Number(row.bsale_variant_id)
          const previous = skuByVariant.get(variant)
          if (!previous || Buffer.compare(Buffer.from(row.sku), Buffer.from(previous)) > 0) skuByVariant.set(variant, row.sku)
        }
      }
    }

    const variantIds = [...skuByVariant.keys()]
    if (variantIds.length === 0) return { bands: [], intervals: [] }

    const rawIntervals: RawStockoutIntervalRow[] = []
    for (const variantChunk of chunkArray(variantIds, 200)) {
      let rows: RawStockoutIntervalRow[]
      try {
        rows = await fetchAll<RawStockoutIntervalRow>(integQuery('bsale_stock_break_intervals_12m')
          .select('variant_id,start_date,end_date,is_open,break_type')
          .eq('company_id', companyId)
          .in('variant_id', variantChunk)
          .lte('start_date', to)
          .gte('end_date', from)
          .order('start_date').order('variant_id'))
      } catch {
        rows = await fetchAll<RawStockoutIntervalRow>(integQuery('bsale_stock_break_intervals_12m')
          .select('variant_id,start_date,end_date,is_open')
          .eq('company_id', companyId)
          .in('variant_id', variantChunk)
          .lte('start_date', to)
          .gte('end_date', from)
          .order('start_date').order('variant_id'))
      }
      rawIntervals.push(...rows)
    }

    const intervals: RawStockoutIntervalInput[] = rawIntervals.map((row) => ({
      sku: skuByVariant.get(Number(row.variant_id)) ?? `var:${row.variant_id}`,
      startDate: row.start_date,
      endDate: row.end_date,
      isOpen: Boolean(row.is_open),
      ...(row.break_type ? { breakType: row.break_type } : {}),
    }))
    return {
      bands: mergeStockoutIntervals(
        intervals,
        from,
        to,
        true,
        buildQuarterWindows(from, to),
      ),
      intervals,
    }
  } catch (error) {
    console.warn('fetchSupplierStockoutBands: no se pudieron consultar intervalos de quiebre', error)
    return { bands: [], intervals: [] }
  }
}

async function fetchConsolidatedSalesByMonth(params: {
  companyId: string
  supplierId: string
  from: string
  to: string
  internalRuts: Set<string>
  onlySku?: string | null
}): Promise<Map<string, { net: number; count: number; cogsNet: number; cogsDocCount: number }>> {
  const { companyId, supplierId, from, to, internalRuts, onlySku } = params
  const byMonth = new Map<
    string,
    { net: number; count: number; cogsNet: number; cogsDocCount: number }
  >()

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
        .filter((sku) => Boolean(sku) && (!onlySku || sku === onlySku))
    ),
  ]
  if (skus.length === 0) return byMonth

  const productRows: RawProductRow[] = []
  for (const skuChunk of chunkArray(skus, 250)) {
    const { data, error } = await adqQuery('products')
      .select('id,sku,bsale_variant_id')
      .eq('company_id', companyId)
      .in('sku', skuChunk)
    if (error) throw error
    productRows.push(
      ...((data ?? []) as RawProductRow[]).filter((p) => !CONFIRMED_TEST_PRODUCT_IDS.has(p.id))
    )
  }

  const skuSet = new Set(skus)
  const variantIds = [
    ...new Set(
      productRows
        .map((p) => p.bsale_variant_id)
        .filter((id): id is number => id !== null && Number.isFinite(id))
    ),
  ]

  const detailById = new Map<number, RawDetailRow>()
  for (const skuChunk of chunkArray(skus, 200)) {
    const rows = await fetchAll<RawDetailRow>(
      integQuery('bsale_document_details')
        .select('bsale_id,bsale_document_id,variant_code,variant_id,net_amount')
        .eq('company_id', companyId)
        .in('variant_code', skuChunk)
        .order('bsale_id')
    )
    for (const row of rows) detailById.set(row.bsale_id, row)
  }

  for (const variantChunk of chunkArray(variantIds, 200)) {
    const rows = await fetchAll<RawDetailRow>(
      integQuery('bsale_document_details')
        .select('bsale_id,bsale_document_id,variant_code,variant_id,net_amount')
        .eq('company_id', companyId)
        .in('variant_id', variantChunk)
        .order('bsale_id')
    )
    for (const row of rows) {
      if (!row.variant_code || !skuSet.has(row.variant_code)) {
        detailById.set(row.bsale_id, row)
      }
    }
  }

  if (detailById.size === 0) return byMonth

  const docIds = [...new Set([...detailById.values()].map((d) => Number(d.bsale_document_id)))]
  const docMap = new Map<number, RawDocRow>()

  for (const docChunk of chunkArray(docIds, 250)) {
    const rows = await fetchAll<RawDocRow>(
      integQuery('bsale_documents')
        .select('bsale_id,document_type_id,emission_date,client_id')
        .eq('company_id', companyId)
        .eq('state', 0)
        .in('document_type_id', [1, 2, 5])
        .gte('emission_date', from)
        .lte('emission_date', to)
        .in('bsale_id', docChunk)
        .order('bsale_id')
    )
    for (const row of rows) docMap.set(Number(row.bsale_id), row)
  }

  if (docMap.size === 0) return byMonth

  const ncIds = [...docMap.values()]
    .filter((d) => d.document_type_id === 2)
    .map((d) => Number(d.bsale_id))
  const excludedNc = new Set<number>()

  if (ncIds.length > 0) {
    const refs: RawRefRow[] = []
    for (const ncChunk of chunkArray(ncIds, 250)) {
      const { data, error } = await integQuery('bsale_document_references')
        .select('bsale_id,bsale_document_id,referenced_document_id')
        .eq('company_id', companyId)
        .in('bsale_document_id', ncChunk)
      if (error) throw error
      refs.push(...((data ?? []) as RawRefRow[]))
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
      if (ref.referenced_document_id && excludedRefDocIds.has(Number(ref.referenced_document_id))) {
        excludedNc.add(Number(ref.bsale_document_id))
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
  const clientMap = new Map<number, RawClientRow>()
  for (const clientChunk of chunkArray(clientIds, 250)) {
    const { data, error } = await integQuery('bsale_clients')
      .select('bsale_client_id,code,code_clean')
      .eq('company_id', companyId)
      .in('bsale_client_id', clientChunk)
    if (error) throw error
    for (const c of (data ?? []) as RawClientRow[]) {
      clientMap.set(Number(c.bsale_client_id), c)
    }
  }

  const eligibleGrossDocs = new Map<number, string>()

  for (const detail of detailById.values()) {
    const doc = docMap.get(Number(detail.bsale_document_id))
    if (!doc) continue
    if (doc.document_type_id === 2 && excludedNc.has(Number(doc.bsale_id))) continue

    if (doc.client_id !== null) {
      const client = clientMap.get(Number(doc.client_id))
      const rut = canonicalRut(client?.code || client?.code_clean)
      if (rut && internalRuts.has(rut)) continue
    }

    const monthKey = doc.emission_date.slice(0, 7)
    if (doc.document_type_id === 1 || doc.document_type_id === 5) {
      eligibleGrossDocs.set(Number(doc.bsale_id), monthKey)
    }
    const sign = doc.document_type_id === 2 ? -1 : 1
    const net = Number(detail.net_amount ?? 0) * sign
    const curr = byMonth.get(monthKey) ?? { net: 0, count: 0, cogsNet: 0, cogsDocCount: 0 }
    curr.net += net
    curr.count += 1
    byMonth.set(monthKey, curr)
  }

  // Costo de ventas (COGS) observado por variante del proveedor para calcular utilidad real
  if (eligibleGrossDocs.size > 0 && variantIds.length > 0) {
    try {
      const grossDocIds = [...eligibleGrossDocs.keys()]
      const observedCostDocs = new Set<number>()
      for (const docChunk of chunkArray(grossDocIds, 250)) {
        const { data, error } = await integQuery('bsale_document_costs')
          .select('bsale_document_id')
          .eq('company_id', companyId)
          .in('bsale_document_id', docChunk)
          .in('status', ['OBSERVED', 'ZERO_WITH_EVIDENCE'])
        if (error) throw error
        for (const row of (data ?? []) as { bsale_document_id: number }[]) {
          observedCostDocs.add(Number(row.bsale_document_id))
        }
      }

      if (observedCostDocs.size > 0) {
        const variantSet = new Set(variantIds)
        const observedIds = [...observedCostDocs]
        const docCountedByMonth = new Map<string, Set<number>>()

        for (const docChunk of chunkArray(observedIds, 200)) {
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
          for (const row of rows) {
            if (!row.bsale_variant_id || !variantSet.has(Number(row.bsale_variant_id))) continue
            const docId = Number(row.bsale_document_id)
            const monthKey = eligibleGrossDocs.get(docId)
            if (!monthKey) continue
            const curr = byMonth.get(monthKey)
            if (!curr) continue
            curr.cogsNet += Number(row.total_cost ?? 0)
            let docSet = docCountedByMonth.get(monthKey)
            if (!docSet) {
              docSet = new Set<number>()
              docCountedByMonth.set(monthKey, docSet)
            }
            docSet.add(docId)
          }
        }

        for (const [monthKey, docSet] of docCountedByMonth.entries()) {
          const curr = byMonth.get(monthKey)
          if (curr) curr.cogsDocCount = docSet.size
        }
      }
    } catch (error) {
      console.warn('fetchConsolidatedSalesByMonth: no se pudo cargar COGS observado', error)
    }
  }

  return byMonth
}
