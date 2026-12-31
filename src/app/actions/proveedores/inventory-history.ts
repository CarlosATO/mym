'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery } from '@/app/actions/comercial/analysis/utils'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { canViewHistoricalPurchases } from '@/modules/proveedores/lib/historical-purchases'
import {
  getInventoryDailyRange,
  validateProviderRange,
} from '@/modules/proveedores/lib/purchases-sales-series'
import type { InventoryHistoryResult } from '@/modules/proveedores/lib/inventory-history'

export async function getInventoryHistory(params: {
  supplierId: string
  sku: string
  from: string
  to: string
}): Promise<{ ok: true; data: InventoryHistoryResult } | { ok: false; error: string }> {
  const { supplierId, sku } = params
  const from = params.from?.trim() ?? ''
  const to = params.to?.trim() ?? ''
  const validation = validateProviderRange(from, to)
  if (!supplierId?.trim() || !sku?.trim()) {
    return { ok: false, error: 'Parámetros de inventario inválidos.' }
  }
  if (!validation.ok) {
    return { ok: false, error: validation.error }
  }
  const effectiveRange = getInventoryDailyRange(from, to)
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { ok: false, error: 'Sesión no autenticada.' }
  const admin = createAdminClient()
  const { data: permissions, error: permissionError } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  if (permissionError) return { ok: false, error: 'No se pudieron verificar los permisos.' }
  if (!canViewHistoricalPurchases(((permissions ?? []) as { permission_code: string }[]).map(p => p.permission_code))) {
    return { ok: false, error: 'Permisos insuficientes para consultar inventario histórico.' }
  }
  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { ok: false, error: 'No hay empresa activa seleccionada.' }

  try {
    const [
      { data: supplier, error: supplierError },
      { data: childSuppliers, error: childError },
      { data: productData, error: productError },
    ] = await Promise.all([
      adqQuery('suppliers').select('id').eq('company_id', companyId).eq('id', supplierId).maybeSingle(),
      adqQuery('suppliers').select('id').eq('company_id', companyId).eq('parent_supplier_id', supplierId).eq('is_active', true),
      adqQuery('products').select('sku,bsale_variant_id').eq('company_id', companyId).eq('sku', sku.trim()).maybeSingle(),
    ])
    if (supplierError) throw supplierError
    if (childError) throw childError
    if (productError) throw productError
    if (!supplier) return { ok: false, error: 'Proveedor no encontrado.' }
    const supplierIds = [supplierId, ...(childSuppliers ?? []).map((row: { id: string }) => row.id)]

    const product = productData as { sku: string; bsale_variant_id: number | null } | null
    if (!product?.bsale_variant_id) return { ok: false, error: 'SKU sin variante Bsale.' }
    const { data: mapping, error: mappingError } = await adqQuery('product_supplier_mappings')
      .select('sku').eq('company_id', companyId).in('supplier_id', supplierIds)
      .eq('sku', sku.trim()).eq('is_active', true).maybeSingle()
    if (mappingError) throw mappingError
    if (!mapping) return { ok: false, error: 'SKU no asociado al proveedor.' }

    const { data, error } = await admin.schema('public').rpc('proveedores_stock_inventory_series_v1', {
      p_company_id: companyId,
      p_office_id: 1,
      p_variant_id: Number(product.bsale_variant_id),
      p_from: effectiveRange.from,
      p_to: effectiveRange.to,
    })
    if (error) throw error
    if (!data || typeof data !== 'object') throw new Error('Respuesta inválida')
    return { ok: true, data: data as InventoryHistoryResult }
  } catch (error) {
    console.error('getInventoryHistory', error)
    return { ok: false, error: 'No se pudo cargar el histórico de inventario.' }
  }
}
