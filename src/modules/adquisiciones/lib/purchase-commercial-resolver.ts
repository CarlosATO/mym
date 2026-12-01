import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllPages } from '@/modules/adquisiciones/unidades-compra/catalog-data'
import { loadBsaleBrandSuppliers } from '@/modules/adquisiciones/lib/bsale-brand-suppliers'

type Supplier = { id: string; business_name: string; supplier_kind: string; parent_supplier_id: string | null; is_active: boolean; status: string }
type Product = { id: string; source: string | null; bsale_brand_id: number | null }
type Mapping = { id: string; supplier_id: string; purchase_unit: string | null; purchase_unit_factor: number }

export type PurchaseCommercialResult =
  | { success: true; real_supplier: { id: string; business_name: string }; bsale_supplier: { id: string; business_name: string } | null; mapping_id: string | null; purchase_unit: string | null; purchase_unit_factor: number; configuration_status: 'CONFIGURED' | 'PENDING' }
  | { success: false; code: 'PRODUCT_NOT_FOUND' | 'INVALID_SUPPLIER' | 'AMBIGUOUS_MAPPING' | 'INVALID_MAPPING'; message: string }

type Evidence = { product: Product | null; realSupplier: Supplier | null; brandSupplierId: string | null; brandSupplierName?: string | null; brandLinkCount: number; mappings: Mapping[]; suppliers: Supplier[] }

/** Bsale brand only authorizes legacy operative mappings with null parent_supplier_id. */
export function resolvePurchaseCommercialEvidence(e: Evidence): PurchaseCommercialResult {
  const fail = (code: Extract<PurchaseCommercialResult, { success: false }>['code'], message: string): PurchaseCommercialResult => ({ success: false, code, message })
  if (!e.product) return fail('PRODUCT_NOT_FOUND', 'Producto activo no encontrado en la empresa.')
  const real = e.realSupplier
  if (!real || real.supplier_kind !== 'REAL' || !real.is_active || real.status !== 'ACTIVE') return fail('INVALID_SUPPLIER', 'Proveedor real activo no encontrado en la empresa.')
  const suppliers = new Map(e.suppliers.map(s => [s.id, s]))
  if (e.mappings.some(m => !suppliers.has(m.supplier_id))) return fail('INVALID_MAPPING', 'El proveedor de un mapeo no pertenece a la empresa o no existe.')
  const brandMatches = e.product.source === 'BSALE' && e.brandLinkCount === 1 && e.brandSupplierId === real.id
  const candidates = e.mappings.filter(m => {
    const supplier = suppliers.get(m.supplier_id)!
    return supplier.id === real.id || (supplier.supplier_kind === 'BSALE_OPERATIVE' && (supplier.parent_supplier_id === real.id || (brandMatches && supplier.parent_supplier_id === null)))
  })
  if (candidates.length > 1) return fail('AMBIGUOUS_MAPPING', 'Existe más de un mapeo comercial para el producto y proveedor.')
  const mapping = candidates[0]
  if (mapping && (!Number.isInteger(mapping.purchase_unit_factor) || mapping.purchase_unit_factor < 1 || (!mapping.purchase_unit?.trim() && mapping.purchase_unit_factor !== 1))) return fail('INVALID_MAPPING', 'La configuración comercial del mapeo es inválida.')
  const unit = mapping?.purchase_unit?.trim() || null
  return { success: true, real_supplier: { id: real.id, business_name: real.business_name }, bsale_supplier: e.brandLinkCount === 1 && e.brandSupplierId && e.brandSupplierName ? { id: e.brandSupplierId, business_name: e.brandSupplierName } : null, mapping_id: mapping?.id ?? null, purchase_unit: unit, purchase_unit_factor: unit ? mapping!.purchase_unit_factor : 1, configuration_status: unit ? 'CONFIGURED' : 'PENDING' }
}

/** Read-only server-side helper. Caller must authorize the company and user. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolvePurchaseCommercial(db: SupabaseClient<any, 'public', 'adquisiciones'>, companyId: string, productId: string, realSupplierId: string): Promise<PurchaseCommercialResult> {
  const [productResult, realResult, mappings] = await Promise.all([
    db.from('products').select('id, source, bsale_brand_id').eq('company_id', companyId).eq('id', productId).eq('is_active', true).maybeSingle(),
    db.from('suppliers').select('id, business_name, supplier_kind, parent_supplier_id, is_active, status').eq('company_id', companyId).eq('id', realSupplierId).maybeSingle(),
    fetchAllPages((from, to) => db.from('product_supplier_mappings').select('id, supplier_id, purchase_unit, purchase_unit_factor', { count: 'exact' }).eq('company_id', companyId).eq('product_id', productId).eq('is_active', true).order('id').range(from, to)),
  ])
  if (productResult.error) throw productResult.error
  if (realResult.error) throw realResult.error
  const product = productResult.data as Product | null
  const ids = [...new Set(mappings.map(m => m.supplier_id as string))]
  const suppliers = ids.length ? await fetchAllPages((from, to) => db.from('suppliers').select('id, business_name, supplier_kind, parent_supplier_id, is_active, status', { count: 'exact' }).eq('company_id', companyId).in('id', ids).order('id').range(from, to)) as Supplier[] : []
  let brandSupplierId: string | null = null
  let brandSupplierName: string | null = null
  let brandLinkCount = 0
  if (product?.source === 'BSALE' && product.bsale_brand_id != null) {
    const brandId = Number(product.bsale_brand_id)
    const [links, brands] = await Promise.all([
      fetchAllPages((from, to) => db.schema('integraciones').from('bsale_brand_supplier_links').select('supplier_id', { count: 'exact' }).eq('company_id', companyId).eq('bsale_brand_id', brandId).order('supplier_id').range(from, to)),
      loadBsaleBrandSuppliers(db, companyId, [brandId]),
    ])
    brandLinkCount = links.length
    brandSupplierId = brands.get(brandId)?.id ?? null
    brandSupplierName = brands.get(brandId)?.business_name ?? null
  }
  return resolvePurchaseCommercialEvidence({ product, realSupplier: realResult.data as Supplier | null, brandSupplierId, brandSupplierName, brandLinkCount, mappings: mappings as Mapping[], suppliers })
}

function chunkIds<T>(items: T[], size = 500): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))
}

/** Read-only batch server-side helper. Caller must authorize the company and user. */
export async function resolvePurchaseCommercialBatch(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: SupabaseClient<any, 'public', 'adquisiciones'>,
  companyId: string,
  productIds: string[],
  realSupplierId: string,
): Promise<Record<string, PurchaseCommercialResult>> {
  const uniqueProductIds = Array.from(new Set(productIds.map(id => id.trim()).filter(Boolean)))
  if (uniqueProductIds.length === 0) return {}

  const productChunks = chunkIds(uniqueProductIds)
  const [realResult, productPages, mappingPages] = await Promise.all([
    realSupplierId
      ? db.from('suppliers').select('id, business_name, supplier_kind, parent_supplier_id, is_active, status').eq('company_id', companyId).eq('id', realSupplierId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    Promise.all(productChunks.map(chunk =>
      fetchAllPages((from, to) => db.from('products').select('id, source, bsale_brand_id', { count: 'exact' }).eq('company_id', companyId).eq('is_active', true).in('id', chunk).order('id').range(from, to)),
    )),
    Promise.all(productChunks.map(chunk =>
      fetchAllPages((from, to) => db.from('product_supplier_mappings').select('id, product_id, supplier_id, purchase_unit, purchase_unit_factor', { count: 'exact' }).eq('company_id', companyId).eq('is_active', true).in('product_id', chunk).order('id').range(from, to)),
    )),
  ])
  if (realResult.error) throw realResult.error

  const realSupplier = realResult.data as Supplier | null
  const products = productPages.flat() as Product[]
  const allMappings = mappingPages.flat() as Array<Mapping & { product_id: string | null }>

  const productById = new Map(products.map(product => [product.id, product]))
  const mappingsByProductId = new Map<string, Mapping[]>()
  for (const mapping of allMappings) {
    if (!mapping.product_id) continue
    const list = mappingsByProductId.get(mapping.product_id) ?? []
    list.push({ id: mapping.id, supplier_id: mapping.supplier_id, purchase_unit: mapping.purchase_unit, purchase_unit_factor: mapping.purchase_unit_factor })
    mappingsByProductId.set(mapping.product_id, list)
  }

  const supplierIds = Array.from(new Set(allMappings.map(m => m.supplier_id)))
  const brandIds = Array.from(new Set(products.filter(p => p.source === 'BSALE' && p.bsale_brand_id != null).map(p => Number(p.bsale_brand_id))))

  const [supplierPages, brandLinkPages, brands] = await Promise.all([
    supplierIds.length
      ? Promise.all(chunkIds(supplierIds).map(chunk =>
          fetchAllPages((from, to) => db.from('suppliers').select('id, business_name, supplier_kind, parent_supplier_id, is_active, status', { count: 'exact' }).eq('company_id', companyId).in('id', chunk).order('id').range(from, to)),
        ))
      : Promise.resolve([] as Supplier[][]),
    brandIds.length
      ? Promise.all(chunkIds(brandIds).map(chunk =>
          fetchAllPages((from, to) => db.schema('integraciones').from('bsale_brand_supplier_links').select('bsale_brand_id, supplier_id', { count: 'exact' }).eq('company_id', companyId).in('bsale_brand_id', chunk).order('bsale_brand_id').order('supplier_id').range(from, to)),
        ))
      : Promise.resolve([] as Array<{ bsale_brand_id: number; supplier_id: string }>[]),
    brandIds.length ? loadBsaleBrandSuppliers(db, companyId, brandIds) : Promise.resolve(new Map()),
  ])

  const suppliers = supplierPages.flat() as Supplier[]
  const brandLinkCountByBrandId = new Map<number, number>()
  for (const link of brandLinkPages.flat()) {
    const brandId = Number(link.bsale_brand_id)
    brandLinkCountByBrandId.set(brandId, (brandLinkCountByBrandId.get(brandId) ?? 0) + 1)
  }

  const results: Record<string, PurchaseCommercialResult> = {}
  for (const productId of uniqueProductIds) {
    const product = productById.get(productId) ?? null
    const brandId = product?.source === 'BSALE' && product.bsale_brand_id != null ? Number(product.bsale_brand_id) : null
    const brandSupplier = brandId !== null ? brands.get(brandId) ?? null : null
    const brandLinkCount = brandId !== null ? (brandLinkCountByBrandId.get(brandId) ?? 0) : 0
    results[productId] = resolvePurchaseCommercialEvidence({
      product,
      realSupplier,
      brandSupplierId: brandSupplier?.id ?? null,
      brandSupplierName: brandSupplier?.business_name ?? null,
      brandLinkCount,
      mappings: mappingsByProductId.get(productId) ?? [],
      suppliers,
    })
  }
  return results
}
