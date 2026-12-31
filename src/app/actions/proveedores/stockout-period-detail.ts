'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery } from '@/app/actions/comercial/analysis/utils'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { canViewHistoricalPurchases } from '@/modules/proveedores/lib/historical-purchases'
import { validateProviderRange } from '@/modules/proveedores/lib/purchases-sales-series'
import type { StockoutPeriodDetail } from '@/modules/proveedores/lib/stockout-period-detail'

export async function getStockoutPeriodDetail(params: {
  supplierId: string; from: string; to: string; sku?: string
  page?: number; search?: string; sort?: 'sku' | 'description'; direction?: 'asc' | 'desc'
}): Promise<{ ok: true; data: { items: StockoutPeriodDetail[]; total: number } } | { ok: false; error: string }> {
  const { supplierId } = params
  const from = params.from?.trim() ?? ''
  const to = params.to?.trim() ?? ''
  const page = params.page ?? 0
  const search = (params.search ?? '').trim()
  const rangeValidation = validateProviderRange(from, to)
  if (!supplierId?.trim() || !rangeValidation.ok ||
      !Number.isSafeInteger(page) || page < 0 || page > 100000 || search.length > 100 ||
      (params.sort !== undefined && !['sku', 'description'].includes(params.sort)) ||
      (params.direction !== undefined && !['asc', 'desc'].includes(params.direction))) {
    return {
      ok: false,
      error: !rangeValidation.ok && supplierId?.trim() ? rangeValidation.error : 'Proveedor o período inválido.',
    }
  }
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { ok: false, error: 'Sesión no autenticada.' }
  const admin = createAdminClient()
  const { data: permissions, error: permissionError } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  if (permissionError) return { ok: false, error: 'No se pudieron verificar los permisos.' }
  if (!canViewHistoricalPurchases(((permissions ?? []) as { permission_code: string }[]).map(p => p.permission_code))) {
    return { ok: false, error: 'Permisos insuficientes para consultar quiebres.' }
  }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { ok: false, error: 'No hay empresa activa seleccionada.' }
  try {
    const { data: supplier, error: supplierError } = await adqQuery('suppliers').select('id')
      .eq('company_id', companyId).eq('id', supplierId).maybeSingle()
    if (supplierError) throw supplierError
    if (!supplier) return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }
    let query = admin.schema('public').rpc('proveedores_stockout_period_detail_v1', {
      p_company_id: companyId, p_supplier_id: supplierId, p_from: from, p_to: to, p_sku: params.sku?.trim() || null,
    }, { count: 'exact' })
    if (search) {
      const escaped = search.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[%_*]/g, '\\$&')
      query = query.or(`sku.ilike."%${escaped}%",description.ilike."%${escaped}%"`)
    }
    const { data, error, count } = await query.order(params.sort ?? 'sku', { ascending: params.direction !== 'desc' })
      .order('sku', { ascending: true }).range(page * 50, page * 50 + 49)
    if (error) throw error
    if (!Array.isArray(data)) throw new Error('Respuesta inválida')
    if (count === null) return { ok: false, error: 'No se pudo verificar el total de resultados.' }
    return { ok: true, data: { items: data as StockoutPeriodDetail[], total: count } }
  } catch (error) {
    console.error('getStockoutPeriodDetail', error)
    return { ok: false, error: 'No se pudo cargar el detalle de quiebres.' }
  }
}
