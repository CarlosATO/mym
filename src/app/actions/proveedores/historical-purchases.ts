'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery, fetchAll, integQuery } from '@/app/actions/comercial/analysis/utils'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { validGrowthDate } from '@/modules/proveedores/lib/growth-territory'
import { aggregatePurchaseDocuments, canViewHistoricalPurchases, type HistoricalPurchases, type PurchaseDocument } from '@/modules/proveedores/lib/historical-purchases'
import { validateProviderRange } from '@/modules/proveedores/lib/purchases-sales-series'

const CAYLO_COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'

export async function getHistoricalPurchases(params: { supplierId: string; from: string; to: string }): Promise<{ ok: true; data: HistoricalPurchases } | { ok: false; error: string }> {
  const { supplierId } = params
  const from = params.from?.trim() ?? ''
  const to = params.to?.trim() ?? ''
  const validation = validateProviderRange(from, to)
  if (!supplierId) return { ok: false, error: 'Proveedor inválido.' }
  if (!validation.ok) return { ok: false, error: validation.error }
  const dateFrom = from < '2026-01-01' ? '2026-01-01' : from
  const dateTo = to
  if (!validGrowthDate(dateFrom) || !validGrowthDate(dateTo) || dateFrom > dateTo) return { ok: false, error: 'La fuente tributaria disponible comienza en 2026.' }
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { ok: false, error: 'Sesión no autenticada.' }
  const admin = createAdminClient()
  const { data: permissions, error: permissionError } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  if (permissionError) return { ok: false, error: 'No se pudieron verificar los permisos.' }
  const codes = ((permissions ?? []) as { permission_code: string }[]).map(row => row.permission_code)
  if (!canViewHistoricalPurchases(codes)) return { ok: false, error: 'Permisos insuficientes para consultar indicadores de proveedores.' }
  const companyId = await getActiveCompanyId(user)
  if (!companyId || companyId !== CAYLO_COMPANY_ID) return { ok: false, error: 'Fuente tributaria de compras no disponible para esta empresa.' }
  try {
    const { data: rawSupplier, error: supplierError } = await adqQuery('suppliers').select('id,rut,rut_normalized').eq('company_id', companyId).eq('id', supplierId).maybeSingle()
    if (supplierError) throw supplierError
    const supplier = rawSupplier as { rut: string | null; rut_normalized: string | null } | null
    if (!supplier) return { ok: false, error: 'Proveedor no encontrado en la empresa activa.' }
    const rut = (supplier.rut_normalized || supplier.rut || '').replace(/[^0-9kK]/g, '').toUpperCase().replace(/^0+(?=\d)/, '')
    if (!/^\d{6,8}[0-9K]$/.test(rut)) return { ok: false, error: 'El proveedor no tiene RUT verificable.' }
    // Se consulta únicamente el espejo tributario; órdenes y recepciones no se suman.
    const documents = await fetchAll<PurchaseDocument>(integQuery('bsale_third_party_documents').select('code_sii,document_folio,net_amount,exempt_amount,canceled,sii_status').eq('company_id', companyId).eq('issuer_rut_normalized', rut).in('code_sii', ['33', '34', '61']).gte('emission_date', dateFrom).lte('emission_date', dateTo).order('bsale_document_id'))
    const data = aggregatePurchaseDocuments(documents, dateFrom, dateTo)
    if (!data.documentCount) return { ok: false, error: 'Sin documentos tributarios observados para este período.' }
    return { ok: true, data }
  } catch (error) {
    console.error('getHistoricalPurchases', error)
    return { ok: false, error: 'No se pudo conciliar la fuente tributaria de compras.' }
  }
}
