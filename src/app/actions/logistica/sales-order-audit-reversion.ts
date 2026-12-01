'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getActiveCompanyId } from '@/app/actions/companies'
import { bsaleFetchAllForCompany, bsaleFetchResourceForCompany } from '@/lib/bsale/client'
import {
  runRevertAuditedSalesOrderToPending,
  type RevertAuditedSalesOrderInput,
  type RevertAuditedSalesOrderResult,
  type RevertAuditCardRecord,
  type RevertAuditInvoiceAttemptRecord,
} from '@/lib/logistica/sales-order-audit-reversion'

export async function revertAuditedSalesOrderToPending(
  input: RevertAuditedSalesOrderInput,
): Promise<RevertAuditedSalesOrderResult> {
  const supabase = await createClient()
  const admin = createAdminClient()

  const result = await runRevertAuditedSalesOrderToPending(input, {
    async getActorAndCompany() {
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser()

      if (authError || !user) {
        return { ok: false, code: 'UNAUTHORIZED', error: 'No autorizado.' }
      }

      const companyId = await getActiveCompanyId(user)
      if (!companyId) {
        return { ok: false, code: 'FORBIDDEN', error: 'No hay una empresa activa seleccionada.' }
      }

      const [isSuperRes, hasAccessRes] = await Promise.all([
        admin.schema('portal').rpc('is_super_usuario', { p_user_id: user.id }),
        admin.schema('core').rpc('has_company_access', { p_user_id: user.id, p_company_id: companyId }),
      ])

      return {
        ok: true,
        userId: user.id,
        companyId,
        isSuperUsuario: !isSuperRes.error && isSuperRes.data === true,
        hasCompanyAccess: !hasAccessRes.error && hasAccessRes.data === true,
      }
    },

    async getCardById(companyId, cardId) {
      const { data, error } = await admin
        .schema('logistica')
        .from('sales_order_preparation_cards')
        .select('id, company_id, status, closed_at, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio, canonical_bsale_token')
        .eq('company_id', companyId)
        .eq('id', cardId)
        .maybeSingle()

      if (error || !data) return null
      return data as RevertAuditCardRecord
    },

    async getCommercialVersionNvIds(companyId, cardId) {
      const { data, error } = await admin
        .schema('logistica')
        .from('sales_order_preparation_commercial_versions')
        .select('current_bsale_nv_id')
        .eq('company_id', companyId)
        .eq('card_id', cardId)

      if (error) throw new Error(error.message)
      return (data ?? [])
        .map(row => Number(row.current_bsale_nv_id))
        .filter(id => Number.isSafeInteger(id) && id > 0)
    },

    async getInvoiceLinksCount(companyId, nvIds) {
      if (nvIds.length === 0) return 0
      const { data: links, error: linksError } = await admin
        .schema('integraciones')
        .from('bsale_invoice_sales_order_links')
        .select('invoice_bsale_id')
        .eq('company_id', companyId)
        .in('sales_order_bsale_id', nvIds)

      if (linksError) throw new Error(linksError.message)
      const invoiceIds = Array.from(
        new Set((links ?? []).map(row => Number(row.invoice_bsale_id)).filter(id => Number.isSafeInteger(id) && id > 0)),
      )
      if (invoiceIds.length === 0) return 0

      const { count, error: docsError } = await admin
        .schema('integraciones')
        .from('bsale_documents')
        .select('bsale_id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('document_type_id', 5)
        .eq('state', 0)
        .in('bsale_id', invoiceIds)

      if (docsError) throw new Error(docsError.message)
      return count ?? 0
    },

    async getInvoiceAttempts(companyId, cardId, canonicalToken) {
      let query = admin
        .schema('logistica')
        .from('sales_order_invoice_attempts')
        .select('id, status, sales_id, bsale_invoice_id, bsale_invoice_number, confirmed_at, last_error')
        .eq('company_id', companyId)

      if (canonicalToken) {
        query = query.or(`card_id.eq.${cardId},canonical_bsale_token.eq.${canonicalToken}`)
      } else {
        query = query.eq('card_id', cardId)
      }

      const { data, error } = await query
      if (error) throw new Error(error.message)
      return (data ?? []) as RevertAuditInvoiceAttemptRecord[]
    },

    async fetchBsaleResource(companyId, path, params) {
      return bsaleFetchResourceForCompany({ companyId, path, params })
    },

    async fetchAllBsaleDocuments(companyId, path, params) {
      return bsaleFetchAllForCompany({ companyId, path, params })
    },

    async executeRevertRpc({ companyId, cardId, reason, operationId, actorId, bsaleVerification, regularizeAttemptIds }) {
      const { data, error } = await admin
        .schema('logistica')
        .rpc('revert_audited_sales_order_to_pending', {
          p_company_id: companyId,
          p_card_id: cardId,
          p_reason: reason,
          p_operation_id: operationId,
          p_actor_id: actorId,
          p_bsale_verification: bsaleVerification,
          p_regularize_attempt_ids: regularizeAttemptIds,
        })

      if (error) throw new Error(error.message)
      return (data ?? {}) as Record<string, unknown>
    },
  })

  if (result.ok && !result.idempotentReplay) {
    revalidatePath('/dashboard/logistica/preparacion-pedidos')
  }

  return result
}
