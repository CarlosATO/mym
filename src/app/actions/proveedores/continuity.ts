'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery, fetchAll, integQuery } from '@/app/actions/comercial/analysis/utils'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { aggregateSupplierContinuity, type SupplierContinuityResult } from '@/modules/proveedores/lib/supplier-continuity'

type Mapping = { sku: string | null }
type Product = { sku: string | null; description: string | null; bsale_variant_id: number | string | null }
type Stock = { variant_id: number | string | null; quantity_available: number | string | null; synced_at: string | null }

const chunks = <T,>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))

export async function getSupplierContinuity(params: {
  supplierId: string
  commercialSkus: string[]
}): Promise<{ ok: true; data: SupplierContinuityResult } | { ok: false; error: string }> {
  const supplierId = params.supplierId?.trim()
  const commercialSkus = [...new Set((params.commercialSkus ?? []).map((sku) => sku.trim()).filter(Boolean))]
  if (!supplierId) return { ok: false, error: 'Seleccione un proveedor.' }
  if (!commercialSkus.length) return { ok: true, data: aggregateSupplierContinuity([], []) }

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { ok: false, error: 'Sesión no autenticada.' }

  const admin = createAdminClient()
  const { data: permissions, error: permissionError } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  if (permissionError) return { ok: false, error: 'No se pudieron verificar los permisos.' }
  const codes = new Set(((permissions ?? []) as { permission_code: string }[]).map((permission) => permission.permission_code))
  const isAdmin = codes.has('system.admin')
  if (!(isAdmin || codes.has('adquisiciones.suppliers.view')) || !(isAdmin || codes.has('module.analisis-comercial.view') || codes.has('module.comercial.view'))) {
    return { ok: false, error: 'Permisos comerciales insuficientes.' }
  }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) return { ok: false, error: 'Seleccione una empresa activa.' }

  try {
    const { data: supplier, error: supplierError } = await adqQuery('suppliers')
      .select('id')
      .eq('company_id', companyId)
      .eq('id', supplierId)
      .maybeSingle()
    if (supplierError) throw supplierError
    if (!supplier) return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }

    const { data: children, error: childError } = await adqQuery('suppliers')
      .select('id')
      .eq('company_id', companyId)
      .eq('parent_supplier_id', supplierId)
      .eq('is_active', true)
    if (childError) throw childError
    const supplierIds = [supplierId, ...((children ?? []) as { id: string }[]).map((child) => child.id)]
    const mappings = await fetchAll<Mapping>(adqQuery('product_supplier_mappings')
      .select('sku')
      .eq('company_id', companyId)
      .in('supplier_id', supplierIds)
      .eq('is_active', true)
      .in('sku', commercialSkus))
    const mappedSkus = new Set(mappings.map((mapping) => mapping.sku?.trim()).filter((sku): sku is string => Boolean(sku)))
    const requestedProducts = commercialSkus.filter((sku) => mappedSkus.has(sku))
    if (!requestedProducts.length) return { ok: true, data: aggregateSupplierContinuity([], []) }

    const products: Product[] = []
    for (const batch of chunks(requestedProducts, 150)) {
      products.push(...await fetchAll<Product>(adqQuery('products')
        .select('sku,description,bsale_variant_id')
        .eq('company_id', companyId)
        .in('sku', batch)))
    }
    const variantIds = [...new Set(products.map((product) => Number(product.bsale_variant_id)).filter((variantId) => Number.isFinite(variantId) && variantId > 0))]
    const stockRows: Stock[] = []
    for (const batch of chunks(variantIds, 150)) {
      stockRows.push(...await fetchAll<Stock>(integQuery('bsale_stock_current')
        .select('variant_id,quantity_available,synced_at')
        .eq('company_id', companyId)
        .in('variant_id', batch)))
    }

    return {
      ok: true,
      data: aggregateSupplierContinuity(
        requestedProducts.map((sku) => {
          const product = products.find((candidate) => candidate.sku?.trim() === sku)
          return { sku, description: product?.description ?? null, variantId: product?.bsale_variant_id ?? null }
        }),
        stockRows.map((row) => ({ variantId: row.variant_id, quantityAvailable: row.quantity_available, syncedAt: row.synced_at })),
      ),
    }
  } catch (error) {
    console.error('getSupplierContinuity', error)
    return { ok: false, error: 'No se pudo consultar la continuidad de abastecimiento.' }
  }
}
