'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { adqQuery, fetchAll, integQuery } from '@/app/actions/comercial/analysis/utils'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import {
  aggregateZonedSupplierSales,
  type SalesDetailInput,
  type SalesDocumentInput,
  type SupplierProductInput,
  type ZonedSupplierSalesResult,
} from '@/modules/proveedores/lib/territorial-sales'

export type GetSupplierZonedSalesResponse =
  | { ok: true; data: ZonedSupplierSalesResult }
  | { ok: false; error: string; code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'INVALID_INPUT' | 'INTERNAL' }

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

type RawDocumentRow = {
  bsale_id: number
  document_type_id: number
  state: number | null
  client_id: number | null
  raw_json?: { municipality?: string | null } | null
}

type RawClientRow = {
  bsale_client_id: number
  code: string | null
  code_clean: string | null
  commune: string | null
  district: string | null
}

export async function getSupplierZonedSales(params: {
  supplierId: string
  dateFrom: string
  dateTo: string
}): Promise<GetSupplierZonedSalesResponse> {
  const supplierId = params.supplierId?.trim()
  const dateFrom = params.dateFrom?.trim()
  const dateTo = params.dateTo?.trim()

  if (!supplierId || !dateFrom || !dateTo) {
    return { ok: false, error: 'Debe seleccionar un proveedor y un período válido.', code: 'INVALID_INPUT' }
  }

  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()

  if (authError || !user) {
    return { ok: false, error: 'Sesión no autenticada.', code: 'UNAUTHORIZED' }
  }

  const admin = createAdminClient()
  const { data: permissionsData } = await admin.rpc('get_user_permissions', { p_user_id: user.id })
  const permissionCodes = new Set(
    ((permissionsData ?? []) as { permission_code: string }[]).map((p) => p.permission_code)
  )

  const isAdmin = permissionCodes.has('system.admin')
  const canViewSuppliers = isAdmin || permissionCodes.has('adquisiciones.suppliers.view')
  const canViewSales =
    isAdmin ||
    permissionCodes.has('module.analisis-comercial.view') ||
    permissionCodes.has('module.comercial.view')

  if (!canViewSuppliers || !canViewSales) {
    return {
      ok: false,
      error: 'Permisos comerciales insuficientes para consultar ventas zonificadas.',
      code: 'FORBIDDEN',
    }
  }

  const companyId = await getActiveCompanyId(user)
  if (!companyId) {
    return { ok: false, error: 'No hay empresa activa seleccionada.', code: 'FORBIDDEN' }
  }

  try {
    // 1. Verificar proveedor en la empresa activa y obtener pseudoproveedores hijos activos
    const { data: supplier, error: supplierError } = await adqQuery('suppliers')
      .select('id, business_name')
      .eq('company_id', companyId)
      .eq('id', supplierId)
      .maybeSingle()

    if (supplierError) throw supplierError
    if (!supplier) {
      return { ok: false, error: 'Proveedor no encontrado en la empresa activa.', code: 'NOT_FOUND' }
    }

    const { data: children } = await adqQuery('suppliers')
      .select('id')
      .eq('company_id', companyId)
      .eq('parent_supplier_id', supplierId)
      .eq('is_active', true)

    const childIds = [
      supplierId,
      ...((children ?? []) as { id: string }[]).map((c) => c.id),
    ]

    // 2. Obtener SKUs únicos mapeados al proveedor (evita duplicidades multiproveedor)
    const { data: mappings, error: mappingsError } = await adqQuery('product_supplier_mappings')
      .select('sku')
      .eq('company_id', companyId)
      .in('supplier_id', childIds)
      .eq('is_active', true)

    if (mappingsError) throw mappingsError

    const skus = Array.from(
      new Set(
        ((mappings ?? []) as { sku: string | null }[])
          .map((m) => m.sku?.trim() ?? '')
          .filter(Boolean)
      )
    )

    if (skus.length === 0) {
      return {
        ok: true,
        data: aggregateZonedSupplierSales({
          products: [],
          documents: [],
          details: [],
        }),
      }
    }

    // 3. Cargar catálogo de productos del proveedor en lotes
    const products: SupplierProductInput[] = []
    for (const skuChunk of chunkArray(skus, 150)) {
      const { data: prodRows, error: prodError } = await adqQuery('products')
        .select('sku, description, bsale_variant_id')
        .eq('company_id', companyId)
        .in('sku', skuChunk)

      if (prodError) throw prodError
      products.push(...((prodRows ?? []) as SupplierProductInput[]))
    }

    // 4. Cargar documentos formales de venta (Factura=5, NC=2) vigentes (state=0) del período
    const rawDocs = await fetchAll<RawDocumentRow>(
      integQuery('bsale_documents')
        .select('bsale_id, document_type_id, state, client_id, raw_json')
        .eq('company_id', companyId)
        .eq('state', 0)
        .in('document_type_id', [2, 5])
        .gte('emission_date', dateFrom)
        .lte('emission_date', dateTo)
        .order('bsale_id')
    )

    if (rawDocs.length === 0) {
      return {
        ok: true,
        data: aggregateZonedSupplierSales({
          products,
          documents: [],
          details: [],
        }),
      }
    }

    // 5. Excluir Notas de Crédito que referencian documentos excluidos (boleta=1, guía=7, nota venta=23)
    const ncIds = rawDocs
      .filter((d) => Number(d.document_type_id) === 2)
      .map((d) => Number(d.bsale_id))
    const excludedNcIds = new Set<number>()
    const ncRefs: { bsale_document_id: number; referenced_document_id: number; reference_code: string | null }[] = []

    if (ncIds.length > 0) {
      for (const ncChunk of chunkArray(ncIds, 150)) {
        const { data: refs } = await integQuery('bsale_document_references')
          .select('bsale_document_id, referenced_document_id, reference_code')
          .eq('company_id', companyId)
          .in('bsale_document_id', ncChunk)
        ncRefs.push(...((refs ?? []) as { bsale_document_id: number; referenced_document_id: number; reference_code: string | null }[]))
      }

      if (ncRefs.length > 0) {
        const refDocIds = Array.from(new Set(ncRefs.map((r) => Number(r.referenced_document_id)).filter(Boolean)))
        const refTypeMap = new Map<number, number>()
        for (const refChunk of chunkArray(refDocIds, 150)) {
          const { data: refDocs } = await integQuery('bsale_documents')
            .select('bsale_id, document_type_id')
            .eq('company_id', companyId)
            .in('bsale_id', refChunk)
          for (const rd of (refDocs ?? []) as { bsale_id: number; document_type_id: number }[]) {
            refTypeMap.set(Number(rd.bsale_id), Number(rd.document_type_id))
          }
        }
        const excludedTypes = new Set([1, 7, 23])
        for (const ref of ncRefs) {
          const refType = refTypeMap.get(Number(ref.referenced_document_id))
          if (refType && excludedTypes.has(refType)) {
            excludedNcIds.add(Number(ref.bsale_document_id))
          }
        }
      }
    }

    // 6. Cargar clientes en lotes para obtener comuna y RUT
    const clientIds = Array.from(
      new Set(
        rawDocs
          .map((d) => Number(d.client_id ?? 0))
          .filter((id) => Number.isFinite(id) && id > 0)
      )
    )
    const clientById = new Map<number, RawClientRow>()
    for (const clientChunk of chunkArray(clientIds, 200)) {
      const { data: clientRows, error: clientError } = await integQuery('bsale_clients')
        .select('bsale_client_id, code, code_clean, commune, district')
        .eq('company_id', companyId)
        .in('bsale_client_id', clientChunk)
      if (clientError) throw clientError
      for (const client of (clientRows ?? []) as RawClientRow[]) {
        clientById.set(Number(client.bsale_client_id), client)
      }
    }

    const referenceCodeByNc = new Map(ncRefs.map((ref) => [Number(ref.bsale_document_id), ref.reference_code]))

    // 7. Cargar detalles de documentos en lotes agrupados (sin N+1)
    const validDocIds = rawDocs
      .filter((d) => !(Number(d.document_type_id) === 2 && excludedNcIds.has(Number(d.bsale_id))))
      .map((d) => Number(d.bsale_id))

    const details: SalesDetailInput[] = []
    for (const docChunk of chunkArray(validDocIds, 150)) {
      const chunkDetails = await fetchAll<SalesDetailInput>(
        integQuery('bsale_document_details')
          .select('bsale_document_id, variant_code, variant_id, quantity, net_amount')
          .eq('company_id', companyId)
          .in('bsale_document_id', docChunk)
          .order('bsale_document_id')
      )
      details.push(...chunkDetails)
    }

    const documents: SalesDocumentInput[] = rawDocs.map((doc) => {
      const client = doc.client_id ? clientById.get(Number(doc.client_id)) : undefined
      const commune =
        client?.commune?.trim() ||
        client?.district?.trim() ||
        doc.raw_json?.municipality?.trim() ||
        null

      return {
        bsale_id: Number(doc.bsale_id),
        document_type_id: Number(doc.document_type_id),
        state: doc.state,
        client_id: doc.client_id,
        client_rut: client?.code ?? client?.code_clean ?? null,
        commune,
        credit_note_reference_code: doc.document_type_id === 2
          ? referenceCodeByNc.get(Number(doc.bsale_id)) ?? null
          : null,
      }
    })

    const result = aggregateZonedSupplierSales({
      products,
      documents,
      details,
      excludedNcIds,
    })

    return { ok: true, data: result }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error al consultar ventas zonificadas.'
    return { ok: false, error: message, code: 'INTERNAL' }
  }
}
