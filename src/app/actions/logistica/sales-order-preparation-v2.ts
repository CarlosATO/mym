'use server'

import { createHash } from 'node:crypto'
import { getActiveCompanyId } from '@/app/actions/companies'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import type { PreparationProfitabilitySummaryV1 } from '@/modules/logistica/preparacion-pedidos/preparation-profitability'
import type { InvoiceCommercialSelection } from '@/modules/logistica/preparacion-pedidos/invoice-commercial'
import type { InvoiceReviewSnapshot } from '@/modules/logistica/preparacion-pedidos/invoice-flow-ui'
import { emitSalesOrderInvoice } from './sales-order-invoice-attempts'
import {
  getCardClientCommercialStatusesBatch,
  getInvoiceDocumentPreviews,
  getInvoiceReviewPreviews,
  type InvoiceDocumentPreviewReadModel,
  type SalesOrderClientData,
  type SalesOrderPreparationItem,
} from './sales-order-preparation'
import {
  arePreparationV2ProductNamesCompatible,
  buildPreparationV2BsaleSnapshot,
  diffPreparationV2BsaleSnapshots,
  formatPreparationV2ProductName,
  isPreparationV2BsaleSnapshot,
  matchPreparationV2BsaleLinePairs,
  normalizePreparationV2BsaleLine,
  planPreparationV2BsaleLineSync,
  type PreparationV2BsaleChangeDiff,
  type PreparationV2BsaleRawDetail,
  type PreparationV2BsaleRawDocument,
  type PreparationV2BsaleSnapshot,
  type PreparationV2BsaleSnapshotLine,
} from '@/lib/logistica/preparation-v2-bsale-change'
import {
  PREPARATION_V2_MANUAL_INVOICED_BLOCK_MESSAGE,
  clearsPreparationV2BsaleStateOnTarget,
  getPreparationV2PersistedStatusForTarget,
} from '@/lib/logistica/preparation-v2-movement'
import type {
  SalesOrderAudit,
  SalesOrderAuditAttachment,
  SalesOrderAuditIncident,
  SalesOrderAuditLine,
} from './sales-order-audit'

// Estados con seguimiento de cambios Bsale (banderita roja).
// Sólo PENDING_ROUTE_PREP, INVOICED_READY_FOR_ROUTE, cerradas y canceladas
// limpian el estado V2.
const PREPARATION_V2_TRACKED_CHANGE_STATUSES = new Set([
  'IN_PREPARATION',
  'IN_AUDIT',
  'AUDITED',
  'READY_TO_INVOICE',
])

function isPreparationV2ChangeTrackedStatus(status: string): boolean {
  return PREPARATION_V2_TRACKED_CHANGE_STATUSES.has(status)
}

/**
 * Acceso a la versión paralela V2 de Preparación de Pedidos.
 *
 * Reglas propias de V2:
 * - Monoempresa: no se implementa aislamiento multiempresa.
 * - Habilita `logistica.preparation.manage` o el rol efectivo OPERADOR_BODEGA.
 *   No usa `module.logistica.view` como único criterio de autorización.
 * - OPERADOR_BODEGA ve precios: no se recortan columnas económicas.
 */
export type PreparationV2Access = {
  user: { id: string }
  companyId: string | null
  effectiveRole: string | null
  isOperatorBodega: boolean
  isSuperUsuario: boolean
  canManagePreparation: boolean
  canManageExclusions: boolean
  canViewExclusions: boolean
}

function puedeOperarPreparacionV2(
  access: Pick<PreparationV2Access, 'user' | 'isSuperUsuario'>,
  card: { locked_by_user_id: string | null },
): boolean {
  return card.locked_by_user_id === access.user.id
    || (access.isSuperUsuario && Boolean(card.locked_by_user_id))
}

export type SalesOrderPreparationCardV2 = {
  card_id: string
  company_id: string
  status: string
  priority: number
  assigned_user_id: string | null
  assigned_user_name: string | null
  locked_by_user_id: string | null
  locked_by_user_name: string | null
  locked_at: string | null
  route_date: string | null
  normalized_city: string | null
  nv_bsale_id: number
  nv_folio: string
  nv_emission_date: string | null
  nv_generation_date: string | null
  client_name: string | null
  client_commercial_status: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
  client_commercially_blocked: boolean | null
  client_commercial_verified_at: string | null
  city_raw: string | null
  municipality_raw: string | null
  address_raw: string | null
  seller_bsale_id: number | null
  seller_name: string | null
  total_quantity: number
  lines_count: number | null
  total_amount: number | null
  net_amount: number | null
  tax_amount: number | null
  gross_amount: number | null
  invoice_folio: string | null
  is_invoiced: boolean
  created_at: string | null
  updated_at: string | null
  has_bsale_change: boolean
  bsale_change_diff: PreparationV2BsaleChangeDiff | null
  bsale_change_previous_lines?: PreparationV2BsaleSnapshotLine[] | null
  bsale_change_current_lines?: PreparationV2BsaleSnapshotLine[] | null
  sale_condition_missing: boolean
  commercial_verification_pending: boolean
  client_invoice_data_missing: boolean
  client_invoice_missing_attributes: string[]
  invoice_cancelled_by_credit_note: boolean
  open_commercial_incident_count: number
  invoice_attempt_status: string | null
  credit_note_attempt_status: string | null
  audit_locked_by_user_id: string | null
  audit_locked_by_user_name: string | null
  audit_assigned_auditor_user_name: string | null
}

export type PreparationBoardV2Result = {
  status: 'OK' | 'UNAUTHORIZED' | 'ERROR'
  data: SalesOrderPreparationCardV2[]
  error: string | null
  isOperatorBodega: boolean
  isSuperUsuario: boolean
  canManagePreparation: boolean
  canManageExclusions: boolean
  canViewExclusions: boolean
  viewer_user_id: string | null
}

export type AcceptPreparationBsaleChangesV2Summary = {
  updatedLines: number
  preservedPreparedLines: number
  resetPreparedLines: number
  removedLines: number
  addedLines: number
}

export type PreparationV2AutoCommercialVerification = {
  status: 'READY_TO_INVOICE'
  auditId: string
  auditCycleNo: number | null
  verificationId: string | null
  syncRunId: string
}

export type AcceptPreparationBsaleChangesV2Result = {
  ok: boolean
  status: 'ACCEPTED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  summary: AcceptPreparationBsaleChangesV2Summary | null
  reopenedToAudit?: boolean
  autoCommercialVerification?: PreparationV2AutoCommercialVerification | null
}

const PREPARATION_V2_BSALE_CHANGE_INVOICE_GATE_MESSAGE =
  'La NV tiene cambios detectados en Bsale sin aceptar. Pincha la banderita roja y acepta los cambios antes de avanzar a Facturado.'

const PREPARATION_V2_BULK_CONCURRENCY_LIMIT = 4

export type MovePreparationCardV2Result = {
  ok: boolean
  status: 'MOVED' | 'BLOCKED_BY_BSALE_CHANGE' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  fromStatus: string | null
  toStatus: string | null
  persistedStatus: string | null
  hasBsaleChange: boolean
}

export type MovePreparationCardsBulkV2Result = {
  ok: boolean
  status: 'COMPLETED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  targetStatus: string
  moved: string[]
  blocked: Array<{ cardId: string; error: string }>
  failed: Array<{ cardId: string; error: string }>
  summary: {
    total: number
    moved: number
    blocked: number
    failed: number
  }
}

export type PreparationCardDetailLineV2 = {
  id: string | null
  detail_id: number
  variant_id: number | null
  sku: string | null
  product_name: string
  requested_quantity: number
  prepared_quantity: number | null
  line_status: string | null
  excluded_from_dispatch: boolean
  unit_net_value: number | null
  line_net_amount: number | null
  line_tax_amount: number | null
  line_gross_amount: number | null
}

export type PreparationCardDetailClientV2 = {
  business_name: string | null
  rut: string | null
  phone: string | null
  email: string | null
  activity: string | null
  address: string | null
  commune: string | null
  city: string | null
  region: string | null
  payment_type_name: string | null
  sale_condition_name: string | null
}

export type PreparationCardDetailMovementV2 = {
  id: string
  from_status: string | null
  to_status: string
  moved_by: string | null
  movement_source: string
  observation: string | null
  metadata: Record<string, unknown> | null
  created_at: string
}

export type PreparationAuditIncidentTypeV2 =
  | 'QUANTITY_LOWER_THAN_PREPARED'
  | 'QUANTITY_GREATER_THAN_PREPARED'
  | 'WRONG_PRODUCT'
  | 'DAMAGED_PRODUCT'
  | 'PRODUCT_NOT_FOUND'
  | 'OTHER'

export type PreparationAuditDetailV2 = {
  audit: SalesOrderAudit | null
  lines: SalesOrderAuditLine[]
  incidents: SalesOrderAuditIncident[]
  attachments: SalesOrderAuditAttachment[]
  viewer_user_id: string
}

export type PreparationCardDetailV2 = {
  card: SalesOrderPreparationCardV2
  lines: PreparationCardDetailLineV2[]
  client: PreparationCardDetailClientV2
  movements: PreparationCardDetailMovementV2[]
  has_bsale_change: boolean
  bsale_change_diff: PreparationV2BsaleChangeDiff | null
  audit: PreparationAuditDetailV2 | null
  viewer_user_id: string
}

export type PreparationCardOpenV2Result = {
  ok: boolean
  status: 'OWNED' | 'SUPERVISOR' | 'LOCKED_BY_OTHER' | 'NOT_IN_PREPARATION' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  lockedByUserId: string | null
  lockedByUserName: string | null
  lockedAt: string | null
}

export type PreparationCardDetailV2Result = {
  status: 'OK' | 'UNAUTHORIZED' | 'ERROR'
  data: PreparationCardDetailV2 | null
  error: string | null
}

export type PreparationInvoiceAttemptV2 = {
  id: string
  status: string
  bsale_invoice_id: number | null
  bsale_invoice_number: string | null
  last_error: string | null
  created_at: string | null
  updated_at: string | null
}

export type PreparationInvoiceReviewPreviewV2 = {
  card_id: string
  snapshot: InvoiceReviewSnapshot
  has_bsale_change: boolean
  bsale_change_diff: PreparationV2BsaleChangeDiff | null
  blockers: string[]
  attempt: PreparationInvoiceAttemptV2 | null
}

export type PreparationInvoiceReviewPreviewV2Result = {
  status: 'OK' | 'BLOCKED' | 'BLOCKED_BY_BSALE_CHANGE' | 'NOT_AUDITED' | 'UNAUTHORIZED' | 'ERROR'
  data: PreparationInvoiceReviewPreviewV2 | null
  error: string | null
  blockers: string[]
  has_bsale_change: boolean
  bsale_change_diff: PreparationV2BsaleChangeDiff | null
}

type PreparationInvoiceEmissionEngineResult = Awaited<ReturnType<typeof emitSalesOrderInvoice>>

export type PreparationInvoiceEmissionV2Result =
  | PreparationInvoiceEmissionEngineResult
  | {
      status: 'BLOCKED_BY_BSALE_CHANGE'
      error: string
      cardId: string
      hasBsaleChange: true
      bsale_change_diff: PreparationV2BsaleChangeDiff | null
    }
  | {
      status: 'UNAUTHORIZED' | 'ERROR' | 'PREVALIDATION_FAILED'
      error: string
      cardId: string
      hasBsaleChange: boolean
    }

export type PreparationInvoiceDocumentPreviewV2Document = InvoiceDocumentPreviewReadModel & {
  credit_note_cancelled?: boolean
  credit_note_folio?: string | null
  credit_note_lines?: Array<{ detail_id: number; sku: string | null; quantity: number }>
}

export type PreparationInvoiceDocumentPreviewV2Result = {
  status: 'OK' | 'UNAUTHORIZED' | 'NOT_INVOICED' | 'ERROR'
  cardId: string
  documents: PreparationInvoiceDocumentPreviewV2Document[]
  error: string | null
}

type EffectiveCompanyAccessRow = {
  role: string | null
}

export async function requirePreparationV2Access(): Promise<PreparationV2Access> {
  const supabase = await createClient()
  const { data: authData, error: authError } = await supabase.auth.getUser()
  const user = authData.user
  if (authError || !user) throw new Error('No autorizado')

  const admin = createAdminClient()

  const [profileResult, companyId, managePermissionResult, moduleViewPermissionResult, superUserResult] = await Promise.all([
    admin
      .from('users')
      .select('id, is_active, deleted_at')
      .eq('id', user.id)
      .maybeSingle(),
    getActiveCompanyId(user),
    supabase.rpc('user_has_permission', {
      p_user_id: user.id,
      p_permission_code: 'logistica.preparation.manage',
    }),
    supabase.rpc('user_has_permission', {
      p_user_id: user.id,
      p_permission_code: 'module.logistica.view',
    }),
    admin.rpc('is_super_usuario', { p_user_id: user.id }),
  ])

  const profile = profileResult.data as { id: string; is_active: boolean | null; deleted_at: string | null } | null
  if (profileResult.error || !profile || profile.is_active !== true || profile.deleted_at) {
    throw new Error('El usuario no está activo')
  }

  let effectiveRole: string | null = null
  if (companyId) {
    const { data: accessRow, error: accessError } = await admin
      .schema('core')
      .from('user_company_access')
      .select('role')
      .eq('user_id', user.id)
      .eq('company_id', companyId)
      .eq('is_active', true)
      .maybeSingle()

    if (accessError) throw new Error('No se pudo verificar el rol de la empresa activa')
    effectiveRole = (accessRow as EffectiveCompanyAccessRow | null)?.role ?? null
  }

  const canManage = !managePermissionResult.error && managePermissionResult.data === true
  const isOperatorBodega = effectiveRole === 'OPERADOR_BODEGA'
  const canViewExclusions = !moduleViewPermissionResult.error && moduleViewPermissionResult.data === true
  const isSuperUser = !superUserResult.error && superUserResult.data === true
  const canManageExclusions = isSuperUser || effectiveRole === 'SUPER_USUARIO' || effectiveRole === 'GERENCIA'

  if (!canManage && !isOperatorBodega) {
    throw new Error('No autorizado para Preparación de Pedidos V2.')
  }

  return {
    user: { id: user.id },
    companyId,
    effectiveRole,
    isOperatorBodega,
    isSuperUsuario: isSuperUser,
    canManagePreparation: canManage,
    canManageExclusions,
    canViewExclusions,
  }
}

export type PreparationV2BsaleSyncFailure = {
  cardId: string
  folio: string
  error: string
}

export type PreparationV2BsaleSyncResult = {
  ok: boolean
  status: 'SYNCED' | 'PARTIAL' | 'SKIPPED_LOCKED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  counts: Record<string, number> | null
  failures?: PreparationV2BsaleSyncFailure[]
}

const PREPARATION_V2_BSALE_SYNC_ACTIVE_STATUSES = [
  'PENDING_ROUTE_PREP',
  'IN_PREPARATION',
  'IN_AUDIT',
  'AUDITED',
  'READY_TO_INVOICE',
]

/**
 * Sync dedicado de Preparación V2: refresca únicamente las NV activas del
 * tablero V2 (incluidas Pendientes de facturación) usando la infraestructura
 * operativa existente, sin disparar el sync pesado de todo el ERP.
 */
export async function syncPreparationV2SalesOrdersFromBsale(): Promise<PreparationV2BsaleSyncResult> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      counts: null,
    }
  }
  if (!access.canManagePreparation) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: 'No tienes permiso para sincronizar Notas de Venta con Bsale.',
      counts: null,
    }
  }
  if (!access.companyId) {
    return {
      ok: false,
      status: 'ERROR',
      error: 'No se pudo determinar la empresa activa para sincronizar con Bsale.',
      counts: null,
    }
  }

  try {
    const startedAt = Date.now()
    const [providerModule, coordinatorModule, hydrationModule, bsaleClientModule, clientCommercialNormalizationModule] = await Promise.all([
      import('@/lib/logistica/preparation-commercial-bsale-provider'),
      import('@/lib/integraciones/bsale-sync-coordinator'),
      import('@/lib/integraciones/bsale-document-hydration'),
      import('@/lib/bsale/client'),
      import('@/lib/integraciones/bsale-client-commercial-normalization'),
    ])
    const companyId = access.companyId
    let syncFailures: PreparationV2BsaleSyncFailure[] = []
    const coordinatorResult = await coordinatorModule.runWithBsaleSyncCoordinator({
      companyId,
      operationKind: 'WAREHOUSE_MANUAL',
      lockName: 'bsale_operational_prep_sync',
      requestedBy: access.user.id,
      triggerType: 'MANUAL',
      ttlSeconds: 10 * 60,
      execute: async lease => {
        const admin = createAdminClient()
        let runId: string | null = null
        let runFinished = false
        let refreshed = 0
        let clientRefreshes = 0
        let details = 0
        try {
          const { data: runData, error: runError } = await admin
            .schema('integraciones')
            .from('bsale_sync_runs')
            .insert({
              company_id: companyId,
              status: 'STARTED',
              trigger: 'MANUAL',
              metrics: { source: 'PREPARATION_V2_MANUAL' },
            })
            .select('id')
            .single()
          if (runError || !runData) {
            throw new Error(runError?.message ?? 'No se pudo iniciar la sincronización Bsale de Preparación V2.')
          }
          const activeRunId = String(runData.id)
          runId = activeRunId

          const { data: cardsData, error: cardsError } = await admin
            .schema('logistica')
            .from('sales_order_preparation_cards')
            .select('id, status, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio, canonical_bsale_token')
            .eq('company_id', companyId)
            .is('closed_at', null)
            .in('status', PREPARATION_V2_BSALE_SYNC_ACTIVE_STATUSES)
          if (cardsError) {
            throw new Error(`No se pudieron cargar las NV activas de Preparación V2: ${cardsError.message}`)
          }
          const cards = (cardsData ?? []) as Array<{
            id: string
            status: string
            bsale_nv_id: number | string | null
            current_bsale_nv_id: number | string | null
            bsale_nv_folio: string | null
            canonical_bsale_token: string | null
          }>
          const targetCards = cards.filter(card => (
            typeof card.canonical_bsale_token === 'string'
            && card.canonical_bsale_token.trim().length > 0
            && typeof card.bsale_nv_folio === 'string'
            && card.bsale_nv_folio.trim().length > 0
          ))
          const provider = providerModule.createBsalePreparationCommercialProvider({
            resolveProductNames: async (_companyId, _nvBsaleId, variantIds) => Object.fromEntries(
              variantIds.map(variantId => [variantId, `Variant ${variantId}`]),
            ),
          })
          const failures: PreparationV2BsaleSyncFailure[] = []
          let errors = 0
          let cursor = 0
          const concurrency = Math.min(4, Math.max(1, targetCards.length))

          let commercialCatalogsPromise: Promise<{
            paymentTypeNames: Map<number, string>
            saleConditionNames: Map<number, string>
          }> | null = null
          let commercialCatalogsCache: {
            paymentTypeNames: Map<number, string>
            saleConditionNames: Map<number, string>
          } | null = null
          const loadCommercialCatalogs = () => {
            if (!commercialCatalogsPromise) {
              commercialCatalogsPromise = (async () => {
                const [{ data: paymentTypes, error: paymentTypesError }, { data: saleConditions, error: saleConditionsError }] = await Promise.all([
                  admin.schema('integraciones').from('bsale_payment_types')
                    .select('bsale_id, name')
                    .eq('company_id', companyId)
                    .eq('is_active', true),
                  admin.schema('integraciones').from('bsale_sale_conditions')
                    .select('bsale_id, name')
                    .eq('company_id', companyId)
                    .eq('state', 0),
                ])
                if (paymentTypesError) throw paymentTypesError
                if (saleConditionsError) throw saleConditionsError
                const paymentTypeNames = new Map<number, string>()
                for (const row of paymentTypes ?? []) {
                  const id = toFiniteNumberOrNull((row as { bsale_id?: unknown }).bsale_id)
                  if (id != null) paymentTypeNames.set(id, String((row as { name?: unknown }).name ?? ''))
                }
                const saleConditionNames = new Map<number, string>()
                for (const row of saleConditions ?? []) {
                  const id = toFiniteNumberOrNull((row as { bsale_id?: unknown }).bsale_id)
                  if (id != null) saleConditionNames.set(id, String((row as { name?: unknown }).name ?? ''))
                }
                commercialCatalogsCache = { paymentTypeNames, saleConditionNames }
                return commercialCatalogsCache
              })()
            }
            return commercialCatalogsPromise
          }

          const ensuredSaleConditionIds = new Set<number>()
          const ensureSaleConditionCataloged = async (conditionId: number): Promise<void> => {
            if (ensuredSaleConditionIds.has(conditionId)) return
            const { data: existingCondition, error: existingConditionError } = await admin
              .schema('integraciones')
              .from('bsale_sale_conditions')
              .select('bsale_id, name, state')
              .eq('company_id', companyId)
              .eq('bsale_id', conditionId)
              .maybeSingle()
            if (existingConditionError) {
              throw new Error(`No se pudo consultar la condición de venta ${conditionId} en el espejo: ${existingConditionError.message}`)
            }
            if (existingCondition && Number((existingCondition as { state?: unknown }).state) === 0) {
              ensuredSaleConditionIds.add(conditionId)
              return
            }
            const condition = await bsaleClientModule.bsaleFetchResourceForCompany<Record<string, unknown>>({
              companyId,
              path: `/sale_conditions/${conditionId}.json`,
              signal: AbortSignal.timeout(15_000),
            })
            if (!condition || Number(condition.id) !== conditionId) {
              throw new Error(`La lectura de la condición de venta Bsale ${conditionId} quedó incompleta.`)
            }
            const name = typeof condition.name === 'string' && condition.name.trim()
              ? condition.name.trim()
              : `Condición ${conditionId}`
            const state = condition.state == null ? null : Number(condition.state)
            const { error: upsertConditionError } = await admin
              .schema('integraciones')
              .from('bsale_sale_conditions')
              .upsert({
                company_id: companyId,
                bsale_id: conditionId,
                name,
                state: Number.isFinite(state) ? state : null,
                raw_json: condition,
                synced_at: new Date().toISOString(),
              }, { onConflict: 'company_id,bsale_id', ignoreDuplicates: false })
            if (upsertConditionError) {
              throw new Error(`No se pudo actualizar la condición de venta Bsale ${conditionId}: ${upsertConditionError.message}`)
            }
            if (commercialCatalogsCache && Number.isFinite(state) && state === 0) {
              commercialCatalogsCache.saleConditionNames.set(conditionId, name)
            }
            ensuredSaleConditionIds.add(conditionId)
          }

          const refreshedClientIds = new Set<number>()
          const clientRefreshInFlight = new Map<number, Promise<void>>()
          const refreshBsaleClient = (clientId: number): Promise<void> => {
            if (refreshedClientIds.has(clientId)) return Promise.resolve()
            const inFlight = clientRefreshInFlight.get(clientId)
            if (inFlight) return inFlight
            const request = (async () => {
              const client = await bsaleClientModule.bsaleFetchResourceForCompany<Record<string, unknown>>({
                companyId,
                path: `/clients/${clientId}.json`,
                signal: AbortSignal.timeout(20_000),
              })
              if (!client || Number(client.id) !== clientId) {
                throw new Error(`La lectura del cliente Bsale ${clientId} quedó incompleta.`)
              }
              const initialCommercial = clientCommercialNormalizationModule.normalizeBsaleClientCommercialFields(client)
              if (initialCommercial.sale_condition_id != null) {
                await ensureSaleConditionCataloged(initialCommercial.sale_condition_id)
              }
              const { paymentTypeNames, saleConditionNames } = await loadCommercialCatalogs()
              const commercial = clientCommercialNormalizationModule.normalizeBsaleClientCommercialFields(client, {
                paymentTypeNames,
                saleConditionNames,
              })
              const code = typeof client.code === 'string' ? client.code : null
              const codeClean = code == null
                ? null
                : code.replace(/[^0-9kK]/g, '').toUpperCase() || null
              const firstName = typeof client.firstName === 'string' ? client.firstName.trim() : ''
              const lastName = typeof client.lastName === 'string' ? client.lastName.trim() : ''
              const companyName = typeof client.company === 'string' ? client.company.trim() : ''
              const businessName = companyName || `${firstName} ${lastName}`.trim() || `Cliente Bsale ${clientId}`
              const textOrNull = (value: unknown) => {
                if (typeof value !== 'string') return null
                const trimmed = value.trim()
                return trimmed.length > 0 ? trimmed : null
              }
              const nowIso = new Date().toISOString()
              const record = {
                company_id: companyId,
                bsale_client_id: clientId,
                code,
                code_clean: codeClean,
                business_name: businessName,
                first_name: textOrNull(client.firstName),
                last_name: textOrNull(client.lastName),
                email: textOrNull(client.email)?.toLowerCase() ?? null,
                phone: textOrNull(client.phone),
                mobile: null,
                address: textOrNull(client.address),
                city: textOrNull(client.city),
                commune: textOrNull(client.municipality),
                region: commercial.region,
                district: null,
                activity: textOrNull(client.activity),
                company: textOrNull(client.company),
                client_type: null,
                price_list_id: commercial.price_list_id,
                price_list_name: commercial.price_list_name,
                payment_type_id: commercial.payment_type_id,
                payment_type_name: commercial.payment_type_name,
                sale_condition_id: commercial.sale_condition_id,
                sale_condition_name: commercial.sale_condition_name,
                has_credit: commercial.has_credit,
                credit_limit: commercial.credit_limit,
                credit_days: null,
                is_active_bsale: Number(client.state) === 0,
                raw_payload: client,
                payload_hash: createHash('sha256').update(JSON.stringify(client)).digest('hex'),
                last_seen_at: nowIso,
                last_sync_at: nowIso,
              }
              const { error: clientUpsertError } = await admin
                .schema('integraciones')
                .from('bsale_clients')
                .upsert(record, { onConflict: 'company_id,bsale_client_id', ignoreDuplicates: false })
              if (clientUpsertError) {
                throw new Error(`No se pudo actualizar el cliente Bsale ${clientId}: ${clientUpsertError.message}`)
              }
              refreshedClientIds.add(clientId)
              clientRefreshes += 1
            })().finally(() => {
              clientRefreshInFlight.delete(clientId)
            })
            clientRefreshInFlight.set(clientId, request)
            return request
          }

          const worker = async () => {
            while (true) {
              const index = cursor
              cursor += 1
              if (index >= targetCards.length) return
              lease.assertActive()
              const card = targetCards[index]
              const folio = card.bsale_nv_folio?.trim() || 'sin folio'
              try {
                const historicalBsaleId = toFiniteNumberOrNull(card.bsale_nv_id)
                const currentBsaleId = toFiniteNumberOrNull(card.current_bsale_nv_id) ?? historicalBsaleId
                const live = await provider.getCurrentVersion({
                  companyId,
                  cardId: card.id,
                  status: card.status,
                  canonicalToken: card.canonical_bsale_token?.trim() ?? null,
                  historicalBsaleId,
                  currentBsaleId,
                  folio: card.bsale_nv_folio?.trim() ?? null,
                }, AbortSignal.timeout(20_000))
                lease.assertActive()

                const documentId = Number(live.physicalId)
                const sourceDocument = live.sourceDocument as Parameters<typeof hydrationModule.upsertBsaleDocument>[3] | undefined
                const rawDetails = (live.sourceDetails ?? []) as Parameters<typeof hydrationModule.upsertBsaleDocumentDetails>[4]
                if (
                  !sourceDocument
                  || Number(sourceDocument.id) !== documentId
                  || rawDetails.length !== live.lines.length
                ) {
                  throw new Error('La lectura de la Nota de Venta desde Bsale quedó incompleta.')
                }

                // El listado de Bsale puede omitir relaciones como saleCondition;
                // se relee el documento completo para persistir su estado comercial vigente.
                const fullDocument = await bsaleClientModule.bsaleFetchResourceForCompany<Record<string, unknown>>({
                  companyId,
                  path: `/documents/${documentId}.json`,
                  params: { expand: 'details,payments,saleCondition' },
                  signal: AbortSignal.timeout(20_000),
                })
                if (!fullDocument || Number(fullDocument.id) !== documentId) {
                  throw new Error(`La lectura completa de la NV Bsale ${documentId} quedó incompleta.`)
                }
                const persistedDocument: Record<string, unknown> = { ...fullDocument }
                if (
                  persistedDocument.saleCondition == null
                  && persistedDocument.sale_condition == null
                ) {
                  const sourceRecord = sourceDocument as Record<string, unknown>
                  if (sourceRecord.saleCondition != null) persistedDocument.saleCondition = sourceRecord.saleCondition
                  else if (sourceRecord.sale_condition != null) persistedDocument.sale_condition = sourceRecord.sale_condition
                }
                const resolvedDocumentSaleConditionId = normalizePreparationV2DocumentSaleCondition(
                  persistedDocument,
                  sourceDocument as Record<string, unknown>,
                )
                if (resolvedDocumentSaleConditionId != null) {
                  await ensureSaleConditionCataloged(resolvedDocumentSaleConditionId)
                }
                await hydrationModule.upsertBsaleDocument(
                  admin,
                  companyId,
                  activeRunId,
                  persistedDocument as Parameters<typeof hydrationModule.upsertBsaleDocument>[3],
                )
                if (resolvedDocumentSaleConditionId != null) {
                  const { error: documentConditionColumnError } = await admin
                    .schema('integraciones')
                    .from('bsale_documents')
                    .update({ sale_condition_id: resolvedDocumentSaleConditionId })
                    .eq('company_id', companyId)
                    .eq('bsale_id', documentId)
                  if (documentConditionColumnError) {
                    throw new Error(`No se pudo persistir sale_condition_id de la NV ${documentId}: ${documentConditionColumnError.message}`)
                  }
                }
                await hydrationModule.upsertBsaleDocumentDetails(admin, companyId, activeRunId, documentId, rawDetails)

                const fetchedDetailIds = [...new Set(rawDetails
                  .map(detail => toFiniteNumberOrNull(detail.id))
                  .filter((value): value is number => value != null && value > 0))]
                const staleDetailsQuery = admin
                  .schema('integraciones')
                  .from('bsale_document_details')
                  .delete()
                  .eq('company_id', companyId)
                  .eq('bsale_document_id', documentId)
                const { error: staleDetailsError } = fetchedDetailIds.length > 0
                  ? await staleDetailsQuery.not('bsale_id', 'in', `(${fetchedDetailIds.join(',')})`)
                  : await staleDetailsQuery
                if (staleDetailsError) {
                  throw new Error(`No se pudieron depurar detalles Bsale obsoletos: ${staleDetailsError.message}`)
                }

                const documentSaleConditionRaw = extractPreparationV2DocumentSaleConditionRaw(persistedDocument)
                const clientId = toFiniteNumberOrNull(
                  (persistedDocument.client as { id?: unknown } | undefined)?.id ?? persistedDocument.clientId,
                )
                if (clientId != null && Number.isSafeInteger(clientId) && clientId > 0) {
                  const { data: existingClient, error: existingClientError } = await admin
                    .schema('integraciones')
                    .from('bsale_clients')
                    .select('sale_condition_id, address, city, commune, activity')
                    .eq('company_id', companyId)
                    .eq('bsale_client_id', clientId)
                    .maybeSingle()
                  if (existingClientError) {
                    throw new Error(`No se pudo consultar el cliente Bsale ${clientId} en el espejo: ${existingClientError.message}`)
                  }
                  const existingClientRow = existingClient as {
                    sale_condition_id?: unknown
                    address?: unknown
                    city?: unknown
                    commune?: unknown
                    activity?: unknown
                  } | null
                  const clientSaleConditionMissing = existingClientRow?.sale_condition_id == null
                  const clientInvoiceAttributesMissing = getPreparationV2MissingInvoiceClientAttributeLabels(existingClientRow).length > 0
                  if (documentSaleConditionRaw == null || clientSaleConditionMissing || clientInvoiceAttributesMissing) {
                    await refreshBsaleClient(clientId)
                  }
                }

                refreshed += 1
                details += rawDetails.length
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                if (lease.signal.aborted || /BSALE_SYNC_LEASE_(LOST|UNVERIFIED)/.test(message)) {
                  throw error
                }
                errors += 1
                const failure = { cardId: card.id, folio, error: message }
                failures.push(failure)
                console.error(`[syncPreparationV2SalesOrdersFromBsale] NV #${folio} (card ${card.id}): ${message}`, error)
              }
            }
          }

          await Promise.all(Array.from({ length: concurrency }, () => worker()))

          // Además de refrescar tarjetas existentes, descubre y materializa
          // NVs nuevas que ya estén en el espejo local de Bsale.
          const { data: reconciliationData, error: reconciliationError } = await admin
            .schema('logistica')
            .rpc('reconcile_bodega_preparation_cards', { p_company_id: companyId })
          if (reconciliationError) {
            throw new Error(`Error reconciliando Preparación V2 con Bsale: ${reconciliationError.message}`)
          }
          const reconciliation = (
            reconciliationData
            && typeof reconciliationData === 'object'
            && !Array.isArray(reconciliationData)
          )
            ? reconciliationData as Record<string, unknown>
            : {}
          const reconciliationCounts = {
            reconciled_relations_created: toFiniteNumberOrNull(reconciliation.relations_created) ?? 0,
            reconciled_discovered: toFiniteNumberOrNull(reconciliation.discovered) ?? 0,
            reconciled_skipped_invoiced: toFiniteNumberOrNull(reconciliation.skipped_invoiced) ?? 0,
            reconciled_created: toFiniteNumberOrNull(reconciliation.created) ?? 0,
            reconciled_closed_invoiced: toFiniteNumberOrNull(reconciliation.closed_invoiced) ?? 0,
            reconciled_closed_cancelled: toFiniteNumberOrNull(reconciliation.closed_cancelled) ?? 0,
            reconciled_closed_non_operational: toFiniteNumberOrNull(reconciliation.closed_non_operational) ?? 0,
            reconciled_movements_created: toFiniteNumberOrNull(reconciliation.movements_created) ?? 0,
          }

          const failureSummary = failures.length > 0
            ? `${failures.length} NV con error durante la sincronización V2: ${failures.map(item => `NV #${item.folio} (${item.cardId}): ${item.error}`).join(' | ')}`
            : null
          const completedAt = new Date().toISOString()
          const { error: finishError } = await admin
            .schema('integraciones')
            .from('bsale_sync_runs')
            .update({
              status: 'COMPLETED',
              completed_at: completedAt,
              documents_count: refreshed,
              document_details_count: details,
              error_message: failureSummary,
            })
            .eq('id', activeRunId)
            .eq('company_id', companyId)
          if (finishError) {
            throw new Error(`No se pudo finalizar la sincronización Bsale de Preparación V2: ${finishError.message}`)
          }
          runFinished = true
          syncFailures = failures
          return {
            refreshed,
            clients_refreshed: clientRefreshes,
            documents: refreshed,
            details,
            errors,
            skipped: cards.length - targetCards.length,
            duration_ms: Date.now() - startedAt,
            ...reconciliationCounts,
          }
        } catch (error) {
          if (runId && !runFinished) {
            try {
              await admin
                .schema('integraciones')
                .from('bsale_sync_runs')
                .update({
                  status: 'FAILED',
                  completed_at: new Date().toISOString(),
                  documents_count: refreshed,
                  document_details_count: details,
                  error_message: error instanceof Error ? error.message : String(error),
                })
                .eq('id', runId)
                .eq('company_id', companyId)
            } catch (markError) {
              console.error('[syncPreparationV2SalesOrdersFromBsale] no se pudo marcar bsale_sync_run FAILED:', markError)
            }
          }
          throw error
        }
      },
    })

    if (coordinatorResult.status === 'LOCK_BUSY') {
      return {
        ok: false,
        status: 'SKIPPED_LOCKED',
        error: 'Ya existe una sincronización de Bsale en curso.',
        counts: null,
      }
    }
    if (coordinatorResult.status === 'TECHNICAL_ERROR') {
      return {
        ok: false,
        status: 'ERROR',
        error: coordinatorResult.error || 'No se pudo coordinar la sincronización con Bsale.',
        counts: null,
      }
    }
    const counts = coordinatorResult.data
    if (counts.errors > 0) {
      const failures = syncFailures ?? []
      const failureDetail = failures.length > 0
        ? `: ${failures.map(item => `NV #${item.folio} (${item.cardId}): ${item.error}`).join(' | ')}`
        : '.'
      return {
        ok: true,
        status: 'PARTIAL',
        error: `La sincronización con Bsale terminó con ${counts.errors} error${counts.errors === 1 ? '' : 'es'} parcial${counts.errors === 1 ? '' : 'es'}${failureDetail}`,
        counts,
        failures,
      }
    }
    return { ok: true, status: 'SYNCED', error: null, counts }
  } catch (error) {
    console.error('[syncPreparationV2SalesOrdersFromBsale] error:', error)
    const message = error instanceof Error ? error.message : 'Error desconocido'
    return {
      ok: false,
      status: 'ERROR',
      error: /timeout|timed out|abort/i.test(message)
        ? `Tiempo de espera agotado al sincronizar con Bsale (${message}).`
        : `No se pudo sincronizar con Bsale: ${message}`,
      counts: null,
    }
  }
}

export type PreparationV2SyncHealthTone = 'ok' | 'warning' | 'error'

export type PreparationV2SyncHealth = {
  label: 'Al día' | 'Parcial' | 'Con error' | 'Atrasado'
  tone: PreparationV2SyncHealthTone
  status: string | null
  trigger: string | null
  startedAt: string | null
  completedAt: string | null
  ageMinutes: number | null
  errorMessage: string | null
}

type PreparationV2SyncRunRow = {
  id: string
  status: string | null
  trigger: string | null
  started_at: string | null
  completed_at: string | null
  error_message: string | null
  documents_count: number | string | null
  metrics: unknown
}

function emptyPreparationV2SyncHealth(errorMessage: string | null = null): PreparationV2SyncHealth {
  return {
    label: 'Atrasado',
    tone: 'warning',
    status: null,
    trigger: null,
    startedAt: null,
    completedAt: null,
    ageMinutes: null,
    errorMessage,
  }
}

function isPreparationV2OperationalMoment(now: Date): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const weekday = parts.find(part => part.type === 'weekday')?.value ?? ''
  const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0')
  return weekday !== 'Sun' && Number.isFinite(hour) && hour >= 8 && hour <= 20
}

function preparationV2SyncRunTimestamp(run: PreparationV2SyncRunRow): number {
  const raw = run.completed_at ?? run.started_at
  const parsed = raw ? Date.parse(raw) : NaN
  return Number.isFinite(parsed) ? parsed : 0
}

function isRelevantPreparationV2SyncRun(run: PreparationV2SyncRunRow): boolean {
  const trigger = String(run.trigger ?? '')
  if (!['SCHEDULED', 'MANUAL', 'WAREHOUSE_INCREMENTAL', 'WAREHOUSE_OPERATIONAL', 'WAREHOUSE_FULL'].includes(trigger)) {
    return false
  }
  const metrics = (
    run.metrics
    && typeof run.metrics === 'object'
    && !Array.isArray(run.metrics)
  )
    ? run.metrics as Record<string, unknown>
    : null
  if (metrics?.source === 'PREPARATION_V2_MANUAL') return false
  if (trigger === 'MANUAL') {
    // Los runs históricos del botón Actualizar V2 refrescan solo tarjetas
    // activas (<= 49 documentos) y no descubren NVs nuevas.
    return (toFiniteNumberOrNull(run.documents_count) ?? 0) > 100
  }
  return true
}

/**
 * Salud real de Preparación V2 a partir del último run relevante del espejo
 * Bsale. Lectura con service_role autorizado, sin exponer JWT directo.
 */
export async function getPreparationV2SyncHealth(): Promise<PreparationV2SyncHealth> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch {
    return emptyPreparationV2SyncHealth()
  }
  if (!access.companyId) return emptyPreparationV2SyncHealth()

  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .schema('integraciones')
      .from('bsale_sync_runs')
      .select('id, status, trigger, started_at, completed_at, error_message, documents_count, metrics')
      .eq('company_id', access.companyId)
      .in('trigger', ['SCHEDULED', 'MANUAL', 'WAREHOUSE_INCREMENTAL', 'WAREHOUSE_OPERATIONAL', 'WAREHOUSE_FULL'])
      .in('status', ['COMPLETED', 'PARTIAL', 'FAILED'])
      .order('started_at', { ascending: false })
      .limit(200)
    if (error) {
      console.error('[getPreparationV2SyncHealth] error:', error)
      return emptyPreparationV2SyncHealth('No se pudo leer el estado del sync de Bsale.')
    }

    const runs = ((data ?? []) as PreparationV2SyncRunRow[])
      .filter(isRelevantPreparationV2SyncRun)
      .sort((a, b) => preparationV2SyncRunTimestamp(b) - preparationV2SyncRunTimestamp(a))
    const latest = runs[0] ?? null
    if (!latest) return emptyPreparationV2SyncHealth()

    const lastAt = latest.completed_at ?? latest.started_at ?? null
    const lastMs = lastAt ? Date.parse(lastAt) : NaN
    const ageMinutes = Number.isFinite(lastMs)
      ? Math.max(0, Math.round((Date.now() - lastMs) / 60_000))
      : null
    const rawError = typeof latest.error_message === 'string' && latest.error_message.trim()
      ? latest.error_message.trim()
      : null
    const errorMessage = rawError && rawError.length > 240
      ? `${rawError.slice(0, 237)}...`
      : rawError

    if (latest.status === 'FAILED') {
      return {
        label: 'Con error',
        tone: 'error',
        status: latest.status,
        trigger: latest.trigger,
        startedAt: latest.started_at,
        completedAt: latest.completed_at,
        ageMinutes,
        errorMessage,
      }
    }
    if (latest.status === 'PARTIAL') {
      return {
        label: 'Parcial',
        tone: 'warning',
        status: latest.status,
        trigger: latest.trigger,
        startedAt: latest.started_at,
        completedAt: latest.completed_at,
        ageMinutes,
        errorMessage,
      }
    }

    const isStale = ageMinutes !== null
      && ageMinutes > 90
      && isPreparationV2OperationalMoment(new Date())
    return {
      label: isStale ? 'Atrasado' : 'Al día',
      tone: isStale ? 'warning' : 'ok',
      status: latest.status,
      trigger: latest.trigger,
      startedAt: latest.started_at,
      completedAt: latest.completed_at,
      ageMinutes,
      errorMessage,
    }
  } catch (error) {
    console.error('[getPreparationV2SyncHealth] unexpected error:', error)
    return emptyPreparationV2SyncHealth('No se pudo leer el estado del sync de Bsale.')
  }
}

type BoardChangeRow = {
  card_id: string
  company_id: string
  status: string
  nv_bsale_id: number
}

type PersistedV2BsaleStateRow = {
  card_id: string
  baseline_snapshot: unknown
  has_bsale_change: boolean | null
  bsale_change_diff: unknown
  last_status: string | null
  flagged_at: string | null
}

type BoardChangeState = {
  has_bsale_change: boolean
  bsale_change_diff: PreparationV2BsaleChangeDiff | null
  bsale_change_previous_lines?: PreparationV2BsaleSnapshotLine[] | null
  bsale_change_current_lines?: PreparationV2BsaleSnapshotLine[] | null
}

const CHANGE_QUERY_CHUNK_SIZE = 150
const CHANGE_UPSERT_CHUNK_SIZE = 100

function chunkValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size))
  }
  return chunks
}

function readChangeDiff(value: unknown): PreparationV2BsaleChangeDiff | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Partial<PreparationV2BsaleChangeDiff>
  return candidate.schemaVersion === 1 && Array.isArray(candidate.summary) && Array.isArray(candidate.lines)
    ? candidate as PreparationV2BsaleChangeDiff
    : null
}

function cleanPreparationV2Text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length > 0 ? normalized : null
}

function isUsablePreparationV2ProductName(value: unknown): value is string {
  const cleaned = cleanPreparationV2Text(value)
  if (!cleaned) return false
  const lower = cleaned.toLocaleLowerCase('es-CL')
  return lower !== 'producto sin descripción'
    && lower !== 'producto sin descripcion'
    && lower !== 'producto desconocido'
}

function extractPreparationV2SnapshotProductName(snapshot: Record<string, unknown> | null): string | null {
  if (!snapshot) return null
  return cleanPreparationV2Text(snapshot.product_name) ?? cleanPreparationV2Text(snapshot.productName)
}

type PreparationV2CatalogProductName = {
  productName: string | null
  variantDescription: string | null
}

async function loadPreparationV2CatalogProductNames(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  variantIds: number[],
): Promise<Map<number, PreparationV2CatalogProductName>> {
  const result = new Map<number, PreparationV2CatalogProductName>()
  const uniqueVariantIds = [...new Set(variantIds.filter(value => Number.isSafeInteger(value) && value > 0))]
  if (uniqueVariantIds.length === 0) return result

  const variants: Array<{
    bsale_id: number | string
    description: string | null
    bsale_product_id: number | string | null
  }> = []
  for (const batch of chunkValues(uniqueVariantIds, CHANGE_QUERY_CHUNK_SIZE)) {
    const { data, error } = await db
      .schema('integraciones')
      .from('bsale_variants')
      .select('bsale_id, description, bsale_product_id')
      .eq('company_id', companyId)
      .in('bsale_id', batch)
    if (error) {
      console.error('[loadPreparationV2CatalogProductNames] variants error:', error)
      return result
    }
    variants.push(...((data ?? []) as typeof variants))
  }

  const productIds = [...new Set(variants
    .map(variant => toFiniteNumberOrNull(variant.bsale_product_id))
    .filter((value): value is number => value != null && value > 0))]
  const productNameById = new Map<number, string>()
  for (const batch of chunkValues(productIds, CHANGE_QUERY_CHUNK_SIZE)) {
    const { data, error } = await db
      .schema('integraciones')
      .from('bsale_products')
      .select('bsale_id, name')
      .eq('company_id', companyId)
      .in('bsale_id', batch)
    if (error) {
      console.error('[loadPreparationV2CatalogProductNames] products error:', error)
      return result
    }
    for (const row of (data ?? []) as Array<{ bsale_id: number | string; name: string | null }>) {
      const id = toFiniteNumberOrNull(row.bsale_id)
      const name = cleanPreparationV2Text(row.name)
      if (id != null && name) productNameById.set(id, name)
    }
  }

  for (const variant of variants) {
    const variantId = toFiniteNumberOrNull(variant.bsale_id)
    if (variantId == null || variantId <= 0) continue
    const productId = toFiniteNumberOrNull(variant.bsale_product_id)
    result.set(variantId, {
      productName: productId != null ? productNameById.get(productId) ?? null : null,
      variantDescription: cleanPreparationV2Text(variant.description),
    })
  }
  return result
}

type PreparationV2LineNameInput = {
  nvId: number | null
  detailId: number | null
  variantId: number | null
  preferredName?: string | null
  fallbackName?: string | null
}

async function resolvePreparationV2LineProductNames(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  lines: PreparationV2LineNameInput[],
): Promise<string[]> {
  if (lines.length === 0) return []
  const resolved: Array<string | null> = lines.map(line => (
    isUsablePreparationV2ProductName(line.preferredName) ? line.preferredName.trim().replace(/\s+/g, ' ') : null
  ))
  if (resolved.every(Boolean)) return resolved as string[]

  const unresolvedIndexes = () => resolved
    .map((value, index) => (value ? -1 : index))
    .filter(index => index >= 0)

  const nvIdsFor = (indexes: number[]) => [...new Set(indexes
    .map(index => lines[index]?.nvId)
    .filter((value): value is number => value != null && Number.isSafeInteger(value) && value > 0))]

  // 1) Vista operativa Bsale: misma regla de nombre que el módulo original.
  const viewNameByNvDetail = new Map<string, string>()
  const viewNameByDetail = new Map<string, string>()
  const initialUnresolved = unresolvedIndexes()
  const viewNvIds = nvIdsFor(initialUnresolved)
  if (viewNvIds.length > 0) {
    for (const batch of chunkValues(viewNvIds, CHANGE_QUERY_CHUNK_SIZE)) {
      const { data, error } = await db
        .schema('integraciones')
        .from('vw_bsale_sales_order_items_for_preparation')
        .select('nv_bsale_id, detail_id, variant_id, product_name')
        .eq('company_id', companyId)
        .in('nv_bsale_id', batch)
      if (error) {
        console.error('[resolvePreparationV2LineProductNames] view error:', error)
        break
      }
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        const nvId = toFiniteNumberOrNull(row.nv_bsale_id)
        const detailId = toFiniteNumberOrNull(row.detail_id)
        const productName = cleanPreparationV2Text(row.product_name)
        if (!productName || !isUsablePreparationV2ProductName(productName)) continue
        if (nvId != null && detailId != null) {
          viewNameByNvDetail.set(`${nvId}:${detailId}`, productName)
        }
        if (detailId != null) viewNameByDetail.set(String(detailId), productName)
      }
    }
    for (const index of unresolvedIndexes()) {
      const line = lines[index]
      if (!line) continue
      const byNvDetail = line.nvId != null && line.detailId != null
        ? viewNameByNvDetail.get(`${line.nvId}:${line.detailId}`)
        : null
      const byDetail = line.detailId != null ? viewNameByDetail.get(String(line.detailId)) : null
      const name = byNvDetail ?? byDetail ?? null
      if (name) resolved[index] = name
    }
  }

  // 2) Detalle Bsale persistido (raw_json.product.name + presentación).
  const detailUnresolved = unresolvedIndexes()
  const detailNvIds = nvIdsFor(detailUnresolved)
  const detailIds = [...new Set(detailUnresolved
    .map(index => lines[index]?.detailId)
    .filter((value): value is number => value != null && Number.isSafeInteger(value) && value > 0))]
  if (detailUnresolved.length > 0 && (detailNvIds.length > 0 || detailIds.length > 0)) {
    const detailNameByKey = new Map<string, string>()
    const detailNameById = new Map<string, string>()
    for (const batch of chunkValues(detailNvIds, CHANGE_QUERY_CHUNK_SIZE)) {
      const { data, error } = await db
        .schema('integraciones')
        .from('bsale_document_details')
        .select('bsale_document_id, bsale_id, variant_description, raw_json')
        .eq('company_id', companyId)
        .in('bsale_document_id', batch)
      if (error) {
        console.error('[resolvePreparationV2LineProductNames] details error:', error)
        break
      }
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        const documentId = toFiniteNumberOrNull(row.bsale_document_id)
        const detailId = toFiniteNumberOrNull(row.bsale_id)
        if (documentId == null || detailId == null) continue
        const raw = row.raw_json && typeof row.raw_json === 'object' && !Array.isArray(row.raw_json)
          ? row.raw_json as Record<string, unknown>
          : null
        const rawProduct = raw?.product && typeof raw.product === 'object' && !Array.isArray(raw.product)
          ? raw.product as Record<string, unknown>
          : null
        const rawVariant = raw?.variant && typeof raw.variant === 'object' && !Array.isArray(raw.variant)
          ? raw.variant as Record<string, unknown>
          : null
        const parentName = cleanPreparationV2Text(rawProduct?.name)
        const variantDescription = cleanPreparationV2Text(row.variant_description)
          ?? cleanPreparationV2Text(rawVariant?.description)
        const formatted = formatPreparationV2ProductName(parentName, variantDescription)
        if (!formatted || !isUsablePreparationV2ProductName(formatted)) continue
        detailNameByKey.set(`${documentId}:${detailId}`, formatted)
        detailNameById.set(String(detailId), formatted)
      }
    }
    for (const index of unresolvedIndexes()) {
      const line = lines[index]
      if (!line) continue
      const byKey = line.nvId != null && line.detailId != null
        ? detailNameByKey.get(`${line.nvId}:${line.detailId}`)
        : null
      const byId = line.detailId != null ? detailNameById.get(String(line.detailId)) : null
      const name = byKey ?? byId ?? null
      if (name) resolved[index] = name
    }
  }

  // 3) Catálogo local Bsale (variantes + productos) como último lookup real.
  const catalogUnresolved = unresolvedIndexes()
  const variantIds = [...new Set(catalogUnresolved
    .map(index => lines[index]?.variantId)
    .filter((value): value is number => value != null && Number.isSafeInteger(value) && value > 0))]
  if (catalogUnresolved.length > 0 && variantIds.length > 0) {
    const catalog = await loadPreparationV2CatalogProductNames(db, companyId, variantIds)
    for (const index of unresolvedIndexes()) {
      const line = lines[index]
      if (!line || line.variantId == null) continue
      const entry = catalog.get(line.variantId)
      if (!entry) continue
      const formatted = formatPreparationV2ProductName(entry.productName, entry.variantDescription)
      if (formatted && isUsablePreparationV2ProductName(formatted)) resolved[index] = formatted
    }
  }

  // 4) Fallback almacenado (source_snapshot / línea previa).
  return lines.map((line, index) => {
    if (resolved[index]) return resolved[index] as string
    const fallback = cleanPreparationV2Text(line.fallbackName)
    return isUsablePreparationV2ProductName(fallback) ? fallback : 'Producto sin descripción'
  })
}

async function loadPreparationV2CurrentSnapshots(
  db: ReturnType<typeof createAdminClient>,
  rows: BoardChangeRow[],
): Promise<Map<string, PreparationV2BsaleSnapshot>> {
  const snapshots = new Map<string, PreparationV2BsaleSnapshot>()
  const nvIds = [...new Set(rows
    .map(row => Number(row.nv_bsale_id))
    .filter(value => Number.isSafeInteger(value) && value > 0))]
  if (nvIds.length === 0) return snapshots

  const documentsByKey = new Map<string, PreparationV2BsaleRawDocument>()
  const detailsByKey = new Map<string, PreparationV2BsaleRawDetail[]>()

  for (const batch of chunkValues(nvIds, CHANGE_QUERY_CHUNK_SIZE)) {
    const [documentsResult, detailsResult] = await Promise.all([
      db
        .schema('integraciones')
        .from('bsale_documents')
        .select('company_id, bsale_id, number, emission_date, client_id, office_id, state, tracking_number, total_amount, net_amount, tax_amount, exempt_amount, raw_json')
        .in('bsale_id', batch),
      db
        .schema('integraciones')
        .from('bsale_document_details')
        .select('company_id, bsale_id, bsale_document_id, quantity, net_unit_value, total_unit_value, net_amount, tax_amount, total_amount, net_discount, variant_id, variant_code, variant_description')
        .in('bsale_document_id', batch),
    ])

    if (documentsResult.error) {
      throw new Error(documentsResult.error.message)
    }
    if (detailsResult.error) {
      throw new Error(detailsResult.error.message)
    }

    for (const document of documentsResult.data ?? []) {
      const companyId = String((document as { company_id?: unknown }).company_id ?? '')
      const bsaleId = Number((document as { bsale_id?: unknown }).bsale_id)
      documentsByKey.set(`${companyId}:${bsaleId}`, document as PreparationV2BsaleRawDocument)
    }

    const detailVariantIdsByCompany = new Map<string, number[]>()
    for (const detail of detailsResult.data ?? []) {
      const companyId = String((detail as { company_id?: unknown }).company_id ?? '')
      const variantId = toFiniteNumberOrNull((detail as { variant_id?: unknown }).variant_id)
      if (!companyId || variantId == null || variantId <= 0) continue
      const list = detailVariantIdsByCompany.get(companyId) ?? []
      list.push(variantId)
      detailVariantIdsByCompany.set(companyId, list)
    }
    const catalogByCompany = new Map<string, Map<number, PreparationV2CatalogProductName>>()
    await Promise.all([...detailVariantIdsByCompany.entries()].map(async ([companyId, variantIds]) => {
      catalogByCompany.set(
        companyId,
        await loadPreparationV2CatalogProductNames(db, companyId, variantIds),
      )
    }))

    for (const detail of detailsResult.data ?? []) {
      const companyId = String((detail as { company_id?: unknown }).company_id ?? '')
      const documentId = Number((detail as { bsale_document_id?: unknown }).bsale_document_id)
      const key = `${companyId}:${documentId}`
      const detailRow = detail as PreparationV2BsaleRawDetail & { variant_description?: string | null }
      const variantId = toFiniteNumberOrNull(detailRow.variant_id)
      const catalogEntry = variantId != null ? catalogByCompany.get(companyId)?.get(variantId) : undefined
      const enrichedDetail: PreparationV2BsaleRawDetail = {
        ...detailRow,
        product_name: catalogEntry?.productName ?? cleanPreparationV2Text(detailRow.product_name) ?? null,
        variant_description: cleanPreparationV2Text(detailRow.variant_description)
          ?? catalogEntry?.variantDescription
          ?? detailRow.variant_description
          ?? null,
      }
      const list = detailsByKey.get(key) ?? []
      list.push(enrichedDetail)
      detailsByKey.set(key, list)
    }
  }

  for (const row of rows) {
    const key = `${row.company_id}:${Number(row.nv_bsale_id)}`
    const document = documentsByKey.get(key)
    if (!document) continue
    snapshots.set(row.card_id, buildPreparationV2BsaleSnapshot(document, detailsByKey.get(key) ?? []))
  }

  return snapshots
}

/**
 * Detección V2 de cambios Bsale contra el espejo vigente sincronizado.
 *
 * - Pendientes / Facturado / Cerrado: sin banderita. Se descarta cualquier
 *   estado previo; el próximo ingreso a una etapa con seguimiento fotografía
 *   el estado vigente como baseline sin arrastrar cambios silenciosos.
 * - En preparación / En auditoría / Auditada / Lista para facturar: si el
 *   snapshot vigente difiere del baseline (emparejando líneas por SKU /
 *   variant_id e ignorando detail_id interno), se guarda diff JSON +
 *   has_bsale_change = true. El baseline se conserva hasta la aceptación.
 * - Sólo Pendientes, Facturado y cerradas/canceladas limpian el estado.
 * - No bloquea movimientos ni consulta Bsale en vivo.
 */
async function detectPreparationV2BsaleChanges(
  db: ReturnType<typeof createAdminClient>,
  rows: BoardChangeRow[],
): Promise<Map<string, BoardChangeState>> {
  const states = new Map<string, BoardChangeState>()
  for (const row of rows) {
    states.set(row.card_id, { has_bsale_change: false, bsale_change_diff: null })
  }
  if (rows.length === 0) return states

  const cardIds = rows.map(row => row.card_id)
  const trackedRows = rows.filter(row => isPreparationV2ChangeTrackedStatus(row.status))

  // El estado persistido y la foto vigente Bsale son lecturas independientes.
  const loadPersistedStates = (async () => {
    const statesByCard = new Map<string, PersistedV2BsaleStateRow>()
    for (const batch of chunkValues(cardIds, CHANGE_QUERY_CHUNK_SIZE)) {
      const { data, error } = await db
        .schema('logistica')
        .from('sales_order_preparation_v2_bsale_state')
        .select('card_id, baseline_snapshot, has_bsale_change, bsale_change_diff, last_status, flagged_at')
        .in('card_id', batch)
      if (error) throw new Error(error.message)
      for (const row of (data ?? []) as PersistedV2BsaleStateRow[]) {
        statesByCard.set(String(row.card_id), row)
      }
    }
    return statesByCard
  })()
  const loadCurrentSnapshots = trackedRows.length > 0
    ? loadPreparationV2CurrentSnapshots(db, trackedRows)
    : Promise.resolve(new Map<string, PreparationV2BsaleSnapshot>())
  const [existingByCard, currentSnapshots] = await Promise.all([
    loadPersistedStates,
    loadCurrentSnapshots,
  ])

  // Limpiar estados de tarjetas que ya no están en una etapa con seguimiento
  // (PENDING_ROUTE_PREP / INVOICED_READY_FOR_ROUTE / cerradas / canceladas)
  // sin tocar sus datos del tablero.
  const untrackedExistingIds = rows
    .filter(row => !isPreparationV2ChangeTrackedStatus(row.status))
    .map(row => row.card_id)
    .filter(cardId => existingByCard.has(cardId))
  for (const batch of chunkValues(untrackedExistingIds, CHANGE_QUERY_CHUNK_SIZE)) {
    const { error } = await db
      .schema('logistica')
      .from('sales_order_preparation_v2_bsale_state')
      .delete()
      .in('card_id', batch)
    if (error) throw new Error(error.message)
  }

  if (trackedRows.length === 0) return states
  if (currentSnapshots.size === 0) return states

  const checkedAt = new Date().toISOString()
  const upserts: Array<Record<string, unknown>> = []

  for (const row of trackedRows) {
    const currentSnapshot = currentSnapshots.get(row.card_id)
    if (!currentSnapshot) continue

    const existing = existingByCard.get(row.card_id)
    const baselineSnapshot = existing && isPreparationV2BsaleSnapshot(existing.baseline_snapshot)
      ? existing.baseline_snapshot
      : null

    // Primer acercamiento V2 o tarjeta que vuelve desde Pendientes: se fija
    // baseline vigente en silencio, sin banderita.
    if (!existing || !baselineSnapshot || existing.last_status === 'PENDING_ROUTE_PREP') {
      upserts.push({
        card_id: row.card_id,
        company_id: row.company_id,
        baseline_snapshot: currentSnapshot,
        has_bsale_change: false,
        bsale_change_diff: null,
        last_status: row.status,
        flagged_at: null,
        last_checked_at: checkedAt,
      })
      states.set(row.card_id, { has_bsale_change: false, bsale_change_diff: null })
      continue
    }

    const diff = diffPreparationV2BsaleSnapshots(baselineSnapshot, currentSnapshot)
    if (diff) {
      const existingDiff = readChangeDiff(existing.bsale_change_diff)
      const wasFlagged = existing.has_bsale_change === true && existingDiff !== null
      const unchangedDiff = wasFlagged
        && existing.last_status === row.status
        && JSON.stringify(existingDiff) === JSON.stringify(diff)
      if (!unchangedDiff) {
        upserts.push({
          card_id: row.card_id,
          company_id: row.company_id,
          baseline_snapshot: baselineSnapshot,
          has_bsale_change: true,
          bsale_change_diff: diff,
          last_status: row.status,
          flagged_at: wasFlagged ? existing.flagged_at ?? checkedAt : checkedAt,
          last_checked_at: checkedAt,
        })
      }
      states.set(row.card_id, {
        has_bsale_change: true,
        bsale_change_diff: diff,
        bsale_change_previous_lines: baselineSnapshot.lines.map(normalizePreparationV2BsaleLine),
        bsale_change_current_lines: currentSnapshot.lines.map(normalizePreparationV2BsaleLine),
      })
    } else if (existing.has_bsale_change === true) {
      // Bsale volvió a coincidir con el baseline: se limpia la banderita.
      upserts.push({
        card_id: row.card_id,
        company_id: row.company_id,
        baseline_snapshot: currentSnapshot,
        has_bsale_change: false,
        bsale_change_diff: null,
        last_status: row.status,
        flagged_at: null,
        last_checked_at: checkedAt,
      })
      states.set(row.card_id, { has_bsale_change: false, bsale_change_diff: null })
    } else {
      // Sin diferencias relevantes (incluye cambio exclusivo de detail_id):
      // no se reescribe la fila; el baseline vigente sigue siendo equivalente.
      states.set(row.card_id, { has_bsale_change: false, bsale_change_diff: null })
    }
  }

  for (const batch of chunkValues(upserts, CHANGE_UPSERT_CHUNK_SIZE)) {
    const { error } = await db
      .schema('logistica')
      .from('sales_order_preparation_v2_bsale_state')
      .upsert(batch, { onConflict: 'card_id' })
    if (error) throw new Error(error.message)
  }

  return states
}

type PreparationV2CardRecord = {
  id: string
  company_id: string
  status: string
  bsale_nv_id: number
  current_bsale_nv_id: number | null
  bsale_nv_folio: string | null
  canonical_bsale_token: string | null
}

type PersistedPetgroupPreparationLine = {
  id: string
  company_id: string
  card_id: string
  bsale_nv_id: number
  bsale_detail_id: number
  bsale_variant_id: number | null
  sku: string | null
  product_name: string
  requested_quantity: number | string
  prepared_quantity: number | string | null
  line_status: string
  excluded_from_dispatch: boolean
  source_snapshot: Record<string, unknown> | null
  retired_at: string | null
}

function toFiniteNumberOrNull(value: unknown): number | null {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeComparableText(value: string | null | undefined): string {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es-CL')
}

function lineToSnapshotLine(line: PersistedPetgroupPreparationLine): PreparationV2BsaleSnapshotLine {
  return normalizePreparationV2BsaleLine({
    detailId: toFiniteNumberOrNull(line.bsale_detail_id),
    variantId: toFiniteNumberOrNull(line.bsale_variant_id),
    sku: line.sku,
    productName: line.product_name,
    quantity: toFiniteNumberOrNull(line.requested_quantity) ?? 0,
    unitNetValue: null,
    totalUnitValue: null,
    lineNetAmount: null,
    lineTaxAmount: null,
    lineGrossAmount: null,
    netDiscount: null,
  })
}

async function resolvePreparationV2CurrentNvId(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationV2CardRecord,
): Promise<number> {
  if (card.canonical_bsale_token) {
    const { data, error } = await db
      .schema('integraciones')
      .from('vw_bsale_sales_order_documents_canonical')
      .select('current_bsale_id')
      .eq('company_id', card.company_id)
      .eq('canonical_bsale_token', card.canonical_bsale_token)
      .maybeSingle()
    if (!error) {
      const currentId = toFiniteNumberOrNull((data as { current_bsale_id?: unknown } | null)?.current_bsale_id)
      if (currentId != null && Number.isSafeInteger(currentId) && currentId > 0) return currentId
    }
  }
  return toFiniteNumberOrNull(card.current_bsale_nv_id) ?? toFiniteNumberOrNull(card.bsale_nv_id) ?? 0
}

type PreparationV2CardCanonicalRow = {
  id: string
  company_id: string
  status: string
  closed_at: string | null
  canonical_bsale_token: string | null
  bsale_nv_id: number | string
  current_bsale_nv_id: number | string | null
  bsale_nv_folio: string | null
}

type PreparationV2CanonicalDocRef = {
  canonical_bsale_token: string
  current_bsale_id: number
  folio: number | string | null
}

/**
 * Sanea current_bsale_nv_id de tarjetas activas contra la vista canónica de
 * Bsale. Si Bsale reemplazó el documento físico manteniendo token/folio, la
 * tarjeta queda apuntando al documento vigente antes de consultar la vista
 * del tablero (evita IDs huérfanos y "Tarjeta no encontrada").
 */
async function reconcilePreparationV2CardsCanonicalNv(
  db: ReturnType<typeof createAdminClient>,
  cards: PreparationV2CardCanonicalRow[],
): Promise<boolean> {
  if (cards.length === 0) return false
  let changed = false

  const cardsByCompany = new Map<string, PreparationV2CardCanonicalRow[]>()
  for (const card of cards) {
    const list = cardsByCompany.get(card.company_id) ?? []
    list.push(card)
    cardsByCompany.set(card.company_id, list)
  }

  for (const [companyId, companyCards] of cardsByCompany.entries()) {
    const tokens = [...new Set(companyCards
      .map(card => card.canonical_bsale_token)
      .filter((token): token is string => typeof token === 'string' && token.trim().length > 0))]
    const docsByToken = new Map<string, PreparationV2CanonicalDocRef>()

    for (const batch of chunkValues(tokens, CHANGE_QUERY_CHUNK_SIZE)) {
      const { data, error } = await db
        .schema('integraciones')
        .from('vw_bsale_sales_order_documents_canonical')
        .select('canonical_bsale_token, current_bsale_id, folio')
        .eq('company_id', companyId)
        .in('canonical_bsale_token', batch)
      if (error) throw new Error(`No se pudo resolver el documento canónico Bsale: ${error.message}`)
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        const token = typeof row.canonical_bsale_token === 'string' ? row.canonical_bsale_token : ''
        const currentId = toFiniteNumberOrNull(row.current_bsale_id)
        if (!token || currentId == null || !Number.isSafeInteger(currentId) || currentId <= 0) continue
        docsByToken.set(token, {
          canonical_bsale_token: token,
          current_bsale_id: currentId,
          folio: row.folio == null ? null : (Number.isFinite(Number(row.folio)) ? Number(row.folio) : String(row.folio)),
        })
      }
    }

    const cardsNeedingFolioLookup = companyCards.filter(card => (
      !card.canonical_bsale_token || !docsByToken.has(card.canonical_bsale_token)
    ))
    const folios = [...new Set(cardsNeedingFolioLookup
      .map(card => Number(card.bsale_nv_folio))
      .filter(value => Number.isFinite(value) && Number.isSafeInteger(value) && value > 0))]
    const docsByFolio = new Map<number, PreparationV2CanonicalDocRef | null>()

    for (const batch of chunkValues(folios, CHANGE_QUERY_CHUNK_SIZE)) {
      const { data, error } = await db
        .schema('integraciones')
        .from('vw_bsale_sales_order_documents_canonical')
        .select('canonical_bsale_token, current_bsale_id, folio')
        .eq('company_id', companyId)
        .in('folio', batch)
      if (error) {
        console.error('[reconcilePreparationV2CardsCanonicalNv] folio lookup error:', error)
        continue
      }
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        const folio = toFiniteNumberOrNull(row.folio)
        const token = typeof row.canonical_bsale_token === 'string' ? row.canonical_bsale_token : ''
        const currentId = toFiniteNumberOrNull(row.current_bsale_id)
        if (folio == null || !token || currentId == null || !Number.isSafeInteger(currentId) || currentId <= 0) continue
        // Sólo es fallback inequívoco si el folio devuelve una única identidad.
        const existing = docsByFolio.get(folio)
        if (existing === null || (existing && existing.canonical_bsale_token !== token)) {
          docsByFolio.set(folio, null)
        } else {
          docsByFolio.set(folio, { canonical_bsale_token: token, current_bsale_id: currentId, folio })
        }
      }
    }

    for (const card of companyCards) {
      let resolved: PreparationV2CanonicalDocRef | undefined
      if (card.canonical_bsale_token) {
        resolved = docsByToken.get(card.canonical_bsale_token)
      }
      let usedFolioFallback = false
      if (!resolved) {
        const folio = Number(card.bsale_nv_folio)
        if (Number.isFinite(folio)) {
          const byFolio = docsByFolio.get(folio) ?? undefined
          if (byFolio) {
            resolved = byFolio
            usedFolioFallback = true
          }
        }
      }
      if (!resolved) continue

      const currentNvId = toFiniteNumberOrNull(card.current_bsale_nv_id)
      const shouldUpdateCurrent = currentNvId !== resolved.current_bsale_id
      const shouldUpdateToken = Boolean(
        resolved.canonical_bsale_token
        && (!card.canonical_bsale_token || (usedFolioFallback && card.canonical_bsale_token !== resolved.canonical_bsale_token)),
      )
      if (!shouldUpdateCurrent && !shouldUpdateToken) continue

      const updatePayload: Record<string, unknown> = {
        current_bsale_nv_id: resolved.current_bsale_id,
        updated_at: new Date().toISOString(),
      }
      if (shouldUpdateToken) updatePayload.canonical_bsale_token = resolved.canonical_bsale_token

      const { data: updated, error: updateError } = await db
        .schema('logistica')
        .from('sales_order_preparation_cards')
        .update(updatePayload)
        .eq('id', card.id)
        .eq('company_id', card.company_id)
        .select('id')
        .maybeSingle()
      if (updateError) {
        console.error('[reconcilePreparationV2CardsCanonicalNv] card update error:', {
          cardId: card.id,
          message: updateError.message,
        })
        continue
      }
      if (updated) {
        changed = true
        card.current_bsale_nv_id = resolved.current_bsale_id
        if (shouldUpdateToken) card.canonical_bsale_token = resolved.canonical_bsale_token
      }
    }
  }
  return changed
}

async function reconcilePreparationV2BoardCardsCanonicalNv(
  db: ReturnType<typeof createAdminClient>,
  companyId?: string | null,
): Promise<boolean> {
  try {
    let query = db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .select('id, company_id, status, closed_at, canonical_bsale_token, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio')
      .is('closed_at', null)
      .in('status', ['PENDING_ROUTE_PREP', 'IN_PREPARATION', 'IN_AUDIT', 'AUDITED', 'READY_TO_INVOICE', 'INVOICED_READY_FOR_ROUTE'])
    if (companyId) query = query.eq('company_id', companyId)
    const { data, error } = await query
    if (error) {
      console.error('[reconcilePreparationV2BoardCardsCanonicalNv] card lookup error:', error)
      return false
    }
    return await reconcilePreparationV2CardsCanonicalNv(db, (data ?? []) as PreparationV2CardCanonicalRow[])
  } catch (error) {
    console.error('[reconcilePreparationV2BoardCardsCanonicalNv] unexpected error:', error)
    return false
  }
}

async function loadAndHealPreparationV2CardCanonicalNvById(
  db: ReturnType<typeof createAdminClient>,
  cardId: string,
  companyId?: string | null,
): Promise<{ card: PreparationV2CardCanonicalRow | null; error: string | null }> {
  if (!cardId) return { card: null, error: 'Tarjeta inválida.' }
  const { data, error } = await db
    .schema('logistica')
    .from('sales_order_preparation_cards')
    .select('id, company_id, status, closed_at, canonical_bsale_token, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio')
    .eq('id', cardId)
    .maybeSingle()
  if (error) return { card: null, error: error.message }
  if (!data) {
    return {
      card: null,
      error: 'Tarjeta no encontrada. Actualiza el tablero para refrescar los datos.',
    }
  }
  const card = data as PreparationV2CardCanonicalRow
  if (companyId && card.company_id !== companyId) {
    return { card: null, error: 'Tarjeta no disponible.' }
  }
  try {
    await reconcilePreparationV2CardsCanonicalNv(db, [card])
  } catch (reconcileError) {
    console.error('[loadAndHealPreparationV2CardCanonicalNvById] reconcile error:', reconcileError)
  }
  return { card, error: null }
}

async function loadPreparationV2ActiveLines(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationV2CardRecord,
): Promise<PersistedPetgroupPreparationLine[]> {
  const { data, error } = await db
    .schema('logistica')
    .from('sales_order_preparation_lines')
    .select('id, company_id, card_id, bsale_nv_id, bsale_detail_id, bsale_variant_id, sku, product_name, requested_quantity, prepared_quantity, line_status, excluded_from_dispatch, source_snapshot, retired_at')
    .eq('company_id', card.company_id)
    .eq('card_id', card.id)
    .is('retired_at', null)
    .order('bsale_detail_id', { ascending: true })
  if (error) throw new Error(`No se pudieron cargar las líneas de la tarjeta: ${error.message}`)
  return (data ?? []) as PersistedPetgroupPreparationLine[]
}

function buildPreparationV2LineSourceSnapshot(
  line: PreparationV2BsaleSnapshotLine,
  snapshot: PreparationV2BsaleSnapshot,
  card: PreparationV2CardRecord,
  currentNvId: number,
): Record<string, unknown> {
  const productName = line.productName || 'Producto sin descripción'
  return {
    company_id: card.company_id,
    card_id: card.id,
    nv_bsale_id: currentNvId,
    nv_folio: snapshot.header.folio ?? card.bsale_nv_folio ?? null,
    detail_id: line.detailId ?? null,
    detailId: line.detailId ?? null,
    variant_id: line.variantId ?? null,
    variantId: line.variantId ?? null,
    sku: line.sku ?? null,
    product_name: productName,
    productName,
    quantity: line.quantity,
    unit_value: line.unitNetValue,
    unit_net_value: line.unitNetValue,
    total_unit_value: line.totalUnitValue,
    line_net_amount: line.lineNetAmount,
    line_tax_amount: line.lineTaxAmount,
    line_gross_amount: line.lineGrossAmount,
    net_discount: line.netDiscount,
    special: false,
  }
}

function buildPseudoBaselineFromActiveLines(
  currentSnapshot: PreparationV2BsaleSnapshot,
  activeLines: PersistedPetgroupPreparationLine[],
): PreparationV2BsaleSnapshot {
  const existingSnapshots = activeLines.map(lineToSnapshotLine)
  const currentSnapshots = currentSnapshot.lines.map(normalizePreparationV2BsaleLine)
  const pairs = matchPreparationV2BsaleLinePairs(existingSnapshots, currentSnapshots)
  const currentIndexByExistingIndex = new Map(pairs.map(pair => [pair.previousIndex, pair.currentIndex]))

  return {
    schemaVersion: currentSnapshot.schemaVersion,
    header: currentSnapshot.header,
    lines: existingSnapshots.map((existing, index) => {
      const currentIndex = currentIndexByExistingIndex.get(index)
      const currentMatch = currentIndex == null ? null : currentSnapshots[currentIndex]
      return normalizePreparationV2BsaleLine({
        ...existing,
        unitNetValue: currentMatch?.unitNetValue ?? null,
        totalUnitValue: currentMatch?.totalUnitValue ?? null,
        lineNetAmount: currentMatch?.lineNetAmount ?? null,
        lineTaxAmount: currentMatch?.lineTaxAmount ?? null,
        lineGrossAmount: currentMatch?.lineGrossAmount ?? null,
        netDiscount: currentMatch?.netDiscount ?? null,
      })
    }),
  }
}

function existingLineMatchesCurrentTarget(
  line: PersistedPetgroupPreparationLine,
  target: PreparationV2BsaleSnapshotLine,
): boolean {
  const existingVariantId = toFiniteNumberOrNull(line.bsale_variant_id)
  const existingQuantity = toFiniteNumberOrNull(line.requested_quantity) ?? 0
  const variantMatches = existingVariantId == null || target.variantId == null
    ? true
    : existingVariantId === target.variantId
  const productNameMatches = normalizeComparableText(line.product_name) === normalizeComparableText(target.productName)
    || arePreparationV2ProductNamesCompatible(line.product_name, target.productName)
  return variantMatches
    && normalizeComparableText(line.sku) === normalizeComparableText(target.sku)
    && productNameMatches
    && existingQuantity === target.quantity
}

async function syncPreparationV2OpenAuditAfterAccept(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationV2CardRecord,
  currentNvId: number,
  nowIso: string,
): Promise<void> {
  if (card.status !== 'IN_AUDIT') return

  const { data: auditData, error: auditError } = await db
    .schema('logistica')
    .from('sales_order_audits')
    .select('id, bsale_nv_id')
    .eq('company_id', card.company_id)
    .eq('card_id', card.id)
    .eq('status', 'OPEN')
    .order('cycle_no', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (auditError) {
    throw new Error(`No se pudo consultar la auditoría abierta: ${auditError.message}`)
  }
  if (!auditData) return

  const auditRow = auditData as { id: string; bsale_nv_id?: unknown }
  const auditId = String(auditRow.id)
  const [auditLinesResult, activeLines] = await Promise.all([
    db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .select('id, preparation_line_id, bsale_detail_id, bsale_variant_id, sku, product_name, requested_quantity_snapshot, prepared_quantity_snapshot, excluded_from_dispatch_snapshot, audit_quantity, line_status, confirmed_by, confirmed_at')
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('audit_id', auditId),
    loadPreparationV2ActiveLines(db, card),
  ])
  if (auditLinesResult.error) {
    throw new Error(`No se pudieron consultar las líneas de auditoría abierta: ${auditLinesResult.error.message}`)
  }

  const activeById = new Map(activeLines.map(line => [String(line.id), line]))
  const auditRows = (auditLinesResult.data ?? []) as Array<Record<string, unknown>>
  const existingByPrepId = new Map<string, Record<string, unknown>>()
  for (const row of auditRows) {
    existingByPrepId.set(String(row.preparation_line_id), row)
  }

  for (const row of auditRows) {
    const auditLineId = String(row.id)
    const prepLine = activeById.get(String(row.preparation_line_id))
    if (!prepLine) {
      // La línea eliminada sale del snapshot de la auditoría activa. El
      // historial de preparación (retired_at) y los ciclos completados se conservan.
      const { error: deleteError } = await db
        .schema('logistica')
        .from('sales_order_audit_lines')
        .delete()
        .eq('id', auditLineId)
        .eq('company_id', card.company_id)
        .eq('audit_id', auditId)
        .eq('card_id', card.id)
      if (deleteError) {
        throw new Error(`No se pudo retirar la línea eliminada de la auditoría activa: ${deleteError.message}`)
      }
      continue
    }

    const previousRequested = toFiniteNumberOrNull(row.requested_quantity_snapshot) ?? 0
    const nextRequested = toFiniteNumberOrNull(prepLine.requested_quantity) ?? 0
    const previousVariant = toFiniteNumberOrNull(row.bsale_variant_id)
    const nextVariant = toFiniteNumberOrNull(prepLine.bsale_variant_id)
    const previousSku = typeof row.sku === 'string' ? row.sku : null
    const sameProduct = previousVariant === nextVariant
      && normalizeComparableText(previousSku) === normalizeComparableText(prepLine.sku)
    const preserveAudit = sameProduct && previousRequested === nextRequested
    const nextPrepared = toFiniteNumberOrNull(prepLine.prepared_quantity) ?? 0
    const previousPreparedSnapshot = toFiniteNumberOrNull(row.prepared_quantity_snapshot) ?? 0
    const previousLineStatus = String(row.line_status ?? 'PENDING')

    const updatePayload: Record<string, unknown> = {
      bsale_detail_id: Number(prepLine.bsale_detail_id),
      bsale_variant_id: prepLine.bsale_variant_id,
      sku: prepLine.sku,
      product_name: prepLine.product_name || 'Producto sin descripción',
      requested_quantity_snapshot: nextRequested,
      prepared_quantity_snapshot: preserveAudit
        ? (previousLineStatus === 'PENDING'
            ? nextPrepared
            : previousPreparedSnapshot)
        : nextPrepared,
      excluded_from_dispatch_snapshot: Boolean(prepLine.excluded_from_dispatch),
      updated_at: nowIso,
    }

    if (!preserveAudit) {
      updatePayload.audit_quantity = null
      updatePayload.line_status = 'PENDING'
      updatePayload.confirmed_by = null
      updatePayload.confirmed_at = null
      const { error: supersedeError } = await db
        .schema('logistica')
        .from('sales_order_audit_incidents')
        .update({ status: 'SUPERSEDED', updated_at: nowIso })
        .eq('company_id', card.company_id)
        .eq('audit_id', auditId)
        .eq('audit_line_id', auditLineId)
        .eq('status', 'OPEN')
      if (supersedeError) {
        throw new Error(`No se pudieron actualizar incidencias de auditoría: ${supersedeError.message}`)
      }
    }

    const { error: updateError } = await db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .update(updatePayload)
      .eq('id', auditLineId)
      .eq('company_id', card.company_id)
      .eq('audit_id', auditId)
      .eq('card_id', card.id)
    if (updateError) {
      throw new Error(`No se pudo sincronizar la línea de auditoría ${String(row.bsale_detail_id ?? '')}: ${updateError.message}`)
    }
  }

  const newAuditRows = activeLines
    .filter(line => !existingByPrepId.has(String(line.id)))
    .map(line => ({
      company_id: card.company_id,
      audit_id: auditId,
      card_id: card.id,
      preparation_line_id: line.id,
      bsale_detail_id: Number(line.bsale_detail_id),
      bsale_variant_id: line.bsale_variant_id,
      sku: line.sku,
      product_name: line.product_name || 'Producto sin descripción',
      requested_quantity_snapshot: toFiniteNumberOrNull(line.requested_quantity) ?? 0,
      prepared_quantity_snapshot: toFiniteNumberOrNull(line.prepared_quantity) ?? 0,
      excluded_from_dispatch_snapshot: Boolean(line.excluded_from_dispatch),
      audit_quantity: null,
      line_status: 'PENDING',
      confirmed_by: null,
      confirmed_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    }))
  if (newAuditRows.length > 0) {
    const { error: insertError } = await db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .insert(newAuditRows)
    if (insertError) {
      throw new Error(`No se pudieron agregar las líneas nuevas a la auditoría abierta: ${insertError.message}`)
    }
  }

  const auditUpdate: Record<string, unknown> = { updated_at: nowIso }
  if (toFiniteNumberOrNull(auditRow.bsale_nv_id) !== currentNvId) {
    auditUpdate.bsale_nv_id = currentNvId
  }
  const { error: auditUpdateError } = await db
    .schema('logistica')
    .from('sales_order_audits')
    .update(auditUpdate)
    .eq('id', auditId)
    .eq('company_id', card.company_id)
    .eq('status', 'OPEN')
  if (auditUpdateError) {
    throw new Error(`No se pudo actualizar la sesión de auditoría abierta: ${auditUpdateError.message}`)
  }
}

async function reopenPreparationV2AuditAfterBsaleAccept(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationV2CardRecord,
  currentNvId: number,
  nowIso: string,
  actorUserId: string,
): Promise<{ auditId: string; cycleNo: number }> {
  const { data: latestAuditData, error: latestAuditError } = await db
    .schema('logistica')
    .from('sales_order_audits')
    .select('id, cycle_no, status, assigned_auditor_user_id, prepared_by_user_id_snapshot')
    .eq('company_id', card.company_id)
    .eq('card_id', card.id)
    .order('cycle_no', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (latestAuditError) {
    throw new Error(`No se pudo consultar la última auditoría de la tarjeta: ${latestAuditError.message}`)
  }
  const previousAudit = latestAuditData as {
    id: string
    cycle_no?: number | string | null
    status?: string | null
    assigned_auditor_user_id?: string | null
    prepared_by_user_id_snapshot?: string | null
  } | null
  const previousAuditId = previousAudit ? String(previousAudit.id) : null
  const nextCycle = (toFiniteNumberOrNull(previousAudit?.cycle_no) ?? 0) + 1

  const [previousLinesResult, activeLines] = await Promise.all([
    previousAuditId
      ? db
          .schema('logistica')
          .from('sales_order_audit_lines')
          .select('id, preparation_line_id, bsale_variant_id, sku, requested_quantity_snapshot, prepared_quantity_snapshot, audit_quantity, line_status, confirmed_by, confirmed_at')
          .eq('company_id', card.company_id)
          .eq('card_id', card.id)
          .eq('audit_id', previousAuditId)
      : Promise.resolve({ data: [], error: null }),
    loadPreparationV2ActiveLines(db, card),
  ])
  if (previousLinesResult.error) {
    throw new Error(`No se pudieron cargar las líneas de la auditoría anterior: ${previousLinesResult.error.message}`)
  }

  const previousRows = (previousLinesResult.data ?? []) as Array<Record<string, unknown>>
  const previousByPrepId = new Map<string, Record<string, unknown>>()
  const previousByProductKey = new Map<string, Record<string, unknown>>()
  for (const row of previousRows) {
    previousByPrepId.set(String(row.preparation_line_id), row)
    const key = `${toFiniteNumberOrNull(row.bsale_variant_id) ?? ''}:${normalizeComparableText(row.sku == null ? null : String(row.sku))}`
    if (!previousByProductKey.has(key)) previousByProductKey.set(key, row)
  }

  const { data: newAuditData, error: newAuditError } = await db
    .schema('logistica')
    .from('sales_order_audits')
    .insert({
      company_id: card.company_id,
      card_id: card.id,
      bsale_nv_id: currentNvId,
      bsale_nv_folio: card.bsale_nv_folio,
      cycle_no: nextCycle,
      status: 'OPEN',
      assigned_auditor_user_id: actorUserId,
      locked_by_user_id: actorUserId,
      locked_at: nowIso,
      prepared_by_user_id_snapshot: previousAudit?.prepared_by_user_id_snapshot ?? null,
      created_by: actorUserId,
      started_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('id')
    .maybeSingle()
  if (newAuditError || !newAuditData) {
    throw new Error(newAuditError?.message ?? 'No se pudo reabrir la auditoría para los cambios Bsale.')
  }
  const auditId = String((newAuditData as { id: string }).id)
  const usedPreviousIds = new Set<string>()
  const auditLineRows = activeLines.map(prepLine => {
    const nextRequested = toFiniteNumberOrNull(prepLine.requested_quantity) ?? 0
    const nextPrepared = toFiniteNumberOrNull(prepLine.prepared_quantity) ?? 0
    const productKey = `${toFiniteNumberOrNull(prepLine.bsale_variant_id) ?? ''}:${normalizeComparableText(prepLine.sku)}`
    let previous = previousByPrepId.get(String(prepLine.id)) ?? null
    if (!previous) {
      const candidate = previousByProductKey.get(productKey)
      if (candidate && !usedPreviousIds.has(String(candidate.id))) previous = candidate
    }
    if (previous) usedPreviousIds.add(String(previous.id))

    const previousRequested = toFiniteNumberOrNull(previous?.requested_quantity_snapshot) ?? 0
    const previousVariant = toFiniteNumberOrNull(previous?.bsale_variant_id)
    const sameProduct = Boolean(previous)
      && previousVariant === toFiniteNumberOrNull(prepLine.bsale_variant_id)
      && normalizeComparableText(previous?.sku == null ? null : String(previous.sku)) === normalizeComparableText(prepLine.sku)
    const preserveAudit = Boolean(previous) && sameProduct && previousRequested === nextRequested
    const previousStatus = preserveAudit ? String(previous?.line_status ?? 'PENDING') : 'PENDING'
    const previousAuditQuantity = preserveAudit ? toFiniteNumberOrNull(previous?.audit_quantity) : null
    const previousPreparedSnapshot = toFiniteNumberOrNull(previous?.prepared_quantity_snapshot) ?? nextPrepared
    const lineStatus = previousStatus === 'PENDING' ? 'PENDING' : (previousStatus === 'CONFIRMED' ? 'CONFIRMED' : 'INCIDENT')
    const auditQuantity = lineStatus === 'PENDING' ? null : previousAuditQuantity
    const preparedSnapshot = lineStatus === 'CONFIRMED'
      ? (auditQuantity ?? previousPreparedSnapshot)
      : (lineStatus === 'PENDING' ? nextPrepared : previousPreparedSnapshot)

    return {
      company_id: card.company_id,
      audit_id: auditId,
      card_id: card.id,
      preparation_line_id: prepLine.id,
      bsale_detail_id: Number(prepLine.bsale_detail_id),
      bsale_variant_id: prepLine.bsale_variant_id,
      sku: prepLine.sku,
      product_name: prepLine.product_name || 'Producto sin descripción',
      requested_quantity_snapshot: nextRequested,
      prepared_quantity_snapshot: preparedSnapshot,
      excluded_from_dispatch_snapshot: Boolean(prepLine.excluded_from_dispatch),
      audit_quantity: auditQuantity,
      line_status: lineStatus,
      confirmed_by: lineStatus === 'PENDING' ? null : (previous?.confirmed_by ?? null),
      confirmed_at: lineStatus === 'PENDING' ? null : (previous?.confirmed_at ?? null),
      created_at: nowIso,
      updated_at: nowIso,
    }
  })

  if (auditLineRows.length > 0) {
    const { error: linesInsertError } = await db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .insert(auditLineRows)
    if (linesInsertError) {
      throw new Error(`No se pudieron crear las líneas de la nueva auditoría: ${linesInsertError.message}`)
    }
  }

  const { error: cardReopenError } = await db
    .schema('logistica')
    .from('sales_order_preparation_cards')
    .update({
      status: 'IN_AUDIT',
      locked_by_user_id: null,
      locked_at: null,
      last_moved_by: actorUserId,
      last_moved_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', card.id)
    .eq('company_id', card.company_id)
  if (cardReopenError) {
    throw new Error(`No se pudo devolver la tarjeta a En auditoría: ${cardReopenError.message}`)
  }

  const { error: movementError } = await db
    .schema('logistica')
    .from('sales_order_preparation_movements')
    .insert({
      company_id: card.company_id,
      card_id: card.id,
      from_status: card.status,
      to_status: 'IN_AUDIT',
      moved_by: actorUserId,
      movement_source: 'USER',
      observation: 'Reapertura automática de auditoría por cambios Bsale aceptados.',
      metadata: {
        event: 'V2_REOPENED_FOR_BSALE_CHANGE',
        source: 'PREPARATION_V2',
        audit_id: auditId,
        previous_audit_id: previousAuditId,
        cycle_no: nextCycle,
      },
      created_at: nowIso,
    })
  if (movementError) {
    console.error('[reopenPreparationV2AuditAfterBsaleAccept] movement log error:', movementError)
  }

  return { auditId, cycleNo: nextCycle }
}

type ClosedAuditRecord = {
  id: string
  cycle_no: number | null
  status: string
  bsale_nv_id: number | null
}

type ClosedAuditVerificationRecord = {
  id: string
  status: string | null
  is_current: boolean | null
  canonical_bsale_token: string | null
  current_bsale_nv_id: number | string | null
  snapshot: Record<string, unknown> | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asPreparationCommercialVersion(value: unknown): {
  identity: unknown
  lines: unknown[]
  [key: string]: unknown
} | null {
  const record = asRecord(value)
  if (!record || !Array.isArray(record.lines) || record.identity == null) return null
  return record as { identity: unknown; lines: unknown[]; [key: string]: unknown }
}

function isPreparationV2ClosedAuditVerificationValid(params: {
  audit: ClosedAuditRecord | null
  verification: ClosedAuditVerificationRecord | null
  canonicalToken: string | null
  currentNvId: number
}): boolean {
  const { audit, verification, canonicalToken, currentNvId } = params
  if (!audit || !verification) return false
  if (verification.is_current !== true || verification.status !== 'READY_TO_INVOICE') return false
  if (!canonicalToken || String(verification.canonical_bsale_token ?? '') !== canonicalToken) return false
  if (Number(verification.current_bsale_nv_id) !== currentNvId) return false
  const snapshot = asRecord(verification.snapshot)
  const currentVersion = asRecord(snapshot?.currentVersion)
  const identity = asRecord(currentVersion?.identity)
  const comparison = asRecord(snapshot?.comparison)
  const sourceDocument = asRecord(currentVersion?.sourceDocument)
  if (!snapshot || !currentVersion || !identity || !comparison) return false
  if (Number(currentVersion.physicalId) !== currentNvId) return false
  if (String(identity.canonicalToken ?? '') !== canonicalToken) return false
  if (Number(identity.currentBsaleId) !== currentNvId) return false
  if (String(identity.historicalBsaleId ?? '') !== String(audit.bsale_nv_id ?? '')) return false
  if (!sourceDocument || Number(sourceDocument.id) !== currentNvId) return false
  if (!Array.isArray(currentVersion.sourceDetails) || currentVersion.sourceDetails.length === 0) return false
  if (comparison.status !== 'READY_TO_INVOICE') return false
  if (!Array.isArray(comparison.differences) || comparison.differences.length > 0) return false
  return true
}

async function loadPreparationV2LatestClosedAudit(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  cardId: string,
): Promise<ClosedAuditRecord | null> {
  const { data, error } = await db
    .schema('logistica')
    .from('sales_order_audits')
    .select('id, cycle_no, status, bsale_nv_id')
    .eq('company_id', companyId)
    .eq('card_id', cardId)
    .in('status', ['COMPLETED', 'CLOSED'])
    .order('cycle_no', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`No se pudo consultar la auditoría cerrada vigente: ${error.message}`)
  if (!data) return null
  const row = data as { id?: unknown; cycle_no?: unknown; status?: unknown; bsale_nv_id?: unknown }
  return {
    id: String(row.id ?? ''),
    cycle_no: toFiniteNumberOrNull(row.cycle_no),
    status: String(row.status ?? ''),
    bsale_nv_id: toFiniteNumberOrNull(row.bsale_nv_id),
  }
}

async function loadPreparationV2CurrentClosedAuditVerification(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  cardId: string,
  auditId: string,
): Promise<ClosedAuditVerificationRecord | null> {
  const { data, error } = await db
    .schema('logistica')
    .from('sales_order_audit_commercial_verifications')
    .select('id, status, is_current, canonical_bsale_token, current_bsale_nv_id, snapshot')
    .eq('company_id', companyId)
    .eq('card_id', cardId)
    .eq('audit_id', auditId)
    .eq('is_current', true)
    .order('verified_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`No se pudo consultar la verificación comercial vigente: ${error.message}`)
  if (!data) return null
  const row = data as Record<string, unknown>
  return {
    id: String(row.id ?? ''),
    status: row.status == null ? null : String(row.status),
    is_current: row.is_current === true,
    canonical_bsale_token: row.canonical_bsale_token == null ? null : String(row.canonical_bsale_token),
    current_bsale_nv_id: row.current_bsale_nv_id as number | string | null,
    snapshot: asRecord(row.snapshot),
  }
}

async function verifyPreparationV2ClosedAuditLive(params: {
  db: ReturnType<typeof createAdminClient>
  companyId: string
  card: PreparationV2CardRecord
  audit: ClosedAuditRecord
  currentNvId: number
}): Promise<
  | {
      ok: true
      audit: ClosedAuditRecord
      snapshot: Record<string, unknown>
      fingerprint: string
    }
  | { ok: false; error: string }
> {
  const { db, companyId, card, audit, currentNvId } = params
  try {
    const [providerModule, auditVerificationModule, { data: auditLines, error: auditLinesError }, { data: storedVersion, error: versionError }] = await Promise.all([
      import('@/lib/logistica/preparation-commercial-bsale-provider'),
      import('@/lib/logistica/preparation-audit-commercial-verification'),
      db
        .schema('logistica')
        .from('sales_order_audit_lines')
        .select('bsale_detail_id, bsale_variant_id, sku, product_name, audit_quantity')
        .eq('company_id', companyId)
        .eq('card_id', card.id)
        .eq('audit_id', audit.id)
        .order('bsale_detail_id', { ascending: true }),
      db
        .schema('logistica')
        .from('sales_order_preparation_commercial_versions')
        .select('version_snapshot')
        .eq('company_id', companyId)
        .eq('card_id', card.id)
        .order('sequence_no', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ])
    if (auditLinesError) return { ok: false, error: `No se pudieron cargar las líneas auditadas: ${auditLinesError.message}` }
    if (versionError) return { ok: false, error: `No se pudo cargar la versión comercial aceptada: ${versionError.message}` }
    if (!auditLines?.length) return { ok: false, error: 'La auditoría cerrada no tiene líneas para verificar comercialmente.' }
    const auditedLines = (auditLines as Array<Record<string, unknown>>).map(line => ({
      bsale_detail_id: Number(line.bsale_detail_id),
      bsale_variant_id: line.bsale_variant_id == null ? null : Number(line.bsale_variant_id),
      sku: line.sku == null ? null : String(line.sku),
      product_name: String(line.product_name ?? ''),
      audit_quantity: toFiniteNumberOrNull(line.audit_quantity) ?? NaN,
    }))
    if (auditedLines.some(line => !Number.isFinite(line.audit_quantity))) {
      return { ok: false, error: 'La auditoría cerrada tiene líneas sin cantidad auditada válida.' }
    }
    const auditNvId = audit.bsale_nv_id ?? toFiniteNumberOrNull(card.bsale_nv_id) ?? currentNvId
    const provider = providerModule.createBsalePreparationCommercialProvider()
    const liveCurrent = await provider.getCurrentVersion({
      companyId,
      cardId: card.id,
      status: card.status,
      canonicalToken: card.canonical_bsale_token,
      historicalBsaleId: auditNvId,
      currentBsaleId: currentNvId,
      folio: card.bsale_nv_folio,
    }, AbortSignal.timeout(30_000))
    if (Number(liveCurrent.physicalId) !== currentNvId) {
      return {
        ok: false,
        error: `La NV vigente en Bsale (${liveCurrent.physicalId}) no coincide con la versión canónica del espejo (${currentNvId}). Actualiza desde Bsale antes de aceptar.`,
      }
    }
    const acceptedVersion = asPreparationCommercialVersion(
      (storedVersion as { version_snapshot?: unknown } | null)?.version_snapshot,
    )
    const comparison = auditVerificationModule.compareAuditedCommercialLines(
      auditedLines,
      liveCurrent,
      acceptedVersion as Parameters<typeof auditVerificationModule.compareAuditedCommercialLines>[2],
    )
    if (comparison.status !== 'READY_TO_INVOICE' || comparison.differences.length > 0) {
      const detail = comparison.differences
        .slice(0, 4)
        .map(difference => difference.message)
        .join(' · ')
      return {
        ok: false,
        error: `La verificación comercial automática detectó diferencias contra la auditoría ciclo ${audit.cycle_no ?? '—'}: ${detail || 'diferencias comerciales sin detallar.'}`,
      }
    }
    const normalizedCurrentVersion = {
      ...liveCurrent,
      identity: {
        ...liveCurrent.identity,
        canonicalToken: card.canonical_bsale_token,
        historicalBsaleId: auditNvId,
        currentBsaleId: currentNvId,
        folio: card.bsale_nv_folio ?? liveCurrent.identity.folio ?? null,
      },
    }
    const snapshot: Record<string, unknown> = {
      cardId: card.id,
      auditId: audit.id,
      identity: {
        companyId,
        cardId: card.id,
        status: card.status,
        canonicalToken: card.canonical_bsale_token,
        historicalBsaleId: auditNvId,
        currentBsaleId: currentNvId,
        folio: card.bsale_nv_folio,
      },
      auditedLines,
      acceptedVersion,
      currentVersion: normalizedCurrentVersion,
      comparison,
      status: 'READY_TO_INVOICE',
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
    return { ok: true, audit, snapshot, fingerprint }
  } catch (error) {
    return {
      ok: false,
      error: `No se pudo completar la verificación comercial automática contra Bsale: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function recordPreparationV2CommercialRecovery(params: {
  db: ReturnType<typeof createAdminClient>
  companyId: string
  card: PreparationV2CardRecord
  audit: ClosedAuditRecord
  currentNvId: number
  snapshot: Record<string, unknown>
  fingerprint: string
}): Promise<{ id: string | null; status: string }> {
  const { db, companyId, card, audit, currentNvId, snapshot, fingerprint } = params
  const { data, error } = await db
    .schema('logistica')
    .rpc('record_sales_order_audit_commercial_recovery_v1', {
      p_company_id: companyId,
      p_card_id: card.id,
      p_audit_id: audit.id,
      p_status: 'READY_TO_INVOICE',
      p_current_bsale_nv_id: currentNvId,
      p_canonical_bsale_token: card.canonical_bsale_token,
      p_reason: 'COMMERCIAL_MATCHED',
      p_fingerprint: fingerprint,
      p_snapshot: snapshot,
      p_differences: [],
    })
  if (error || !data) {
    throw new Error(error?.message ?? 'No se pudo registrar la verificación comercial recuperada.')
  }
  const result = data as { id?: unknown; status?: unknown }
  const status = String(result.status ?? '')
  if (status !== 'READY_TO_INVOICE') {
    throw new Error(`La verificación comercial automática terminó en estado ${status || 'desconocido'}.`)
  }
  return { id: result.id == null ? null : String(result.id), status }
}

async function recordPreparationV2ClosedAuditCommercialVerification(params: {
  db: ReturnType<typeof createAdminClient>
  companyId: string
  card: PreparationV2CardRecord
  audit?: ClosedAuditRecord | null
  currentNvId?: number
}): Promise<
  | { ok: true; auditId: string; verificationId: string | null; alreadyValid: boolean }
  | { ok: false; auditId: string | null; error: string }
> {
  const { db, companyId, card } = params
  const audit = params.audit ?? await loadPreparationV2LatestClosedAudit(db, companyId, card.id)
  if (!audit) {
    return {
      ok: false,
      auditId: null,
      error: 'No se encontró una auditoría cerrada vigente para verificar comercialmente la NV.',
    }
  }
  const currentNvId = params.currentNvId ?? await resolvePreparationV2CurrentNvId(db, card)
  if (!Number.isSafeInteger(currentNvId) || currentNvId <= 0) {
    return {
      ok: false,
      auditId: audit.id,
      error: 'No se encontró la Nota de Venta vigente en el espejo Bsale.',
    }
  }
  const currentVerification = await loadPreparationV2CurrentClosedAuditVerification(
    db,
    companyId,
    card.id,
    audit.id,
  )
  if (isPreparationV2ClosedAuditVerificationValid({
    audit,
    verification: currentVerification,
    canonicalToken: card.canonical_bsale_token,
    currentNvId,
  })) {
    return {
      ok: true,
      auditId: audit.id,
      verificationId: currentVerification?.id ?? null,
      alreadyValid: true,
    }
  }
  const liveVerification = await verifyPreparationV2ClosedAuditLive({
    db,
    companyId,
    card,
    audit,
    currentNvId,
  })
  if (!liveVerification.ok) {
    return { ok: false, auditId: audit.id, error: liveVerification.error }
  }
  const recovery = await recordPreparationV2CommercialRecovery({
    db,
    companyId,
    card,
    audit: liveVerification.audit,
    currentNvId,
    snapshot: liveVerification.snapshot,
    fingerprint: liveVerification.fingerprint,
  })
  return {
    ok: true,
    auditId: audit.id,
    verificationId: recovery.id,
    alreadyValid: false,
  }
}

async function ensurePreparationV2CompletedSyncRun(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  documentId: number,
): Promise<string> {
  const { data: document, error: documentError } = await db
    .schema('integraciones')
    .from('bsale_documents')
    .select('bsale_id, bsale_sync_run_id')
    .eq('company_id', companyId)
    .eq('bsale_id', documentId)
    .maybeSingle()
  if (documentError) throw new Error(`No se pudo consultar el documento espejo ${documentId}: ${documentError.message}`)
  if (!document) throw new Error(`No existe documento espejo para la NV vigente ${documentId}.`)
  const { data: details, error: detailsError } = await db
    .schema('integraciones')
    .from('bsale_document_details')
    .select('bsale_id, bsale_sync_run_id')
    .eq('company_id', companyId)
    .eq('bsale_document_id', documentId)
  if (detailsError) throw new Error(`No se pudieron consultar los detalles espejo de la NV ${documentId}: ${detailsError.message}`)
  const detailRows = (details ?? []) as Array<{ bsale_id?: unknown; bsale_sync_run_id?: string | null }>
  if (detailRows.length === 0) throw new Error(`No existen detalles espejo para la NV vigente ${documentId}.`)

  const currentRunId = (document as { bsale_sync_run_id?: unknown }).bsale_sync_run_id == null
    ? null
    : String((document as { bsale_sync_run_id?: unknown }).bsale_sync_run_id)
  if (currentRunId && detailRows.every(row => row.bsale_sync_run_id === currentRunId)) {
    const { data: existingRun, error: existingRunError } = await db
      .schema('integraciones')
      .from('bsale_sync_runs')
      .select('id, status, completed_at')
      .eq('id', currentRunId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (existingRunError) throw new Error(`No se pudo consultar el bsale_sync_run ${currentRunId}: ${existingRunError.message}`)
    const run = existingRun as { status?: unknown; completed_at?: unknown } | null
    if (run && String(run.status ?? '') === 'COMPLETED' && run.completed_at != null) {
      return currentRunId
    }
  }

  const { data: createdRun, error: createRunError } = await db
    .schema('integraciones')
    .from('bsale_sync_runs')
    .insert({
      company_id: companyId,
      status: 'STARTED',
      trigger: 'MANUAL',
    })
    .select('id')
    .single()
  if (createRunError || !createdRun) {
    throw new Error(createRunError?.message ?? 'No se pudo crear un bsale_sync_run para la re-verificación comercial.')
  }
  const runId = String((createdRun as { id: unknown }).id)
  const nowIso = new Date().toISOString()
  try {
    const { error: documentUpdateError } = await db
      .schema('integraciones')
      .from('bsale_documents')
      .update({ bsale_sync_run_id: runId, synced_at: nowIso })
      .eq('company_id', companyId)
      .eq('bsale_id', documentId)
    if (documentUpdateError) throw new Error(documentUpdateError.message)
    const { error: detailsUpdateError } = await db
      .schema('integraciones')
      .from('bsale_document_details')
      .update({ bsale_sync_run_id: runId, synced_at: nowIso })
      .eq('company_id', companyId)
      .eq('bsale_document_id', documentId)
    if (detailsUpdateError) throw new Error(detailsUpdateError.message)
    const { error: finishError } = await db
      .schema('integraciones')
      .from('bsale_sync_runs')
      .update({
        status: 'COMPLETED',
        completed_at: new Date().toISOString(),
        documents_count: 1,
        document_details_count: detailRows.length,
        error_message: null,
      })
      .eq('id', runId)
      .eq('company_id', companyId)
    if (finishError) throw new Error(finishError.message)
    return runId
  } catch (error) {
    await db
      .schema('integraciones')
      .from('bsale_sync_runs')
      .update({
        status: 'FAILED',
        completed_at: new Date().toISOString(),
        error_message: error instanceof Error ? error.message : String(error),
      })
      .eq('id', runId)
      .eq('company_id', companyId)
      .then(() => undefined, () => undefined)
    throw new Error(`No se pudo asociar el espejo de la NV ${documentId} a un bsale_sync_run COMPLETED: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Acepta el snapshot Bsale vigente para una tarjeta V2:
 * - Recalcula el plan por variant_id / SKU (ignorando detail_id interno).
 * - Actualiza la tarjeta y líneas Petgroup con los datos nuevos de Bsale.
 * - Conserva prepared_quantity en líneas sin cambios; sólo lo limpia en
 *   líneas modificadas, agregadas o eliminadas.
 * - Refresca baseline_snapshot y apaga la banderita/diff.
 */
export async function acceptPreparationBsaleChangesV2(cardId: string): Promise<AcceptPreparationBsaleChangesV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      summary: null,
    }
  }

  if (!cardId) {
    return { ok: false, status: 'ERROR', error: 'Tarjeta inválida.', cardId, summary: null }
  }

  try {
    const db = createAdminClient()

    const { data: cardData, error: cardError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .select('id, company_id, status, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio, canonical_bsale_token')
      .eq('id', cardId)
      .maybeSingle()

    if (cardError || !cardData) {
      return { ok: false, status: 'ERROR', error: cardError?.message ?? 'Tarjeta no encontrada.', cardId, summary: null }
    }
    const card = cardData as PreparationV2CardRecord
    if (access.companyId && card.company_id !== access.companyId) {
      return { ok: false, status: 'ERROR', error: 'Tarjeta no disponible.', cardId, summary: null }
    }

    const currentNvId = await resolvePreparationV2CurrentNvId(db, card)
    if (!Number.isSafeInteger(currentNvId) || currentNvId <= 0) {
      return { ok: false, status: 'ERROR', error: 'No se encontró la Nota de Venta vigente en el espejo Bsale.', cardId, summary: null }
    }

    const currentSnapshots = await loadPreparationV2CurrentSnapshots(db, [{
      card_id: card.id,
      company_id: card.company_id,
      status: card.status,
      nv_bsale_id: currentNvId,
    }])
    const currentSnapshot = currentSnapshots.get(card.id)
    if (!currentSnapshot) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'No se encontró la versión vigente de la nota en el espejo Bsale sincronizado.',
        cardId,
        summary: null,
      }
    }

    const { data: stateData, error: stateError } = await db
      .schema('logistica')
      .from('sales_order_preparation_v2_bsale_state')
      .select('baseline_snapshot, has_bsale_change, bsale_change_diff')
      .eq('card_id', card.id)
      .maybeSingle()

    if (stateError) {
      return { ok: false, status: 'ERROR', error: `No se pudo leer el estado V2 de cambios Bsale: ${stateError.message}`, cardId, summary: null }
    }

    const activeLines = await loadPreparationV2ActiveLines(db, card)
    const persistedBaseline = stateData && isPreparationV2BsaleSnapshot((stateData as { baseline_snapshot?: unknown }).baseline_snapshot)
      ? (stateData as { baseline_snapshot: PreparationV2BsaleSnapshot }).baseline_snapshot
      : null
    const baselineSnapshot = persistedBaseline ?? buildPseudoBaselineFromActiveLines(currentSnapshot, activeLines)

    const currentLines = currentSnapshot.lines.map(normalizePreparationV2BsaleLine)
    const baselineLines = baselineSnapshot.lines.map(normalizePreparationV2BsaleLine)
    const syncPlan = planPreparationV2BsaleLineSync(baselineLines, currentLines)

    const existingSnapshots = activeLines.map(lineToSnapshotLine)
    const existingToBaselinePairs = matchPreparationV2BsaleLinePairs(existingSnapshots, baselineLines)
    const existingByBaselineIndex = new Map<number, PersistedPetgroupPreparationLine>()
    for (const pair of existingToBaselinePairs) {
      const existing = activeLines[pair.previousIndex]
      if (existing) existingByBaselineIndex.set(pair.currentIndex, existing)
    }

    type ExistingAssignment = {
      existing: PersistedPetgroupPreparationLine
      target: PreparationV2BsaleSnapshotLine
      changed: boolean
    }
    const assignments = new Map<string, ExistingAssignment>()
    const removedExisting = new Map<string, PersistedPetgroupPreparationLine>()
    const newCurrentLines: PreparationV2BsaleSnapshotLine[] = []
    const handledCurrentIndexes = new Set<number>()

    for (const match of syncPlan.matched) {
      handledCurrentIndexes.add(match.currentIndex)
      const existing = existingByBaselineIndex.get(match.previousIndex)
      if (existing) {
        assignments.set(existing.id, { existing, target: match.current, changed: match.changed })
      } else {
        newCurrentLines.push(match.current)
      }
    }
    for (const removed of syncPlan.removed) {
      const existing = existingByBaselineIndex.get(removed.previousIndex)
      if (existing) removedExisting.set(existing.id, existing)
    }
    for (const added of syncPlan.added) {
      handledCurrentIndexes.add(added.currentIndex)
      newCurrentLines.push(added.current)
    }

    // Fallback para líneas Petgroup cuyo emparejamiento con baseline no fue
    // directo: se intenta emparejar contra las líneas Bsale vigentes restantes.
    const remainingExisting = activeLines.filter(line => !assignments.has(line.id) && !removedExisting.has(line.id))
    const remainingCurrent = currentLines.filter((_, index) => !handledCurrentIndexes.has(index))
    const fallbackPairs = matchPreparationV2BsaleLinePairs(remainingExisting.map(lineToSnapshotLine), remainingCurrent)
    const handledRemainingExisting = new Set<string>()
    const handledRemainingCurrent = new Set<number>()
    for (const pair of fallbackPairs) {
      const existing = remainingExisting[pair.previousIndex]
      const target = remainingCurrent[pair.currentIndex]
      if (!existing || !target) continue
      assignments.set(existing.id, {
        existing,
        target,
        changed: !existingLineMatchesCurrentTarget(existing, target),
      })
      handledRemainingExisting.add(existing.id)
      handledRemainingCurrent.add(pair.currentIndex)
    }
    for (const existing of remainingExisting) {
      if (!handledRemainingExisting.has(existing.id)) removedExisting.set(existing.id, existing)
    }
    for (const [index, target] of remainingCurrent.entries()) {
      if (!handledRemainingCurrent.has(index)) newCurrentLines.push(target)
    }

    const nowIso = new Date().toISOString()
    const summary: AcceptPreparationBsaleChangesV2Summary = {
      updatedLines: 0,
      preservedPreparedLines: 0,
      resetPreparedLines: 0,
      removedLines: 0,
      addedLines: 0,
    }
    const productOrQuantityChange = syncPlan.added.length > 0
      || syncPlan.removed.length > 0
      || syncPlan.matched.some(match => (
        (toFiniteNumberOrNull(match.previous.quantity) ?? 0) !== (toFiniteNumberOrNull(match.current.quantity) ?? 0)
        || toFiniteNumberOrNull(match.previous.variantId) !== toFiniteNumberOrNull(match.current.variantId)
        || normalizeComparableText(match.previous.sku) !== normalizeComparableText(match.current.sku)
      ))
      || newCurrentLines.length > 0
      || removedExisting.size > 0
      || Array.from(assignments.values()).some(assignment => {
        const target = normalizePreparationV2BsaleLine(assignment.target)
        return (toFiniteNumberOrNull(assignment.existing.requested_quantity) ?? 0) !== target.quantity
          || toFiniteNumberOrNull(assignment.existing.bsale_variant_id) !== target.variantId
          || normalizeComparableText(assignment.existing.sku) !== normalizeComparableText(target.sku)
      })

    const cardIsPendingInvoice = card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE'
    const previousResolvedNvId = toFiniteNumberOrNull(card.current_bsale_nv_id)
      ?? toFiniteNumberOrNull(card.bsale_nv_id)
    const currentNvChanged = previousResolvedNvId !== currentNvId
    let pendingAutoCommercialVerification: {
      audit: ClosedAuditRecord
      snapshot: Record<string, unknown>
      fingerprint: string
    } | null = null
    if (cardIsPendingInvoice && !productOrQuantityChange) {
      const closedAudit = await loadPreparationV2LatestClosedAudit(db, card.company_id, card.id)
      const currentVerification = closedAudit
        ? await loadPreparationV2CurrentClosedAuditVerification(db, card.company_id, card.id, closedAudit.id)
        : null
      const hasCurrentVerification = isPreparationV2ClosedAuditVerificationValid({
        audit: closedAudit,
        verification: currentVerification,
        canonicalToken: card.canonical_bsale_token,
        currentNvId,
      })
      if (!closedAudit) {
        return {
          ok: false,
          status: 'ERROR',
          error: 'No se encontró una auditoría cerrada vigente para reverificar comercialmente la NV.',
          cardId: card.id,
          summary: null,
        }
      }
      if (currentNvChanged || !hasCurrentVerification) {
        const liveVerification = await verifyPreparationV2ClosedAuditLive({
          db,
          companyId: card.company_id,
          card,
          audit: closedAudit,
          currentNvId,
        })
        if (!liveVerification.ok) {
          return {
            ok: false,
            status: 'ERROR',
            error: liveVerification.error,
            cardId: card.id,
            summary: null,
          }
        }
        pendingAutoCommercialVerification = {
          audit: liveVerification.audit,
          snapshot: liveVerification.snapshot,
          fingerprint: liveVerification.fingerprint,
        }
      }
    }

    // 1) Líneas existentes conservadas o modificadas
    for (const assignment of assignments.values()) {
      const target = normalizePreparationV2BsaleLine(assignment.target)
      const targetDetailId = target.detailId ?? toFiniteNumberOrNull(assignment.existing.bsale_detail_id)
      if (targetDetailId == null || !Number.isSafeInteger(targetDetailId) || targetDetailId <= 0) {
        throw new Error('Línea Bsale sin detail_id válido para sincronizar.')
      }
      const productName = target.productName || assignment.existing.product_name || 'Producto sin descripción'
      const updatePayload: Record<string, unknown> = {
        bsale_nv_id: currentNvId,
        bsale_detail_id: targetDetailId,
        bsale_variant_id: target.variantId,
        sku: target.sku,
        product_name: productName,
        requested_quantity: target.quantity,
        source_snapshot: buildPreparationV2LineSourceSnapshot(target, currentSnapshot, card, currentNvId),
        updated_at: nowIso,
      }

      if (assignment.changed) {
        updatePayload.prepared_quantity = null
        updatePayload.line_status = 'PENDING'
        updatePayload.confirmed_by = null
        updatePayload.confirmed_at = null
        updatePayload.excluded_from_dispatch = false
        summary.resetPreparedLines += 1
      } else if (assignment.existing.prepared_quantity != null) {
        summary.preservedPreparedLines += 1
      }

      const { error: updateError } = await db
        .schema('logistica')
        .from('sales_order_preparation_lines')
        .update(updatePayload)
        .eq('id', assignment.existing.id)
        .eq('company_id', card.company_id)
        .eq('card_id', card.id)
        .is('retired_at', null)
      if (updateError) {
        throw new Error(`No se pudo actualizar la línea ${assignment.existing.bsale_detail_id}: ${updateError.message}`)
      }
      summary.updatedLines += 1
    }

    // 2) Líneas eliminadas en Bsale: se retiran y limpian su cantidad preparada
    for (const existing of removedExisting.values()) {
      const { error: retireError } = await db
        .schema('logistica')
        .from('sales_order_preparation_lines')
        .update({
          prepared_quantity: null,
          line_status: 'PENDING',
          excluded_from_dispatch: false,
          confirmed_by: null,
          confirmed_at: null,
          retired_at: nowIso,
          retired_by: access.user.id,
          updated_at: nowIso,
        })
        .eq('id', existing.id)
        .eq('company_id', card.company_id)
        .eq('card_id', card.id)
        .is('retired_at', null)
      if (retireError) {
        throw new Error(`No se pudo retirar la línea ${existing.bsale_detail_id}: ${retireError.message}`)
      }
      summary.removedLines += 1
    }

    // 3) Líneas nuevas en Bsale: se insertan pendientes, sin cantidad preparada
    for (const rawTarget of newCurrentLines) {
      const target = normalizePreparationV2BsaleLine(rawTarget)
      const targetDetailId = target.detailId
      if (targetDetailId == null || !Number.isSafeInteger(targetDetailId) || targetDetailId <= 0) {
        throw new Error('Línea Bsale agregada sin detail_id válido.')
      }
      const productName = target.productName || 'Producto sin descripción'
      const { error: insertError } = await db
        .schema('logistica')
        .from('sales_order_preparation_lines')
        .insert({
          company_id: card.company_id,
          card_id: card.id,
          bsale_nv_id: currentNvId,
          bsale_detail_id: targetDetailId,
          bsale_variant_id: target.variantId,
          sku: target.sku,
          product_name: productName,
          requested_quantity: target.quantity,
          prepared_quantity: null,
          line_status: 'PENDING',
          excluded_from_dispatch: false,
          confirmed_by: null,
          confirmed_at: null,
          source_snapshot: buildPreparationV2LineSourceSnapshot(target, currentSnapshot, card, currentNvId),
          created_at: nowIso,
          updated_at: nowIso,
        })
      if (insertError) {
        throw new Error(`No se pudo agregar la línea Bsale ${targetDetailId}: ${insertError.message}`)
      }
      summary.addedLines += 1
    }

    // 3.b) Si la tarjeta está En auditoría, sincronizar el snapshot OPEN con
    // las líneas vigentes: conservar lo auditado sin cambios, agregar nuevas
    // pendientes, retirar eliminadas y reabrir las que cambiaron de cantidad.
    // Si está en Pendientes de facturación y hubo cambios de productos o
    // cantidades, se invalida el cierre volviendo a un nuevo ciclo OPEN en
    // Auditoría para exigir re-auditoría y bultos antes de facturar.
    let reopenedToAudit = false
    if (card.status === 'IN_AUDIT') {
      await syncPreparationV2OpenAuditAfterAccept(db, card, currentNvId, nowIso)
    } else if (
      (card.status === 'AUDITED' || card.status === 'READY_TO_INVOICE')
      && productOrQuantityChange
    ) {
      await reopenPreparationV2AuditAfterBsaleAccept(db, card, currentNvId, nowIso, access.user.id)
      reopenedToAudit = true
    }

    // 4) Nota/tarjeta Petgroup: apuntar a la versión física vigente de Bsale
    const cardUpdate: Record<string, unknown> = {
      current_bsale_nv_id: currentSnapshot.header.documentId ?? currentNvId,
      updated_at: nowIso,
    }
    if (currentSnapshot.header.folio) cardUpdate.bsale_nv_folio = currentSnapshot.header.folio
    const { error: cardUpdateError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .update(cardUpdate)
      .eq('id', card.id)
      .eq('company_id', card.company_id)
    if (cardUpdateError) {
      throw new Error(`No se pudo actualizar la tarjeta: ${cardUpdateError.message}`)
    }

    // 5) Estado V2: baseline aceptado, sin banderita ni diff
    const { error: stateUpdateError } = await db
      .schema('logistica')
      .from('sales_order_preparation_v2_bsale_state')
      .upsert({
        card_id: card.id,
        company_id: card.company_id,
        baseline_snapshot: currentSnapshot,
        has_bsale_change: false,
        bsale_change_diff: null,
        last_status: reopenedToAudit ? 'IN_AUDIT' : card.status,
        flagged_at: null,
        last_checked_at: nowIso,
        updated_at: nowIso,
      }, { onConflict: 'card_id' })
    if (stateUpdateError) {
      throw new Error(`No se pudo actualizar el estado V2: ${stateUpdateError.message}`)
    }

    let autoCommercialVerification: PreparationV2AutoCommercialVerification | null = null
    if (pendingAutoCommercialVerification) {
      try {
        const syncRunId = await ensurePreparationV2CompletedSyncRun(db, card.company_id, currentNvId)
        const recovery = await recordPreparationV2CommercialRecovery({
          db,
          companyId: card.company_id,
          card,
          audit: pendingAutoCommercialVerification.audit,
          currentNvId,
          snapshot: pendingAutoCommercialVerification.snapshot,
          fingerprint: pendingAutoCommercialVerification.fingerprint,
        })
        autoCommercialVerification = {
          status: 'READY_TO_INVOICE',
          auditId: pendingAutoCommercialVerification.audit.id,
          auditCycleNo: pendingAutoCommercialVerification.audit.cycle_no,
          verificationId: recovery.id,
          syncRunId,
        }
      } catch (commercialVerificationError) {
        const detail = commercialVerificationError instanceof Error
          ? commercialVerificationError.message
          : String(commercialVerificationError)
        return {
          ok: false,
          status: 'ERROR',
          error: `Los cambios Bsale se aceptaron, pero no se pudo completar la re-verificación comercial automática: ${detail}`,
          cardId: card.id,
          summary,
          reopenedToAudit,
        }
      }
    }

    return {
      ok: true,
      status: 'ACCEPTED',
      error: null,
      cardId: card.id,
      summary,
      reopenedToAudit,
      autoCommercialVerification,
    }
  } catch (error) {
    console.error('[acceptPreparationBsaleChangesV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudieron aceptar los cambios Bsale.',
      cardId,
      summary: null,
    }
  }
}

function readSnapshotNumber(snapshot: Record<string, unknown> | null, ...keys: string[]): number | null {
  if (!snapshot) return null
  for (const key of keys) {
    const value = toFiniteNumberOrNull(snapshot[key])
    if (value != null) return value
  }
  return null
}

type CardEnrichmentV2 = {
  lines_count?: number | null
  client_commercial_status?: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
  client_commercially_blocked?: boolean | null
  client_commercial_verified_at?: string | null
  sale_condition_missing?: boolean
  commercial_verification_pending?: boolean
  client_invoice_data_missing?: boolean
  client_invoice_missing_attributes?: string[]
  invoice_cancelled_by_credit_note?: boolean
  open_commercial_incident_count?: number
  invoice_attempt_status?: string | null
  credit_note_attempt_status?: string | null
  audit_locked_by_user_id?: string | null
  audit_locked_by_user_name?: string | null
  audit_assigned_auditor_user_name?: string | null
}

function mapBoardRowToCardV2(
  row: Record<string, unknown>,
  nameById: Map<string, string>,
  changeState: BoardChangeState | undefined,
  extras: CardEnrichmentV2 = {},
): SalesOrderPreparationCardV2 {
  const cardId = String(row.card_id)
  return {
    card_id: cardId,
    company_id: String(row.company_id ?? ''),
    status: String(row.status ?? ''),
    priority: Number(row.priority ?? 0),
    assigned_user_id: row.assigned_user_id == null ? null : String(row.assigned_user_id),
    assigned_user_name: row.assigned_user_id == null ? null : nameById.get(String(row.assigned_user_id)) ?? null,
    locked_by_user_id: row.locked_by_user_id == null ? null : String(row.locked_by_user_id),
    locked_by_user_name: row.locked_by_user_id == null ? null : nameById.get(String(row.locked_by_user_id)) ?? null,
    locked_at: row.locked_at == null ? null : String(row.locked_at),
    route_date: row.route_date == null ? null : String(row.route_date),
    normalized_city: row.normalized_city == null ? null : String(row.normalized_city),
    nv_bsale_id: Number(row.nv_bsale_id ?? 0),
    nv_folio: String(row.nv_folio ?? ''),
    nv_emission_date: row.nv_emission_date == null ? null : String(row.nv_emission_date),
    nv_generation_date: row.nv_generation_date == null ? null : String(row.nv_generation_date),
    client_name: row.client_name == null ? null : String(row.client_name),
    client_commercial_status: extras.client_commercial_status ?? 'UNKNOWN',
    client_commercially_blocked: extras.client_commercially_blocked ?? null,
    client_commercial_verified_at: extras.client_commercial_verified_at ?? null,
    sale_condition_missing: extras.sale_condition_missing === true,
    commercial_verification_pending: extras.commercial_verification_pending === true,
    client_invoice_data_missing: extras.client_invoice_data_missing === true,
    client_invoice_missing_attributes: Array.isArray(extras.client_invoice_missing_attributes)
      ? extras.client_invoice_missing_attributes
      : [],
    invoice_cancelled_by_credit_note: extras.invoice_cancelled_by_credit_note === true,
    open_commercial_incident_count: Math.max(0, Number(extras.open_commercial_incident_count ?? 0) || 0),
    invoice_attempt_status: extras.invoice_attempt_status ?? null,
    credit_note_attempt_status: extras.credit_note_attempt_status ?? null,
    audit_locked_by_user_id: extras.audit_locked_by_user_id ?? null,
    audit_locked_by_user_name: extras.audit_locked_by_user_name ?? null,
    audit_assigned_auditor_user_name: extras.audit_assigned_auditor_user_name ?? null,
    city_raw: row.city_raw == null ? null : String(row.city_raw),
    municipality_raw: row.municipality_raw == null ? null : String(row.municipality_raw),
    address_raw: row.address_raw == null ? null : String(row.address_raw),
    seller_bsale_id: row.seller_bsale_id == null ? null : Number(row.seller_bsale_id),
    seller_name: row.seller_name == null ? null : String(row.seller_name),
    total_quantity: Number(row.total_quantity ?? 0),
    lines_count: extras.lines_count ?? null,
    total_amount: row.total_amount == null ? null : Number(row.total_amount),
    net_amount: row.net_amount == null ? null : Number(row.net_amount),
    tax_amount: row.tax_amount == null ? null : Number(row.tax_amount),
    gross_amount: row.gross_amount == null ? null : Number(row.gross_amount),
    invoice_folio: row.invoice_folio == null ? null : String(row.invoice_folio),
    is_invoiced: Boolean(row.is_invoiced),
    created_at: row.created_at == null ? null : String(row.created_at),
    updated_at: row.updated_at == null ? null : String(row.updated_at),
    has_bsale_change: changeState?.has_bsale_change === true,
    bsale_change_diff: changeState?.has_bsale_change ? changeState.bsale_change_diff : null,
    bsale_change_previous_lines: changeState?.has_bsale_change
      ? changeState.bsale_change_previous_lines ?? null
      : null,
    bsale_change_current_lines: changeState?.has_bsale_change
      ? changeState.bsale_change_current_lines ?? null
      : null,
  }
}

async function loadPreparationV2AuditDetail(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  cardId: string,
  cardStatus: string,
  viewerUserId: string,
): Promise<PreparationAuditDetailV2 | null> {
  if (cardStatus !== 'IN_AUDIT' && cardStatus !== 'AUDITED') return null

  let auditQuery = db
    .schema('logistica')
    .from('sales_order_audits')
    .select('*')
    .eq('company_id', companyId)
    .eq('card_id', cardId)
  if (cardStatus === 'IN_AUDIT') {
    auditQuery = auditQuery.eq('status', 'OPEN')
  }
  const { data: auditData, error: auditError } = await auditQuery
    .order('cycle_no', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (auditError) {
    console.error('[loadPreparationV2AuditDetail] audit error:', auditError)
  }
  if (!auditData) {
    return {
      audit: null,
      lines: [],
      incidents: [],
      attachments: [],
      viewer_user_id: viewerUserId,
    }
  }

  const rawAudit = auditData as Record<string, unknown>
  const auditId = String(rawAudit.id)
  const auditUserIds = [...new Set(
    [
      rawAudit.prepared_by_user_id_snapshot,
      rawAudit.assigned_auditor_user_id,
      rawAudit.locked_by_user_id,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0),
  )]

  const [auditUsersResult, auditLinesResult, auditIncidentsResult, auditAttachmentsResult] = await Promise.all([
    auditUserIds.length > 0
      ? db.from('users').select('id, nombre, apellido').in('id', auditUserIds)
      : Promise.resolve({ data: [], error: null }),
    db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .select('*')
      .eq('company_id', companyId)
      .eq('audit_id', auditId)
      .order('bsale_detail_id', { ascending: true }),
    db
      .schema('logistica')
      .from('sales_order_audit_incidents')
      .select('*')
      .eq('company_id', companyId)
      .eq('audit_id', auditId)
      .order('detected_at', { ascending: true }),
    db
      .schema('logistica')
      .from('sales_order_audit_attachments')
      .select('*')
      .eq('company_id', companyId)
      .eq('audit_id', auditId)
      .order('uploaded_at', { ascending: true }),
  ])

  if (auditUsersResult.error) console.error('[loadPreparationV2AuditDetail] users error:', auditUsersResult.error)
  if (auditLinesResult.error) console.error('[loadPreparationV2AuditDetail] lines error:', auditLinesResult.error)
  if (auditIncidentsResult.error) console.error('[loadPreparationV2AuditDetail] incidents error:', auditIncidentsResult.error)
  if (auditAttachmentsResult.error) console.error('[loadPreparationV2AuditDetail] attachments error:', auditAttachmentsResult.error)

  const nameById = new Map<string, string>()
  for (const user of auditUsersResult.data ?? []) {
    const name = `${user.nombre ?? ''} ${user.apellido ?? ''}`.trim()
    if (name) nameById.set(String(user.id), name)
  }

  const audit: SalesOrderAudit = {
    id: auditId,
    company_id: String(rawAudit.company_id ?? companyId),
    card_id: String(rawAudit.card_id ?? cardId),
    bsale_nv_id: Number(rawAudit.bsale_nv_id ?? 0),
    bsale_nv_folio: rawAudit.bsale_nv_folio == null ? null : String(rawAudit.bsale_nv_folio),
    cycle_no: Number(rawAudit.cycle_no ?? 1),
    status: (rawAudit.status === 'COMPLETED' || rawAudit.status === 'CLOSED') ? rawAudit.status : 'OPEN',
    assigned_auditor_user_id: rawAudit.assigned_auditor_user_id == null ? null : String(rawAudit.assigned_auditor_user_id),
    locked_by_user_id: rawAudit.locked_by_user_id == null ? null : String(rawAudit.locked_by_user_id),
    locked_at: rawAudit.locked_at == null ? null : String(rawAudit.locked_at),
    prepared_by_user_id_snapshot: rawAudit.prepared_by_user_id_snapshot == null ? null : String(rawAudit.prepared_by_user_id_snapshot),
    package_count: toFiniteNumberOrNull(rawAudit.package_count),
    started_at: String(rawAudit.started_at ?? ''),
    completed_at: rawAudit.completed_at == null ? null : String(rawAudit.completed_at),
    created_by: String(rawAudit.created_by ?? ''),
    created_at: String(rawAudit.created_at ?? ''),
    updated_at: String(rawAudit.updated_at ?? ''),
    preparer_name: rawAudit.prepared_by_user_id_snapshot == null
      ? null
      : nameById.get(String(rawAudit.prepared_by_user_id_snapshot)) ?? null,
    auditor_name: rawAudit.assigned_auditor_user_id == null
      ? null
      : nameById.get(String(rawAudit.assigned_auditor_user_id)) ?? null,
    locked_by_name: rawAudit.locked_by_user_id == null
      ? null
      : nameById.get(String(rawAudit.locked_by_user_id)) ?? null,
  }

  const auditLines: SalesOrderAuditLine[] = ((auditLinesResult.data ?? []) as Array<Record<string, unknown>>).map(line => ({
    id: String(line.id),
    company_id: String(line.company_id),
    audit_id: String(line.audit_id),
    card_id: String(line.card_id),
    preparation_line_id: String(line.preparation_line_id),
    bsale_detail_id: Number(line.bsale_detail_id ?? 0),
    bsale_variant_id: toFiniteNumberOrNull(line.bsale_variant_id),
    sku: line.sku == null ? null : String(line.sku),
    product_name: String(line.product_name ?? 'Producto sin descripción'),
    requested_quantity_snapshot: toFiniteNumberOrNull(line.requested_quantity_snapshot) ?? 0,
    prepared_quantity_snapshot: toFiniteNumberOrNull(line.prepared_quantity_snapshot) ?? 0,
    excluded_from_dispatch_snapshot: Boolean(line.excluded_from_dispatch_snapshot),
    audit_quantity: toFiniteNumberOrNull(line.audit_quantity),
    line_status: (line.line_status === 'CONFIRMED' || line.line_status === 'INCIDENT') ? line.line_status : 'PENDING',
    confirmed_by: line.confirmed_by == null ? null : String(line.confirmed_by),
    confirmed_at: line.confirmed_at == null ? null : String(line.confirmed_at),
    created_at: String(line.created_at ?? ''),
    updated_at: String(line.updated_at ?? ''),
  }))

  const auditIncidents: SalesOrderAuditIncident[] = ((auditIncidentsResult.data ?? []) as Array<Record<string, unknown>>).map(incident => {
    const rawMetadata = incident.metadata
    return {
      id: String(incident.id),
      company_id: String(incident.company_id),
      audit_id: String(incident.audit_id),
      audit_line_id: String(incident.audit_line_id),
      card_id: String(incident.card_id),
      preparation_line_id: String(incident.preparation_line_id),
      requested_quantity_snapshot: toFiniteNumberOrNull(incident.requested_quantity_snapshot) ?? 0,
      prepared_quantity_snapshot: toFiniteNumberOrNull(incident.prepared_quantity_snapshot) ?? 0,
      audit_quantity: toFiniteNumberOrNull(incident.audit_quantity) ?? 0,
      difference_vs_prepared: toFiniteNumberOrNull(incident.difference_vs_prepared) ?? 0,
      incident_type: String(incident.incident_type ?? 'OTHER') as PreparationAuditIncidentTypeV2,
      observation: incident.observation == null ? null : String(incident.observation),
      status: incident.status === 'RESOLVED' || incident.status === 'SUPERSEDED' ? incident.status : 'OPEN',
      detected_by: String(incident.detected_by ?? ''),
      detected_at: String(incident.detected_at ?? ''),
      metadata: rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
        ? rawMetadata as Record<string, unknown>
        : {},
      created_at: String(incident.created_at ?? ''),
      updated_at: String(incident.updated_at ?? ''),
    }
  })

  return {
    audit,
    lines: auditLines,
    incidents: auditIncidents,
    attachments: (auditAttachmentsResult.data ?? []) as SalesOrderAuditAttachment[],
    viewer_user_id: viewerUserId,
  }
}

/**
 * Lectura bajo demanda del detalle de UNA tarjeta V2.
 * No barre el tablero: consulta solo la tarjeta abierta, sus líneas/productos,
 * cliente/espejo y su historial de movimientos.
 */
export async function getPreparationCardDetailV2(cardId: string): Promise<PreparationCardDetailV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      status: 'UNAUTHORIZED',
      data: null,
      error: error instanceof Error ? error.message : 'No autorizado',
    }
  }

  if (!cardId) {
    return { status: 'ERROR', data: null, error: 'Tarjeta inválida.' }
  }

  try {
    const db = createAdminClient()
    const healedCard = await loadAndHealPreparationV2CardCanonicalNvById(db, cardId, access.companyId)
    if (!healedCard.card) {
      return {
        status: 'ERROR',
        data: null,
        error: healedCard.error ?? 'Tarjeta no encontrada. Actualiza el tablero para refrescar los datos.',
      }
    }
    const { data: boardRow, error: boardError } = await db
      .schema('logistica')
      .from('vw_sales_order_preparation_board')
      .select('*')
      .eq('card_id', cardId)
      .maybeSingle()

    if (boardError) {
      return { status: 'ERROR', data: null, error: boardError.message }
    }
    if (!boardRow) {
      return {
        status: 'ERROR',
        data: null,
        error: 'La tarjeta ya no está disponible en el tablero. Actualiza el tablero para ver su estado actual.',
      }
    }

    const row = boardRow as Record<string, unknown>
    const companyId = String(row.company_id ?? '')
    if (access.companyId && companyId !== access.companyId) {
      return { status: 'ERROR', data: null, error: 'Tarjeta no disponible.' }
    }
    const nvBsaleId = Number(row.nv_bsale_id ?? 0)
    if (String(row.status ?? '') === 'PENDING_ROUTE_PREP') {
      const materializeError = await ensurePreparationV2LinesMaterialized(
        db,
        companyId,
        cardId,
        access.user.id,
      )
      if (materializeError) {
        return { status: 'ERROR', data: null, error: materializeError }
      }
    }

    const userIds = [...new Set(
      [row.assigned_user_id, row.locked_by_user_id]
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    )]

    const [usersResult, itemsResult, prepLinesResult, movementsResult, changeState, documentResult, saleConditionsResult, commercialVerificationPendingByCard, auditDetail] = await Promise.all([
      userIds.length > 0
        ? db.from('users').select('id, nombre, apellido').in('id', userIds)
        : Promise.resolve({ data: [], error: null }),
      db
        .schema('integraciones')
        .from('vw_bsale_sales_order_items_for_preparation')
        .select('detail_id, variant_id, sku, product_name, quantity, unit_value, total_amount, unit_net_value, line_net_amount, line_tax_amount, line_gross_amount')
        .eq('company_id', companyId)
        .eq('nv_bsale_id', nvBsaleId)
        .order('product_name', { ascending: true }),
      db
        .schema('logistica')
        .from('sales_order_preparation_lines')
        .select('id, company_id, card_id, bsale_nv_id, bsale_detail_id, bsale_variant_id, sku, product_name, requested_quantity, prepared_quantity, line_status, excluded_from_dispatch, source_snapshot, retired_at')
        .eq('company_id', companyId)
        .eq('card_id', cardId)
        .is('retired_at', null)
        .order('bsale_detail_id', { ascending: true }),
      db
        .schema('logistica')
        .from('sales_order_preparation_movements')
        .select('id, from_status, to_status, moved_by, movement_source, observation, metadata, created_at')
        .eq('company_id', companyId)
        .eq('card_id', cardId)
        .order('created_at', { ascending: true }),
      (async (): Promise<BoardChangeState> => {
        try {
          const states = await detectPreparationV2BsaleChanges(db, [{
            card_id: cardId,
            company_id: companyId,
            status: String(row.status ?? ''),
            nv_bsale_id: nvBsaleId,
          }])
          return states.get(cardId) ?? { has_bsale_change: false, bsale_change_diff: null }
        } catch (changeError) {
          console.error('[getPreparationCardDetailV2] bsale change detection error:', changeError)
          const { data: stateRow, error: stateError } = await db
            .schema('logistica')
            .from('sales_order_preparation_v2_bsale_state')
            .select('has_bsale_change, bsale_change_diff')
            .eq('card_id', cardId)
            .maybeSingle()
          if (stateError) {
            console.error('[getPreparationCardDetailV2] state fallback error:', stateError)
            return { has_bsale_change: false, bsale_change_diff: null }
          }
          const rawState = stateRow as { has_bsale_change?: boolean | null; bsale_change_diff?: unknown } | null
          const flagged = rawState?.has_bsale_change === true
          return {
            has_bsale_change: flagged,
            bsale_change_diff: flagged ? readChangeDiff(rawState?.bsale_change_diff) : null,
          }
        }
      })(),
      db
        .schema('integraciones')
        .from('bsale_documents')
        .select('bsale_id, number, emission_date, client_id, raw_json')
        .eq('company_id', companyId)
        .eq('bsale_id', nvBsaleId)
        .maybeSingle(),
      db
        .schema('integraciones')
        .from('bsale_sale_conditions')
        .select('bsale_id')
        .eq('company_id', companyId)
        .eq('state', 0),
      loadPreparationV2CommercialVerificationPending(db, [{
        card_id: cardId,
        company_id: companyId,
        status: String(row.status ?? ''),
        nv_bsale_id: nvBsaleId,
      }]),
      loadPreparationV2AuditDetail(db, companyId, cardId, String(row.status ?? ''), access.user.id),
    ])

    if (usersResult.error) console.error('[getPreparationCardDetailV2] users error:', usersResult.error)
    const nameById = new Map<string, string>()
    for (const user of usersResult.data ?? []) {
      const name = `${user.nombre ?? ''} ${user.apellido ?? ''}`.trim()
      if (name) nameById.set(String(user.id), name)
    }

    const hasBsaleChange = changeState.has_bsale_change === true
    const bsaleChangeDiff = hasBsaleChange ? changeState.bsale_change_diff : null
    const card = mapBoardRowToCardV2(row, nameById, changeState)

    const document = documentResult.error ? null : documentResult.data as {
      bsale_id?: unknown
      number?: unknown
      emission_date?: unknown
      client_id?: unknown
      raw_json?: unknown
    } | null
    if (documentResult.error) console.error('[getPreparationCardDetailV2] document error:', documentResult.error)

    let clientInvoiceMissingLabels: string[] = []
    let clientData: PreparationCardDetailClientV2 = {
      business_name: typeof row.client_name === 'string' ? row.client_name : null,
      rut: null,
      phone: null,
      email: null,
      activity: null,
      address: null,
      commune: typeof row.municipality_raw === 'string' ? row.municipality_raw : null,
      city: typeof row.city_raw === 'string' ? row.city_raw : null,
      region: null,
      payment_type_name: null,
      sale_condition_name: null,
    }
    const clientId = toFiniteNumberOrNull(document?.client_id)
    let clientSaleConditionId: unknown = null
    if (clientId != null) {
      const { data: client, error: clientError } = await db
        .schema('integraciones')
        .from('bsale_clients')
        .select('bsale_client_id, business_name, code, activity, address, commune, city, region, email, phone, payment_type_name, sale_condition_name, sale_condition_id')
        .eq('company_id', companyId)
        .eq('bsale_client_id', clientId)
        .maybeSingle()
      if (clientError) console.error('[getPreparationCardDetailV2] client error:', clientError)
      if (client) {
        const clientRow = client as Record<string, unknown>
        clientSaleConditionId = clientRow.sale_condition_id ?? null
        clientInvoiceMissingLabels = getPreparationV2MissingInvoiceClientAttributeLabels({
          address: clientRow.address,
          city: clientRow.city,
          commune: clientRow.commune,
          activity: clientRow.activity,
        })
        clientData = {
          business_name: clientRow.business_name == null ? clientData.business_name : String(clientRow.business_name),
          rut: clientRow.code == null ? null : String(clientRow.code),
          phone: clientRow.phone == null ? null : String(clientRow.phone),
          email: clientRow.email == null ? null : String(clientRow.email),
          activity: clientRow.activity == null ? null : String(clientRow.activity),
          address: clientRow.address == null ? null : String(clientRow.address),
          commune: clientRow.commune == null ? clientData.commune : String(clientRow.commune),
          city: clientRow.city == null ? clientData.city : String(clientRow.city),
          region: clientRow.region == null ? null : String(clientRow.region),
          payment_type_name: clientRow.payment_type_name == null ? null : String(clientRow.payment_type_name),
          sale_condition_name: clientRow.sale_condition_name == null ? null : String(clientRow.sale_condition_name),
        }
      }
    }
    if (saleConditionsResult.error) {
      console.error('[getPreparationCardDetailV2] sale conditions error:', saleConditionsResult.error)
    }
    const activeSaleConditionIds = new Set<number>()
    for (const condition of saleConditionsResult.data ?? []) {
      const conditionId = toFiniteNumberOrNull((condition as { bsale_id?: unknown }).bsale_id)
      if (conditionId != null && Number.isSafeInteger(conditionId) && conditionId > 0) {
        activeSaleConditionIds.add(conditionId)
      }
    }
    card.sale_condition_missing = Boolean(document) && isPreparationV2MissingSaleCondition({
      documentRawJson: document?.raw_json,
      clientSaleConditionId,
      activeSaleConditionIds,
    })
    card.commercial_verification_pending = commercialVerificationPendingByCard.get(cardId) === true
    card.client_invoice_data_missing = clientInvoiceMissingLabels.length > 0
    card.client_invoice_missing_attributes = clientInvoiceMissingLabels
    const cancelledByCreditNoteByCard = await loadPreparationV2InvoiceCancelledByCreditNote(db, [{
      card_id: cardId,
      company_id: companyId,
      status: String(row.status ?? ''),
    }])
    card.invoice_cancelled_by_credit_note = cancelledByCreditNoteByCard.get(cardId) === true

    if (itemsResult.error) console.error('[getPreparationCardDetailV2] items error:', itemsResult.error)
    if (prepLinesResult.error) console.error('[getPreparationCardDetailV2] lines error:', prepLinesResult.error)
    if (movementsResult.error) console.error('[getPreparationCardDetailV2] movements error:', movementsResult.error)

    const itemRows = (itemsResult.data ?? []) as Array<Record<string, unknown>>
    const itemByDetailId = new Map<number, Record<string, unknown>>()
    for (const item of itemRows) {
      const detailId = toFiniteNumberOrNull(item.detail_id)
      if (detailId != null) itemByDetailId.set(detailId, item)
    }

    const prepLines = (prepLinesResult.data ?? []) as PersistedPetgroupPreparationLine[]
    const resolvedPrepLineNames = prepLines.length > 0
      ? await resolvePreparationV2LineProductNames(
          db,
          companyId,
          prepLines.map(line => {
            const detailId = toFiniteNumberOrNull(line.bsale_detail_id)
            const item = detailId != null && Number(line.bsale_nv_id) === nvBsaleId
              ? itemByDetailId.get(detailId)
              : undefined
            const snapshot = line.source_snapshot && typeof line.source_snapshot === 'object' && !Array.isArray(line.source_snapshot)
              ? line.source_snapshot as Record<string, unknown>
              : null
            return {
              nvId: toFiniteNumberOrNull(line.bsale_nv_id),
              detailId,
              variantId: toFiniteNumberOrNull(line.bsale_variant_id),
              preferredName: item?.product_name == null ? null : String(item.product_name),
              fallbackName: extractPreparationV2SnapshotProductName(snapshot) ?? line.product_name,
            }
          }),
        )
      : []
    const lines: PreparationCardDetailLineV2[] = prepLines.length > 0
      ? prepLines.map((line, index) => {
          const detailId = Number(line.bsale_detail_id)
          const item = itemByDetailId.get(detailId)
          const snapshot = line.source_snapshot && typeof line.source_snapshot === 'object' && !Array.isArray(line.source_snapshot)
            ? line.source_snapshot
            : null
          return {
            id: line.id,
            detail_id: detailId,
            variant_id: toFiniteNumberOrNull(line.bsale_variant_id) ?? toFiniteNumberOrNull(item?.variant_id),
            sku: line.sku ?? (item?.sku == null ? null : String(item.sku)),
            product_name: resolvedPrepLineNames[index]
              ?? (isUsablePreparationV2ProductName(line.product_name) ? line.product_name : null)
              ?? (item?.product_name == null ? null : String(item.product_name))
              ?? 'Producto sin descripción',
            requested_quantity: toFiniteNumberOrNull(line.requested_quantity) ?? 0,
            prepared_quantity: toFiniteNumberOrNull(line.prepared_quantity),
            line_status: line.line_status ?? null,
            excluded_from_dispatch: Boolean(line.excluded_from_dispatch),
            unit_net_value: toFiniteNumberOrNull(item?.unit_net_value)
              ?? readSnapshotNumber(snapshot, 'unit_net_value', 'unit_value'),
            line_net_amount: toFiniteNumberOrNull(item?.line_net_amount)
              ?? readSnapshotNumber(snapshot, 'line_net_amount', 'total_amount'),
            line_tax_amount: toFiniteNumberOrNull(item?.line_tax_amount)
              ?? readSnapshotNumber(snapshot, 'line_tax_amount'),
            line_gross_amount: toFiniteNumberOrNull(item?.line_gross_amount)
              ?? readSnapshotNumber(snapshot, 'line_gross_amount'),
          }
        })
      : itemRows.map(item => ({
          id: null,
          detail_id: toFiniteNumberOrNull(item.detail_id) ?? 0,
          variant_id: toFiniteNumberOrNull(item.variant_id),
          sku: item.sku == null ? null : String(item.sku),
          product_name: String(item.product_name ?? 'Producto sin descripción'),
          requested_quantity: toFiniteNumberOrNull(item.quantity) ?? 0,
          prepared_quantity: null,
          line_status: null,
          excluded_from_dispatch: false,
          unit_net_value: toFiniteNumberOrNull(item.unit_net_value) ?? toFiniteNumberOrNull(item.unit_value),
          line_net_amount: toFiniteNumberOrNull(item.line_net_amount) ?? toFiniteNumberOrNull(item.total_amount),
          line_tax_amount: toFiniteNumberOrNull(item.line_tax_amount),
          line_gross_amount: toFiniteNumberOrNull(item.line_gross_amount),
        }))

    const movements: PreparationCardDetailMovementV2[] = (movementsResult.data ?? []).map(rawMovement => {
      const movement = rawMovement as Record<string, unknown>
      const rawMetadata = movement.metadata
      return {
        id: String(movement.id),
        from_status: movement.from_status == null ? null : String(movement.from_status),
        to_status: String(movement.to_status ?? ''),
        moved_by: movement.moved_by == null ? null : String(movement.moved_by),
        movement_source: String(movement.movement_source ?? 'USER'),
        observation: movement.observation == null ? null : String(movement.observation),
        metadata: rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
          ? rawMetadata as Record<string, unknown>
          : null,
        created_at: String(movement.created_at ?? ''),
      }
    })

    card.lines_count = lines.length

    return {
      status: 'OK',
      data: {
        card,
        lines,
        client: clientData,
        movements,
        has_bsale_change: hasBsaleChange,
        bsale_change_diff: bsaleChangeDiff,
        audit: auditDetail,
        viewer_user_id: access.user.id,
      },
      error: null,
    }
  } catch (error) {
    console.error('[getPreparationCardDetailV2] unexpected error:', error)
    return { status: 'ERROR', data: null, error: error instanceof Error ? error.message : 'No se pudo cargar el detalle de la tarjeta.' }
  }
}

export type PreparationLineV2MutationResult = {
  ok: boolean
  status: 'UPDATED' | 'EXCLUDED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  lineId: string | null
}

export type RegisterAllPreparationLinesV2Result = {
  ok: boolean
  status: 'UPDATED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  updatedCount: number
  totalCount: number
}

type EditablePreparationCardV2 = {
  id: string
  company_id: string
  status: string
  locked_by_user_id: string | null
}

async function loadPreparationV2EditableCard(
  db: ReturnType<typeof createAdminClient>,
  access: PreparationV2Access,
  cardId: string,
): Promise<{ card: EditablePreparationCardV2 | null; error: string | null }> {
  if (!cardId) return { card: null, error: 'Tarjeta inválida.' }
  const { data, error } = await db
    .schema('logistica')
    .from('sales_order_preparation_cards')
    .select('id, company_id, status, locked_by_user_id')
    .eq('id', cardId)
    .maybeSingle()
  if (error || !data) {
    return { card: null, error: error?.message ?? 'Tarjeta no encontrada.' }
  }
  const card = data as EditablePreparationCardV2
  if (access.companyId && card.company_id !== access.companyId) {
    return { card: null, error: 'Tarjeta no disponible.' }
  }
  if (card.status !== 'IN_PREPARATION') {
    return { card: null, error: 'La tarjeta debe estar En preparación para editar líneas.' }
  }
  if (!card.locked_by_user_id) {
    return { card: null, error: 'Abre la nota para registrarla como responsable antes de editar cantidades.' }
  }
  if (!puedeOperarPreparacionV2(access, card)) {
    return { card: null, error: 'Esta preparación está asignada a otro usuario.' }
  }
  return { card, error: null }
}

async function flagPreparationV2BsaleDocumentMismatch(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationV2CardRecord,
  effectiveCurrentNvId: number,
  activeLines: PersistedPetgroupPreparationLine[],
): Promise<string | null> {
  const currentSnapshots = await loadPreparationV2CurrentSnapshots(db, [{
    card_id: card.id,
    company_id: card.company_id,
    status: card.status,
    nv_bsale_id: effectiveCurrentNvId,
  }])
  const currentSnapshot = currentSnapshots.get(card.id)
  if (!currentSnapshot) {
    return 'No se encontró la versión vigente de la Nota de Venta en el espejo Bsale para marcar los cambios pendientes.'
  }

  const { data: stateData, error: stateError } = await db
    .schema('logistica')
    .from('sales_order_preparation_v2_bsale_state')
    .select('baseline_snapshot, has_bsale_change, bsale_change_diff, flagged_at')
    .eq('card_id', card.id)
    .maybeSingle()
  if (stateError) {
    return `No se pudo revisar el estado V2 de cambios Bsale: ${stateError.message}`
  }
  const existingState = stateData as {
    baseline_snapshot?: unknown
    has_bsale_change?: boolean | null
    bsale_change_diff?: unknown
    flagged_at?: string | null
  } | null

  let baselineSnapshot = existingState && isPreparationV2BsaleSnapshot(existingState.baseline_snapshot)
    ? existingState.baseline_snapshot
    : null
  if (!baselineSnapshot) {
    baselineSnapshot = buildPseudoBaselineFromActiveLines(currentSnapshot, activeLines)
    const previousNvId = activeLines
      .map(line => toFiniteNumberOrNull(line.bsale_nv_id))
      .find(value => value != null && value > 0)
    if (previousNvId != null && previousNvId !== effectiveCurrentNvId) {
      baselineSnapshot = {
        ...baselineSnapshot,
        header: {
          ...baselineSnapshot.header,
          documentId: previousNvId,
        },
      }
    }
  }

  let diff = diffPreparationV2BsaleSnapshots(baselineSnapshot, currentSnapshot)
  if (!diff) {
    const previousDocumentId = baselineSnapshot.header.documentId
    const currentDocumentId = currentSnapshot.header.documentId ?? effectiveCurrentNvId
    const fallbackDiff: PreparationV2BsaleChangeDiff = {
      schemaVersion: 1,
      totalChanges: 1,
      summary: [`ID interno NV: ${previousDocumentId ?? '—'} → ${currentDocumentId}`],
      header: [{
        field: 'documentId',
        label: 'ID interno NV',
        previous: previousDocumentId,
        current: currentDocumentId,
      }],
      lines: [],
    }
    diff = fallbackDiff
  }

  const nowIso = new Date().toISOString()
  const wasFlagged = existingState?.has_bsale_change === true
  const { error: upsertError } = await db
    .schema('logistica')
    .from('sales_order_preparation_v2_bsale_state')
    .upsert({
      card_id: card.id,
      company_id: card.company_id,
      baseline_snapshot: baselineSnapshot,
      has_bsale_change: true,
      bsale_change_diff: diff,
      last_status: card.status,
      flagged_at: wasFlagged ? existingState?.flagged_at ?? nowIso : nowIso,
      last_checked_at: nowIso,
      updated_at: nowIso,
    }, { onConflict: 'card_id' })
  if (upsertError) {
    return `No se pudo marcar la tarjeta con cambios Bsale pendientes: ${upsertError.message}`
  }
  return null
}

async function ensurePreparationV2LinesMaterialized(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  cardId: string,
  actorUserId: string,
  options: { targetStatus?: string | null } = {},
): Promise<string | null> {
  const { data: cardData, error: cardError } = await db
    .schema('logistica')
    .from('sales_order_preparation_cards')
    .select('id, company_id, status, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio, canonical_bsale_token')
    .eq('id', cardId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (cardError || !cardData) {
    return cardError?.message ?? 'Tarjeta no encontrada para materializar líneas.'
  }
  const card = cardData as PreparationV2CardRecord
  const effectiveCurrentNvId = await resolvePreparationV2CurrentNvId(db, card)
  if (!Number.isSafeInteger(effectiveCurrentNvId) || effectiveCurrentNvId <= 0) {
    return 'La Nota de Venta no tiene una versión vigente válida para materializar líneas.'
  }

  const { data: activeLinesData, error: activeLinesError } = await db
    .schema('logistica')
    .from('sales_order_preparation_lines')
    .select('id, company_id, card_id, bsale_nv_id, bsale_detail_id, bsale_variant_id, sku, product_name, requested_quantity, prepared_quantity, line_status, excluded_from_dispatch, source_snapshot, retired_at')
    .eq('company_id', companyId)
    .eq('card_id', cardId)
    .is('retired_at', null)
    .order('bsale_detail_id', { ascending: true })
  if (activeLinesError) {
    return `No se pudieron verificar las líneas de preparación: ${activeLinesError.message}`
  }
  const activeLines = (activeLinesData ?? []) as PersistedPetgroupPreparationLine[]
  const mismatchedLines = activeLines.filter(line => Number(line.bsale_nv_id) !== effectiveCurrentNvId)

  if (activeLines.length > 0 && mismatchedLines.length === 0) return null

  const canRematerializeSilently = card.status === 'PENDING_ROUTE_PREP'
    && (options.targetStatus == null || options.targetStatus === 'IN_PREPARATION')
  if (activeLines.length > 0 && !canRematerializeSilently) {
    if (isPreparationV2ChangeTrackedStatus(card.status)) {
      return flagPreparationV2BsaleDocumentMismatch(db, card, effectiveCurrentNvId, activeLines)
    }
    return `No se pueden re-materializar líneas de una tarjeta en estado ${card.status}.`
  }

  const { data: currentDocData, error: currentDocError } = await db
    .schema('integraciones')
    .from('bsale_documents')
    .select('bsale_id, number, state, document_type_id, raw_json')
    .eq('company_id', card.company_id)
    .eq('bsale_id', effectiveCurrentNvId)
    .maybeSingle()
  if (currentDocError || !currentDocData) {
    return 'La Nota de Venta vigente no existe en el espejo Bsale sincronizado.'
  }
  const currentDoc = currentDocData as {
    bsale_id?: number | string | null
    number?: number | string | null
    state?: number | string | null
    document_type_id?: number | string | null
    raw_json?: Record<string, unknown> | null
  }
  const currentDocToken = typeof currentDoc.raw_json?.token === 'string'
    ? currentDoc.raw_json.token.trim()
    : ''
  const canonicalToken = typeof card.canonical_bsale_token === 'string'
    ? card.canonical_bsale_token.trim()
    : ''
  if (
    Number(currentDoc.document_type_id) !== 23
    || Number(currentDoc.state) !== 0
    || String(currentDoc.number ?? '') !== String(card.bsale_nv_folio ?? '')
    || (canonicalToken && currentDocToken !== canonicalToken)
  ) {
    return 'La Nota de Venta vigente no coincide con el folio, token y empresa.'
  }

  const currentSnapshots = await loadPreparationV2CurrentSnapshots(db, [{
    card_id: card.id,
    company_id: card.company_id,
    status: card.status,
    nv_bsale_id: effectiveCurrentNvId,
  }])
  const currentSnapshot = currentSnapshots.get(card.id)
  if (!currentSnapshot) {
    return 'No se encontró la Nota de Venta vigente en el espejo Bsale sincronizado.'
  }
  const normalizedCurrentLines = currentSnapshot.lines.map(normalizePreparationV2BsaleLine)
  if (normalizedCurrentLines.length === 0) {
    return 'La Nota de Venta vigente no tiene productos para preparar.'
  }
  if (normalizedCurrentLines.some(line => (
    line.detailId == null || !Number.isSafeInteger(line.detailId) || line.detailId <= 0
  ))) {
    return 'La Nota de Venta vigente tiene productos sin detail_id válido.'
  }

  const nowIso = new Date().toISOString()
  if (mismatchedLines.length > 0) {
    const { data: retiredLines, error: retireError } = await db
      .schema('logistica')
      .from('sales_order_preparation_lines')
      .update({
        prepared_quantity: null,
        line_status: 'PENDING',
        excluded_from_dispatch: false,
        confirmed_by: null,
        confirmed_at: null,
        retired_at: nowIso,
        retired_by: actorUserId,
        updated_at: nowIso,
      })
      .in('id', mismatchedLines.map(line => line.id))
      .eq('company_id', companyId)
      .eq('card_id', cardId)
      .is('retired_at', null)
      .select('id')
    if (retireError) {
      return `No se pudieron retirar las líneas obsoletas de la Nota de Venta: ${retireError.message}`
    }
    if ((retiredLines ?? []).length !== mismatchedLines.length) {
      return 'No se pudieron retirar todas las líneas obsoletas de la Nota de Venta.'
    }
  }

  const rows = normalizedCurrentLines.map(line => ({
    company_id: card.company_id,
    card_id: card.id,
    bsale_nv_id: effectiveCurrentNvId,
    bsale_detail_id: line.detailId as number,
    bsale_variant_id: line.variantId,
    sku: line.sku,
    product_name: line.productName || 'Producto sin descripción',
    requested_quantity: line.quantity,
    prepared_quantity: null,
    line_status: 'PENDING',
    excluded_from_dispatch: false,
    confirmed_by: null,
    confirmed_at: null,
    source_snapshot: buildPreparationV2LineSourceSnapshot(line, currentSnapshot, card, effectiveCurrentNvId),
    created_at: nowIso,
    updated_at: nowIso,
  }))

  const { error: insertError } = await db
    .schema('logistica')
    .from('sales_order_preparation_lines')
    .upsert(rows, { onConflict: 'company_id,card_id,bsale_detail_id', ignoreDuplicates: true })
  if (insertError) {
    return `No se pudieron materializar las líneas vigentes de la Nota de Venta: ${insertError.message}`
  }

  const { data: finalLinesData, error: finalLinesError } = await db
    .schema('logistica')
    .from('sales_order_preparation_lines')
    .select('id, bsale_nv_id, bsale_detail_id')
    .eq('company_id', card.company_id)
    .eq('card_id', card.id)
    .is('retired_at', null)
  if (finalLinesError) {
    return `No se pudieron verificar las líneas materializadas: ${finalLinesError.message}`
  }
  const expectedDetailIds = new Set(rows.map(row => String(row.bsale_detail_id)))
  const finalLines = (finalLinesData ?? []) as Array<{
    id: string
    bsale_nv_id: number | string
    bsale_detail_id: number | string
  }>
  if (
    finalLines.length !== expectedDetailIds.size
    || finalLines.some(line => (
      Number(line.bsale_nv_id) !== effectiveCurrentNvId
      || !expectedDetailIds.has(String(line.bsale_detail_id))
    ))
  ) {
    return 'Las líneas activas de preparación no coinciden con la versión vigente de la Nota de Venta. Revisa el espejo Bsale antes de continuar.'
  }

  if (Number(card.current_bsale_nv_id) !== effectiveCurrentNvId) {
    const { error: updateCardError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .update({ current_bsale_nv_id: effectiveCurrentNvId, updated_at: nowIso })
      .eq('id', card.id)
      .eq('company_id', card.company_id)
    if (updateCardError) {
      return `No se pudo actualizar la NV vigente de la tarjeta: ${updateCardError.message}`
    }
  }

  if (card.status === 'PENDING_ROUTE_PREP') {
    const { error: stateDeleteError } = await db
      .schema('logistica')
      .from('sales_order_preparation_v2_bsale_state')
      .delete()
      .eq('card_id', card.id)
    if (stateDeleteError) {
      console.error('[ensurePreparationV2LinesMaterialized] state delete error:', stateDeleteError)
    }
  }

  return null
}

/**
 * Registra al usuario que abre una tarjeta En preparación como responsable
 * (locked_by + assigned) y asegura el snapshot de líneas en estado PENDING,
 * sin cantidades precargadas.
 */
export async function openPreparationCardV2(cardId: string): Promise<PreparationCardOpenV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      lockedByUserId: null,
      lockedByUserName: null,
      lockedAt: null,
    }
  }

  if (!cardId) {
    return {
      ok: false,
      status: 'ERROR',
      error: 'Tarjeta inválida.',
      cardId,
      lockedByUserId: null,
      lockedByUserName: null,
      lockedAt: null,
    }
  }

  try {
    const db = createAdminClient()
    const { data: cardData, error: cardError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .select('id, company_id, status, locked_by_user_id, locked_at, assigned_user_id')
      .eq('id', cardId)
      .maybeSingle()
    if (cardError || !cardData) {
      return {
        ok: false,
        status: 'ERROR',
        error: cardError?.message ?? 'Tarjeta no encontrada.',
        cardId,
        lockedByUserId: null,
        lockedByUserName: null,
        lockedAt: null,
      }
    }
    const card = cardData as {
      id: string
      company_id: string
      status: string
      locked_by_user_id: string | null
      locked_at: string | null
      assigned_user_id: string | null
    }
    if (access.companyId && card.company_id !== access.companyId) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'Tarjeta no disponible.',
        cardId,
        lockedByUserId: null,
        lockedByUserName: null,
        lockedAt: null,
      }
    }
    if (card.status !== 'IN_PREPARATION') {
      return {
        ok: true,
        status: 'NOT_IN_PREPARATION',
        error: null,
        cardId: card.id,
        lockedByUserId: card.locked_by_user_id,
        lockedByUserName: null,
        lockedAt: card.locked_at,
      }
    }

    const getUserName = async (userId: string | null): Promise<string | null> => {
      if (!userId) return null
      const { data: userData } = await db
        .from('users')
        .select('nombre, apellido')
        .eq('id', userId)
        .maybeSingle()
      const name = `${(userData as { nombre?: unknown } | null)?.nombre ?? ''} ${(userData as { apellido?: unknown } | null)?.apellido ?? ''}`.trim()
      return name || null
    }

    if (card.locked_by_user_id && card.locked_by_user_id !== access.user.id) {
      const lockedByName = await getUserName(card.locked_by_user_id)
      if (access.isSuperUsuario) {
        return {
          ok: true,
          status: 'SUPERVISOR',
          error: null,
          cardId: card.id,
          lockedByUserId: card.locked_by_user_id,
          lockedByUserName: lockedByName,
          lockedAt: card.locked_at,
        }
      }
      return {
        ok: false,
        status: 'LOCKED_BY_OTHER',
        error: `Esta preparación está asignada a ${lockedByName ? lockedByName : 'otro usuario'}.`,
        cardId: card.id,
        lockedByUserId: card.locked_by_user_id,
        lockedByUserName: lockedByName,
        lockedAt: card.locked_at,
      }
    }

    const materializeError = await ensurePreparationV2LinesMaterialized(
      db,
      card.company_id,
      card.id,
      access.user.id,
    )
    if (materializeError) {
      return {
        ok: false,
        status: 'ERROR',
        error: materializeError,
        cardId: card.id,
        lockedByUserId: card.locked_by_user_id,
        lockedByUserName: null,
        lockedAt: card.locked_at,
      }
    }

    const nowIso = new Date().toISOString()
    const alreadyOwned = card.locked_by_user_id === access.user.id
    const actorName = await getUserName(access.user.id)
    if (!alreadyOwned) {
      const { data: updatedCard, error: updateError } = await db
        .schema('logistica')
        .from('sales_order_preparation_cards')
        .update({
          assigned_user_id: access.user.id,
          locked_by_user_id: access.user.id,
          locked_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', card.id)
        .eq('company_id', card.company_id)
        .is('locked_by_user_id', null)
        .select('id')
        .maybeSingle()
      if (updateError) {
        return {
          ok: false,
          status: 'ERROR',
          error: updateError.message,
          cardId: card.id,
          lockedByUserId: card.locked_by_user_id,
          lockedByUserName: null,
          lockedAt: card.locked_at,
        }
      }
      if (!updatedCard) {
        const { data: latestCard } = await db
          .schema('logistica')
          .from('sales_order_preparation_cards')
          .select('locked_by_user_id, locked_at')
          .eq('id', card.id)
          .maybeSingle()
        const latest = latestCard as { locked_by_user_id: string | null; locked_at: string | null } | null
        const latestName = await getUserName(latest?.locked_by_user_id ?? null)
        return {
          ok: false,
          status: latest?.locked_by_user_id === access.user.id ? 'OWNED' : 'LOCKED_BY_OTHER',
          error: latest?.locked_by_user_id === access.user.id ? null : `Esta preparación está asignada a ${latestName ? latestName : 'otro usuario'}.`,
          cardId: card.id,
          lockedByUserId: latest?.locked_by_user_id ?? null,
          lockedByUserName: latestName,
          lockedAt: latest?.locked_at ?? null,
        }
      }

      const { error: movementError } = await db
        .schema('logistica')
        .from('sales_order_preparation_movements')
        .insert({
          company_id: card.company_id,
          card_id: card.id,
          from_status: 'IN_PREPARATION',
          to_status: 'IN_PREPARATION',
          moved_by: access.user.id,
          movement_source: 'USER',
          observation: null,
          metadata: {
            event: 'PREPARATION_OPENED',
            source: 'PREPARATION_V2',
            locked_by_user_id: access.user.id,
            moved_by_name: actorName,
            new_user_id: access.user.id,
            new_user_name: actorName,
          },
          created_at: nowIso,
        })
      if (movementError) {
        console.error('[openPreparationCardV2] movement log error:', movementError)
      }
    }

    return {
      ok: true,
      status: 'OWNED',
      error: null,
      cardId: card.id,
      lockedByUserId: access.user.id,
      lockedByUserName: actorName,
      lockedAt: alreadyOwned ? card.locked_at : nowIso,
    }
  } catch (error) {
    console.error('[openPreparationCardV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo registrar la apertura de la preparación.',
      cardId,
      lockedByUserId: null,
      lockedByUserName: null,
      lockedAt: null,
    }
  }
}

/**
 * Guarda la cantidad a despachar de una línea en tarjetas En preparación.
 * V2 no ejecuta validaciones comerciales ni consultas Bsale en vivo:
 * - Permite 0 hasta requested_quantity (bloquea sobre-preparación).
 * - Cantidad 0 excluye la línea (prepared_quantity = 0, excluded_from_dispatch = true).
 * - Cantidad igual a lo solicitado confirma (CONFIRMED); menor cantidad queda
 *   como parcial/incidencia operativa (INCIDENT, compatible con el CHECK vigente).
 */
export async function savePreparationLineQuantityV2(
  cardId: string,
  lineId: string,
  preparedQuantity: number,
): Promise<PreparationLineV2MutationResult> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      lineId: lineId || null,
    }
  }

  if (!cardId || !lineId) {
    return { ok: false, status: 'ERROR', error: 'Línea o tarjeta inválida.', cardId, lineId: lineId || null }
  }
  if (typeof preparedQuantity !== 'number' || !Number.isFinite(preparedQuantity) || preparedQuantity < 0) {
    return {
      ok: false,
      status: 'ERROR',
      error: 'La cantidad a despachar debe estar entre 0 y la cantidad solicitada.',
      cardId,
      lineId,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2EditableCard(db, access, cardId)
    if (!cardResult.card) {
      return { ok: false, status: 'ERROR', error: cardResult.error, cardId, lineId }
    }
    const card = cardResult.card

    const { data: lineData, error: lineError } = await db
      .schema('logistica')
      .from('sales_order_preparation_lines')
      .select('id, requested_quantity, prepared_quantity, line_status, excluded_from_dispatch')
      .eq('id', lineId)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .is('retired_at', null)
      .maybeSingle()

    if (lineError || !lineData) {
      return {
        ok: false,
        status: 'ERROR',
        error: lineError?.message ?? 'Línea de preparación no encontrada.',
        cardId: card.id,
        lineId,
      }
    }

    const requestedQuantity = toFiniteNumberOrNull((lineData as { requested_quantity?: unknown }).requested_quantity) ?? 0
    if (preparedQuantity > requestedQuantity) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La cantidad a despachar no puede superar la cantidad solicitada.',
        cardId: card.id,
        lineId,
      }
    }

    const isExcluded = preparedQuantity === 0
    const nowIso = new Date().toISOString()
    const updatePayload: Record<string, unknown> = {
      prepared_quantity: preparedQuantity,
      line_status: isExcluded || preparedQuantity < requestedQuantity ? 'INCIDENT' : 'CONFIRMED',
      excluded_from_dispatch: isExcluded,
      confirmed_by: access.user.id,
      confirmed_at: nowIso,
      updated_at: nowIso,
    }

    const { data: updated, error: updateError } = await db
      .schema('logistica')
      .from('sales_order_preparation_lines')
      .update(updatePayload)
      .eq('id', lineId)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .is('retired_at', null)
      .select('id')
      .maybeSingle()

    if (updateError || !updated) {
      return {
        ok: false,
        status: 'ERROR',
        error: updateError?.message ?? 'No se pudo actualizar la línea de preparación.',
        cardId: card.id,
        lineId,
      }
    }

    return {
      ok: true,
      status: isExcluded ? 'EXCLUDED' : 'UPDATED',
      error: null,
      cardId: card.id,
      lineId,
    }
  } catch (error) {
    console.error('[savePreparationLineQuantityV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo guardar la cantidad de la línea.',
      cardId,
      lineId,
    }
  }
}

/**
 * Completa todas las líneas activas pendientes de una tarjeta En preparación,
 * igualando prepared_quantity = requested_quantity y confirmándolas.
 */
export async function registerAllPreparationLinesV2(
  cardId: string,
): Promise<RegisterAllPreparationLinesV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      updatedCount: 0,
      totalCount: 0,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2EditableCard(db, access, cardId)
    if (!cardResult.card) {
      return {
        ok: false,
        status: 'ERROR',
        error: cardResult.error,
        cardId,
        updatedCount: 0,
        totalCount: 0,
      }
    }
    const card = cardResult.card

    const { data: linesData, error: linesError } = await db
      .schema('logistica')
      .from('sales_order_preparation_lines')
      .select('id, requested_quantity, prepared_quantity, line_status, excluded_from_dispatch')
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .is('retired_at', null)
      .order('bsale_detail_id', { ascending: true })

    if (linesError) {
      return {
        ok: false,
        status: 'ERROR',
        error: `No se pudieron cargar las líneas: ${linesError.message}`,
        cardId: card.id,
        updatedCount: 0,
        totalCount: 0,
      }
    }

    const activeLines = (linesData ?? []) as Array<{
      id: string
      requested_quantity: number | string
      prepared_quantity: number | string | null
      line_status: string | null
      excluded_from_dispatch: boolean
    }>
    const pendingLines = activeLines.filter(line => (
      !line.excluded_from_dispatch
      && (line.prepared_quantity == null || line.line_status === 'PENDING')
    ))

    if (pendingLines.length === 0) {
      return {
        ok: true,
        status: 'UPDATED',
        error: null,
        cardId: card.id,
        updatedCount: 0,
        totalCount: 0,
      }
    }

    const nowIso = new Date().toISOString()
    let updatedCount = 0

    for (const line of pendingLines) {
      const requestedQuantity = toFiniteNumberOrNull(line.requested_quantity) ?? 0
      const preparedQuantity = requestedQuantity > 0 ? requestedQuantity : 0
      const isExcluded = preparedQuantity === 0
      const { data: updated, error: updateError } = await db
        .schema('logistica')
        .from('sales_order_preparation_lines')
        .update({
          prepared_quantity: preparedQuantity,
          line_status: isExcluded ? 'INCIDENT' : 'CONFIRMED',
          excluded_from_dispatch: isExcluded,
          confirmed_by: access.user.id,
          confirmed_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', line.id)
        .eq('company_id', card.company_id)
        .eq('card_id', card.id)
        .is('retired_at', null)
        .select('id')
        .maybeSingle()

      if (updateError || !updated) {
        return {
          ok: false,
          status: 'ERROR',
          error: updateError?.message ?? 'No se pudo registrar una de las líneas pendientes.',
          cardId: card.id,
          updatedCount,
          totalCount: pendingLines.length,
        }
      }
      updatedCount += 1
    }

    return {
      ok: true,
      status: 'UPDATED',
      error: null,
      cardId: card.id,
      updatedCount,
      totalCount: pendingLines.length,
    }
  } catch (error) {
    console.error('[registerAllPreparationLinesV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudieron registrar todas las líneas pendientes.',
      cardId,
      updatedCount: 0,
      totalCount: 0,
    }
  }
}

/**
 * Excluye una línea del despacho dejando prepared_quantity = 0.
 * Acepta un motivo opcional por paridad de firma; V2 no lo usa para bloquear
 * ni para abrir incidencias comerciales de reconciliación.
 */
export async function excludePreparationLineV2(
  cardId: string,
  lineId: string,
  reason?: string | null,
): Promise<PreparationLineV2MutationResult> {
  void reason
  const result = await savePreparationLineQuantityV2(cardId, lineId, 0)
  return {
    ...result,
    status: result.ok ? 'EXCLUDED' : result.status,
  }
}

export type PreparationAuditMutationV2Result = {
  ok: boolean
  status: 'TAKEN' | 'UPDATED' | 'RESOLVED' | 'FINALIZED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  auditId: string | null
  commercialVerificationPending?: boolean
}

export type PreparationAuditLineConfirmV2Result = {
  ok: boolean
  status: 'UPDATED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  auditId: string | null
  lineId: string | null
  incidentId: string | null
  lineStatus: string | null
}

export type PreparationAuditBulkV2Result = {
  ok: boolean
  status: 'UPDATED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  updatedCount: number
  totalCount: number
}

const PREPARATION_AUDIT_INCIDENT_TYPES = new Set<PreparationAuditIncidentTypeV2>([
  'QUANTITY_LOWER_THAN_PREPARED',
  'QUANTITY_GREATER_THAN_PREPARED',
  'WRONG_PRODUCT',
  'DAMAGED_PRODUCT',
  'PRODUCT_NOT_FOUND',
  'OTHER',
])

type PreparationAuditCardV2 = {
  id: string
  company_id: string
  status: string
  bsale_nv_id: number
  current_bsale_nv_id: number | null
  bsale_nv_folio: string | null
  canonical_bsale_token: string | null
  assigned_user_id: string | null
  locked_by_user_id: string | null
}

type PreparationAuditSessionV2 = {
  id: string
  company_id: string
  card_id: string
  status: string
  cycle_no: number
  locked_by_user_id: string | null
  locked_at: string | null
  assigned_auditor_user_id: string | null
  package_count: number | null
  prepared_by_user_id_snapshot: string | null
}

type PreparationAuditLineRowV2 = {
  id: string
  company_id: string
  audit_id: string
  card_id: string
  preparation_line_id: string
  bsale_detail_id: number
  requested_quantity_snapshot: number | string
  prepared_quantity_snapshot: number | string
  audit_quantity: number | string | null
  line_status: string
}

async function loadPreparationV2AuditCard(
  db: ReturnType<typeof createAdminClient>,
  access: PreparationV2Access,
  cardId: string,
): Promise<{ card: PreparationAuditCardV2 | null; error: string | null }> {
  if (!cardId) return { card: null, error: 'Tarjeta inválida.' }
  const { data, error } = await db
    .schema('logistica')
    .from('sales_order_preparation_cards')
    .select('id, company_id, status, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio, canonical_bsale_token, assigned_user_id, locked_by_user_id')
    .eq('id', cardId)
    .maybeSingle()
  if (error || !data) {
    return { card: null, error: error?.message ?? 'Tarjeta no encontrada.' }
  }
  const card = data as PreparationAuditCardV2
  if (access.companyId && card.company_id !== access.companyId) {
    return { card: null, error: 'Tarjeta no disponible.' }
  }
  if (card.status !== 'IN_AUDIT') {
    return { card: null, error: 'La tarjeta debe estar En auditoría.' }
  }
  return { card, error: null }
}

async function loadOpenPreparationV2AuditSession(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationAuditCardV2,
  auditId?: string | null,
): Promise<{ audit: PreparationAuditSessionV2 | null; error: string | null }> {
  let query = db
    .schema('logistica')
    .from('sales_order_audits')
    .select('id, company_id, card_id, status, cycle_no, locked_by_user_id, locked_at, assigned_auditor_user_id, package_count, prepared_by_user_id_snapshot')
    .eq('company_id', card.company_id)
    .eq('card_id', card.id)
    .eq('status', 'OPEN')
  if (auditId) query = query.eq('id', auditId)
  const { data, error } = await query
    .order('cycle_no', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) return { audit: null, error: error.message }
  if (!data) {
    return {
      audit: null,
      error: auditId
        ? 'La sesión de auditoría no está abierta.'
        : 'La auditoría aún no tiene responsable. Toma la auditoría antes de continuar.',
    }
  }
  return { audit: data as PreparationAuditSessionV2, error: null }
}

function getPreparationV2AuditOwnerError(
  audit: PreparationAuditSessionV2,
  userId: string,
): string | null {
  if (!audit.locked_by_user_id) {
    return 'Esta auditoría aún no tiene responsable. Tómala antes de continuar.'
  }
  if (audit.locked_by_user_id !== userId) {
    return 'Esta auditoría está asignada a otro usuario.'
  }
  return null
}

async function ensurePreparationV2AuditSnapshotLines(
  db: ReturnType<typeof createAdminClient>,
  card: PreparationAuditCardV2,
  auditId: string,
  nowIso: string,
): Promise<string | null> {
  const { data: prepLinesData, error: prepLinesError } = await db
    .schema('logistica')
    .from('sales_order_preparation_lines')
    .select('id, bsale_nv_id, bsale_detail_id, bsale_variant_id, sku, product_name, requested_quantity, prepared_quantity, excluded_from_dispatch')
    .eq('company_id', card.company_id)
    .eq('card_id', card.id)
    .is('retired_at', null)
    .order('bsale_detail_id', { ascending: true })

  if (prepLinesError) {
    return `No se pudieron cargar las líneas de preparación: ${prepLinesError.message}`
  }
  const prepLines = (prepLinesData ?? []) as Array<Record<string, unknown>>
  if (prepLines.length === 0) {
    return 'La tarjeta no tiene líneas de preparación para auditar.'
  }
  const resolvedNames = await resolvePreparationV2LineProductNames(
    db,
    card.company_id,
    prepLines.map(line => ({
      nvId: toFiniteNumberOrNull(line.bsale_nv_id),
      detailId: toFiniteNumberOrNull(line.bsale_detail_id),
      variantId: toFiniteNumberOrNull(line.bsale_variant_id),
      fallbackName: typeof line.product_name === 'string' ? line.product_name : null,
    })),
  )

  const snapshotRows = prepLines.map((line, index) => ({
    company_id: card.company_id,
    audit_id: auditId,
    card_id: card.id,
    preparation_line_id: String(line.id),
    bsale_detail_id: Number(line.bsale_detail_id ?? 0),
    bsale_variant_id: toFiniteNumberOrNull(line.bsale_variant_id),
    sku: line.sku == null ? null : String(line.sku),
    product_name: resolvedNames[index] ?? 'Producto sin descripción',
    requested_quantity_snapshot: toFiniteNumberOrNull(line.requested_quantity) ?? 0,
    prepared_quantity_snapshot: toFiniteNumberOrNull(line.prepared_quantity) ?? 0,
    excluded_from_dispatch_snapshot: Boolean(line.excluded_from_dispatch),
    audit_quantity: null,
    line_status: 'PENDING',
    confirmed_by: null,
    confirmed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  }))

  const { error: insertError } = await db
    .schema('logistica')
    .from('sales_order_audit_lines')
    .upsert(snapshotRows, {
      onConflict: 'company_id,audit_id,preparation_line_id',
      ignoreDuplicates: true,
    })
  if (insertError) {
    return `No se pudo materializar el snapshot de auditoría: ${insertError.message}`
  }
  return null
}

async function confirmPreparationAuditLineRecordV2(
  db: ReturnType<typeof createAdminClient>,
  access: PreparationV2Access,
  card: PreparationAuditCardV2,
  audit: PreparationAuditSessionV2,
  line: PreparationAuditLineRowV2,
  input: {
    auditQuantity: number
    incidentType?: PreparationAuditIncidentTypeV2 | string | null
    observation?: string | null
  },
): Promise<{ ok: boolean; error: string | null; incidentId: string | null; lineStatus: string | null }> {
  const auditQuantity = input.auditQuantity
  if (typeof auditQuantity !== 'number' || !Number.isFinite(auditQuantity) || auditQuantity < 0) {
    return { ok: false, error: 'La cantidad auditada debe ser mayor o igual a 0.', incidentId: null, lineStatus: null }
  }

  const requestedQuantity = toFiniteNumberOrNull(line.requested_quantity_snapshot) ?? 0
  const preparedQuantity = toFiniteNumberOrNull(line.prepared_quantity_snapshot) ?? 0
  // En líneas agregadas o con cantidad ajustada por un cambio Bsale aceptado
  // durante En auditoría, la cantidad esperada es la solicitada vigente; para
  // el resto de líneas sigue siendo la cantidad preparada.
  const expectedQuantity = requestedQuantity !== preparedQuantity ? requestedQuantity : preparedQuantity
  const usesBsaleExpectedQuantity = requestedQuantity !== preparedQuantity
  const rawIncidentType = typeof input.incidentType === 'string'
    ? input.incidentType.trim().toUpperCase()
    : ''
  let incidentType: PreparationAuditIncidentTypeV2 | null = null
  if (rawIncidentType) {
    if (!PREPARATION_AUDIT_INCIDENT_TYPES.has(rawIncidentType as PreparationAuditIncidentTypeV2)) {
      return { ok: false, error: 'Tipo de incidencia de auditoría inválido.', incidentId: null, lineStatus: null }
    }
    incidentType = rawIncidentType as PreparationAuditIncidentTypeV2
  } else if (auditQuantity < expectedQuantity) {
    incidentType = 'QUANTITY_LOWER_THAN_PREPARED'
  } else if (auditQuantity > expectedQuantity) {
    incidentType = 'QUANTITY_GREATER_THAN_PREPARED'
  }

  const observation = typeof input.observation === 'string' ? input.observation.trim() : ''
  if (incidentType === 'QUANTITY_LOWER_THAN_PREPARED' && auditQuantity >= expectedQuantity) {
    return { ok: false, error: 'La incidencia de cantidad menor no coincide con las cantidades.', incidentId: null, lineStatus: null }
  }
  if (incidentType === 'QUANTITY_GREATER_THAN_PREPARED' && auditQuantity <= expectedQuantity) {
    return { ok: false, error: 'La incidencia de cantidad mayor no coincide con las cantidades.', incidentId: null, lineStatus: null }
  }
  if (incidentType === 'PRODUCT_NOT_FOUND' && auditQuantity > 0) {
    return { ok: false, error: 'PRODUCT_NOT_FOUND sólo es válido con cantidad auditada 0.', incidentId: null, lineStatus: null }
  }
  if (incidentType === 'OTHER' && !observation) {
    return { ok: false, error: 'La observación es obligatoria para la incidencia OTRO.', incidentId: null, lineStatus: null }
  }

  const nowIso = new Date().toISOString()
  const { error: supersedeError } = await db
    .schema('logistica')
    .from('sales_order_audit_incidents')
    .update({ status: 'SUPERSEDED', updated_at: nowIso })
    .eq('company_id', card.company_id)
    .eq('audit_id', audit.id)
    .eq('audit_line_id', line.id)
    .eq('status', 'OPEN')
  if (supersedeError) {
    return { ok: false, error: supersedeError.message, incidentId: null, lineStatus: null }
  }

  let incidentId: string | null = null
  if (incidentType) {
    const { data: incidentData, error: incidentError } = await db
      .schema('logistica')
      .from('sales_order_audit_incidents')
      .insert({
        company_id: card.company_id,
        audit_id: audit.id,
        audit_line_id: line.id,
        card_id: card.id,
        preparation_line_id: line.preparation_line_id,
        requested_quantity_snapshot: requestedQuantity,
        prepared_quantity_snapshot: expectedQuantity,
        audit_quantity: auditQuantity,
        difference_vs_prepared: Number((auditQuantity - expectedQuantity).toFixed(6)),
        incident_type: incidentType,
        observation: observation || null,
        status: 'OPEN',
        detected_by: access.user.id,
        detected_at: nowIso,
        metadata: { source: 'PREPARATION_V2' },
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('id')
      .maybeSingle()
    if (incidentError || !incidentData) {
      return {
        ok: false,
        error: incidentError?.message ?? 'No se pudo registrar la incidencia de auditoría.',
        incidentId: null,
        lineStatus: null,
      }
    }
    incidentId = String((incidentData as { id: string }).id)
  }

  const lineStatus = incidentType
    ? 'INCIDENT'
    : (auditQuantity === expectedQuantity ? 'CONFIRMED' : 'INCIDENT')

  const lineUpdatePayload: Record<string, unknown> = {
    audit_quantity: auditQuantity,
    line_status: lineStatus,
    confirmed_by: access.user.id,
    confirmed_at: nowIso,
    updated_at: nowIso,
  }
  // El CHECK CONFIRMED => audit_quantity = prepared_quantity_snapshot exige
  // alinear el snapshot cuando la cantidad esperada viene de Bsale solicitado.
  if (lineStatus === 'CONFIRMED' && usesBsaleExpectedQuantity) {
    lineUpdatePayload.prepared_quantity_snapshot = expectedQuantity
  }

  const { data: updatedLine, error: updateError } = await db
    .schema('logistica')
    .from('sales_order_audit_lines')
    .update(lineUpdatePayload)
    .eq('id', line.id)
    .eq('company_id', card.company_id)
    .eq('audit_id', audit.id)
    .eq('card_id', card.id)
    .select('id')
    .maybeSingle()
  if (updateError || !updatedLine) {
    return {
      ok: false,
      error: updateError?.message ?? 'No se pudo actualizar la línea de auditoría.',
      incidentId,
      lineStatus: null,
    }
  }

  return { ok: true, error: null, incidentId, lineStatus }
}

/**
 * Toma la auditoría de una tarjeta En auditoría: crea o reutiliza la sesión
 * OPEN, materializa el snapshot de líneas y registra al responsable/auditor.
 * No aplica bloqueos comerciales Bsale.
 */
export async function takePreparationAuditV2(cardId: string): Promise<PreparationAuditMutationV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      auditId: null,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2AuditCard(db, access, cardId)
    if (!cardResult.card) {
      return { ok: false, status: 'ERROR', error: cardResult.error, cardId, auditId: null }
    }
    const card = cardResult.card
    const nowIso = new Date().toISOString()

    const { data: existingOpen, error: existingError } = await db
      .schema('logistica')
      .from('sales_order_audits')
      .select('id, company_id, card_id, status, cycle_no, locked_by_user_id, locked_at, assigned_auditor_user_id, package_count, prepared_by_user_id_snapshot')
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('status', 'OPEN')
      .order('cycle_no', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (existingError) {
      return { ok: false, status: 'ERROR', error: existingError.message, cardId: card.id, auditId: null }
    }

    const existingOpenRow = existingOpen as {
      id: string
      locked_by_user_id?: string | null
    } | null
    let auditId: string | null = existingOpenRow ? String(existingOpenRow.id) : null
    if (existingOpenRow?.locked_by_user_id && existingOpenRow.locked_by_user_id !== access.user.id) {
      const { data: lockedUserData } = await db
        .from('users')
        .select('nombre, apellido')
        .eq('id', existingOpenRow.locked_by_user_id)
        .maybeSingle()
      const lockedByName = `${(lockedUserData as { nombre?: unknown } | null)?.nombre ?? ''} ${(lockedUserData as { apellido?: unknown } | null)?.apellido ?? ''}`.trim()
      return {
        ok: false,
        status: 'ERROR',
        error: `Esta auditoría está siendo auditada por ${lockedByName || 'otro usuario'}.`,
        cardId: card.id,
        auditId,
      }
    }
    if (!auditId) {
      const { data: maxCycleRow, error: maxCycleError } = await db
        .schema('logistica')
        .from('sales_order_audits')
        .select('cycle_no')
        .eq('company_id', card.company_id)
        .eq('card_id', card.id)
        .order('cycle_no', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (maxCycleError) {
        return { ok: false, status: 'ERROR', error: maxCycleError.message, cardId: card.id, auditId: null }
      }
      const nextCycle = (toFiniteNumberOrNull((maxCycleRow as { cycle_no?: unknown } | null)?.cycle_no) ?? 0) + 1
      const { data: insertedAudit, error: insertAuditError } = await db
        .schema('logistica')
        .from('sales_order_audits')
        .insert({
          company_id: card.company_id,
          card_id: card.id,
          bsale_nv_id: card.current_bsale_nv_id ?? card.bsale_nv_id,
          bsale_nv_folio: card.bsale_nv_folio,
          cycle_no: nextCycle,
          status: 'OPEN',
          prepared_by_user_id_snapshot: card.assigned_user_id ?? card.locked_by_user_id ?? null,
          created_by: access.user.id,
          started_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .select('id')
        .maybeSingle()
      if (insertAuditError || !insertedAudit) {
        return {
          ok: false,
          status: 'ERROR',
          error: insertAuditError?.message ?? 'No se pudo crear la sesión de auditoría.',
          cardId: card.id,
          auditId: null,
        }
      }
      auditId = String((insertedAudit as { id: string }).id)
    }

    const snapshotError = await ensurePreparationV2AuditSnapshotLines(db, card, auditId, nowIso)
    if (snapshotError) {
      return { ok: false, status: 'ERROR', error: snapshotError, cardId: card.id, auditId }
    }

    const { data: updatedAudit, error: updateAuditError } = await db
      .schema('logistica')
      .from('sales_order_audits')
      .update({
        assigned_auditor_user_id: access.user.id,
        locked_by_user_id: access.user.id,
        locked_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', auditId)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('status', 'OPEN')
      .select('id')
      .maybeSingle()
    if (updateAuditError || !updatedAudit) {
      return {
        ok: false,
        status: 'ERROR',
        error: updateAuditError?.message ?? 'No se pudo registrar el responsable de la auditoría.',
        cardId: card.id,
        auditId,
      }
    }

    return { ok: true, status: 'TAKEN', error: null, cardId: card.id, auditId }
  } catch (error) {
    console.error('[takePreparationAuditV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo tomar la auditoría.',
      cardId,
      auditId: null,
    }
  }
}

/**
 * Confirma una línea de auditoría con cantidad auditada y, si corresponde,
 * una incidencia/observación compatible con el esquema vigente.
 */
export async function confirmPreparationAuditLineV2(input: {
  cardId: string
  auditLineId: string
  auditQuantity: number
  incidentType?: PreparationAuditIncidentTypeV2 | string | null
  observation?: string | null
}): Promise<PreparationAuditLineConfirmV2Result> {
  const { cardId, auditLineId } = input
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      auditId: null,
      lineId: auditLineId || null,
      incidentId: null,
      lineStatus: null,
    }
  }

  if (!cardId || !auditLineId) {
    return {
      ok: false,
      status: 'ERROR',
      error: 'Línea o tarjeta de auditoría inválida.',
      cardId,
      auditId: null,
      lineId: auditLineId || null,
      incidentId: null,
      lineStatus: null,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2AuditCard(db, access, cardId)
    if (!cardResult.card) {
      return {
        ok: false,
        status: 'ERROR',
        error: cardResult.error,
        cardId,
        auditId: null,
        lineId: auditLineId,
        incidentId: null,
        lineStatus: null,
      }
    }
    const card = cardResult.card

    const { data: lineData, error: lineError } = await db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .select('id, company_id, audit_id, card_id, preparation_line_id, bsale_detail_id, requested_quantity_snapshot, prepared_quantity_snapshot, audit_quantity, line_status')
      .eq('id', auditLineId)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .maybeSingle()
    if (lineError || !lineData) {
      return {
        ok: false,
        status: 'ERROR',
        error: lineError?.message ?? 'Línea de auditoría no encontrada.',
        cardId: card.id,
        auditId: null,
        lineId: auditLineId,
        incidentId: null,
        lineStatus: null,
      }
    }
    const line = lineData as PreparationAuditLineRowV2

    const { data: auditData, error: auditError } = await db
      .schema('logistica')
      .from('sales_order_audits')
      .select('id, company_id, card_id, status, cycle_no, locked_by_user_id, locked_at, assigned_auditor_user_id, package_count, prepared_by_user_id_snapshot')
      .eq('id', line.audit_id)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .maybeSingle()
    if (auditError || !auditData) {
      return {
        ok: false,
        status: 'ERROR',
        error: auditError?.message ?? 'Sesión de auditoría no encontrada.',
        cardId: card.id,
        auditId: line.audit_id,
        lineId: auditLineId,
        incidentId: null,
        lineStatus: null,
      }
    }
    const audit = auditData as PreparationAuditSessionV2
    if (audit.status !== 'OPEN') {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La sesión de auditoría no está abierta.',
        cardId: card.id,
        auditId: audit.id,
        lineId: auditLineId,
        incidentId: null,
        lineStatus: null,
      }
    }
    const ownerError = getPreparationV2AuditOwnerError(audit, access.user.id)
    if (ownerError) {
      return {
        ok: false,
        status: 'ERROR',
        error: ownerError,
        cardId: card.id,
        auditId: audit.id,
        lineId: auditLineId,
        incidentId: null,
        lineStatus: null,
      }
    }

    const result = await confirmPreparationAuditLineRecordV2(db, access, card, audit, line, {
      auditQuantity: input.auditQuantity,
      incidentType: input.incidentType ?? null,
      observation: input.observation ?? null,
    })
    return {
      ok: result.ok,
      status: result.ok ? 'UPDATED' : 'ERROR',
      error: result.error,
      cardId: card.id,
      auditId: audit.id,
      lineId: auditLineId,
      incidentId: result.incidentId,
      lineStatus: result.lineStatus,
    }
  } catch (error) {
    console.error('[confirmPreparationAuditLineV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo confirmar la línea de auditoría.',
      cardId,
      auditId: null,
      lineId: auditLineId,
      incidentId: null,
      lineStatus: null,
    }
  }
}

/**
 * Registra todas las líneas pendientes de auditoría con cantidad = preparado,
 * omitiendo líneas con incidencia abierta o excluidas explícitamente por la UI.
 */
export async function registerAllPreparationAuditLinesV2(
  cardId: string,
  auditLineIds?: string[] | null,
): Promise<PreparationAuditBulkV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      updatedCount: 0,
      totalCount: 0,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2AuditCard(db, access, cardId)
    if (!cardResult.card) {
      return { ok: false, status: 'ERROR', error: cardResult.error, cardId, updatedCount: 0, totalCount: 0 }
    }
    const card = cardResult.card

    const auditResult = await loadOpenPreparationV2AuditSession(db, card)
    if (!auditResult.audit) {
      return { ok: false, status: 'ERROR', error: auditResult.error, cardId: card.id, updatedCount: 0, totalCount: 0 }
    }
    const audit = auditResult.audit
    const ownerError = getPreparationV2AuditOwnerError(audit, access.user.id)
    if (ownerError) {
      return { ok: false, status: 'ERROR', error: ownerError, cardId: card.id, updatedCount: 0, totalCount: 0 }
    }

    const requestedIds = Array.isArray(auditLineIds)
      ? [...new Set(auditLineIds.filter(id => typeof id === 'string' && id.length > 0))]
      : []

    let linesQuery = db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .select('id, company_id, audit_id, card_id, preparation_line_id, bsale_detail_id, requested_quantity_snapshot, prepared_quantity_snapshot, audit_quantity, line_status')
      .eq('company_id', card.company_id)
      .eq('audit_id', audit.id)
      .eq('card_id', card.id)
      .eq('line_status', 'PENDING')
      .is('audit_quantity', null)
    if (requestedIds.length > 0) linesQuery = linesQuery.in('id', requestedIds)
    const { data: linesData, error: linesError } = await linesQuery.order('bsale_detail_id', { ascending: true })
    if (linesError) {
      return { ok: false, status: 'ERROR', error: linesError.message, cardId: card.id, updatedCount: 0, totalCount: 0 }
    }

    const { data: openIncidentsData, error: openIncidentsError } = await db
      .schema('logistica')
      .from('sales_order_audit_incidents')
      .select('audit_line_id')
      .eq('company_id', card.company_id)
      .eq('audit_id', audit.id)
      .eq('status', 'OPEN')
    if (openIncidentsError) {
      return { ok: false, status: 'ERROR', error: openIncidentsError.message, cardId: card.id, updatedCount: 0, totalCount: 0 }
    }
    const openIncidentLineIds = new Set(
      ((openIncidentsData ?? []) as Array<{ audit_line_id?: unknown }>)
        .map(row => String(row.audit_line_id ?? ''))
        .filter(Boolean),
    )

    const pendingLines = ((linesData ?? []) as PreparationAuditLineRowV2[])
      .filter(line => !openIncidentLineIds.has(line.id))
    if (pendingLines.length === 0) {
      return { ok: true, status: 'UPDATED', error: null, cardId: card.id, updatedCount: 0, totalCount: 0 }
    }

    let updatedCount = 0
    for (const line of pendingLines) {
      const requestedQuantity = toFiniteNumberOrNull(line.requested_quantity_snapshot) ?? 0
      const preparedQuantity = toFiniteNumberOrNull(line.prepared_quantity_snapshot) ?? 0
      const auditQuantity = requestedQuantity !== preparedQuantity ? requestedQuantity : preparedQuantity
      const result = await confirmPreparationAuditLineRecordV2(db, access, card, audit, line, {
        auditQuantity,
        incidentType: null,
        observation: null,
      })
      if (!result.ok) {
        return {
          ok: false,
          status: 'ERROR',
          error: result.error ?? 'No se pudo registrar una línea pendiente de auditoría.',
          cardId: card.id,
          updatedCount,
          totalCount: pendingLines.length,
        }
      }
      updatedCount += 1
    }

    return {
      ok: true,
      status: 'UPDATED',
      error: null,
      cardId: card.id,
      updatedCount,
      totalCount: pendingLines.length,
    }
  } catch (error) {
    console.error('[registerAllPreparationAuditLinesV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudieron registrar las líneas pendientes de auditoría.',
      cardId,
      updatedCount: 0,
      totalCount: 0,
    }
  }
}

export async function resolvePreparationAuditIncidentV2(input: {
  cardId: string
  auditId: string
  incidentId: string
  resolutionNote: string
}): Promise<PreparationAuditMutationV2Result> {
  const { cardId, auditId, incidentId } = input
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      auditId: auditId || null,
    }
  }

  const note = input.resolutionNote?.trim() ?? ''
  if (!note) {
    return { ok: false, status: 'ERROR', error: 'La observación de resolución es obligatoria.', cardId, auditId: auditId || null }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2AuditCard(db, access, cardId)
    if (!cardResult.card) {
      return { ok: false, status: 'ERROR', error: cardResult.error, cardId, auditId: auditId || null }
    }
    const card = cardResult.card
    const auditResult = await loadOpenPreparationV2AuditSession(db, card, auditId)
    if (!auditResult.audit) {
      return { ok: false, status: 'ERROR', error: auditResult.error, cardId: card.id, auditId: auditId || null }
    }
    const audit = auditResult.audit
    const ownerError = getPreparationV2AuditOwnerError(audit, access.user.id)
    if (ownerError) {
      return { ok: false, status: 'ERROR', error: ownerError, cardId: card.id, auditId: audit.id }
    }

    const { data: incidentData, error: incidentError } = await db
      .schema('logistica')
      .from('sales_order_audit_incidents')
      .select('id, status, metadata')
      .eq('id', incidentId)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('audit_id', audit.id)
      .maybeSingle()
    if (incidentError || !incidentData) {
      return {
        ok: false,
        status: 'ERROR',
        error: incidentError?.message ?? 'Incidencia de auditoría no encontrada.',
        cardId: card.id,
        auditId: audit.id,
      }
    }
    const incidentRow = incidentData as { id: string; status: string; metadata?: unknown }
    if (incidentRow.status !== 'OPEN') {
      return {
        ok: false,
        status: 'ERROR',
        error: `La incidencia ya no está abierta (estado actual: ${incidentRow.status}).`,
        cardId: card.id,
        auditId: audit.id,
      }
    }
    const existingMetadata = incidentRow.metadata && typeof incidentRow.metadata === 'object' && !Array.isArray(incidentRow.metadata)
      ? incidentRow.metadata as Record<string, unknown>
      : {}
    const nowIso = new Date().toISOString()
    const { data: updatedIncident, error: updateError } = await db
      .schema('logistica')
      .from('sales_order_audit_incidents')
      .update({
        status: 'RESOLVED',
        metadata: {
          ...existingMetadata,
          resolved_by: access.user.id,
          resolved_at: nowIso,
          resolution_note: note,
          resolution_source: 'PREPARATION_V2',
        },
        updated_at: nowIso,
      })
      .eq('id', incidentId)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('audit_id', audit.id)
      .eq('status', 'OPEN')
      .select('id')
      .maybeSingle()
    if (updateError || !updatedIncident) {
      return {
        ok: false,
        status: 'ERROR',
        error: updateError?.message ?? 'No se pudo resolver la incidencia de auditoría.',
        cardId: card.id,
        auditId: audit.id,
      }
    }

    return { ok: true, status: 'RESOLVED', error: null, cardId: card.id, auditId: audit.id }
  } catch (error) {
    console.error('[resolvePreparationAuditIncidentV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo resolver la incidencia de auditoría.',
      cardId,
      auditId: auditId || null,
    }
  }
}

export async function setPreparationAuditPackageCountV2(input: {
  cardId: string
  auditId: string
  packageCount: number
}): Promise<PreparationAuditMutationV2Result> {
  const { cardId, auditId } = input
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      auditId: auditId || null,
    }
  }

  if (!Number.isInteger(input.packageCount) || input.packageCount < 0) {
    return {
      ok: false,
      status: 'ERROR',
      error: 'La cantidad de bultos no puede ser negativa.',
      cardId,
      auditId: auditId || null,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2AuditCard(db, access, cardId)
    if (!cardResult.card) {
      return { ok: false, status: 'ERROR', error: cardResult.error, cardId, auditId: auditId || null }
    }
    const card = cardResult.card
    const auditResult = await loadOpenPreparationV2AuditSession(db, card, auditId)
    if (!auditResult.audit) {
      return { ok: false, status: 'ERROR', error: auditResult.error, cardId: card.id, auditId: auditId || null }
    }
    const audit = auditResult.audit
    const ownerError = getPreparationV2AuditOwnerError(audit, access.user.id)
    if (ownerError) {
      return { ok: false, status: 'ERROR', error: ownerError, cardId: card.id, auditId: audit.id }
    }

    const nowIso = new Date().toISOString()
    const { data: updatedAudit, error: updateError } = await db
      .schema('logistica')
      .from('sales_order_audits')
      .update({
        package_count: input.packageCount,
        updated_at: nowIso,
      })
      .eq('id', audit.id)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('status', 'OPEN')
      .select('id')
      .maybeSingle()
    if (updateError || !updatedAudit) {
      return {
        ok: false,
        status: 'ERROR',
        error: updateError?.message ?? 'No se pudo guardar la cantidad de bultos.',
        cardId: card.id,
        auditId: audit.id,
      }
    }

    return { ok: true, status: 'UPDATED', error: null, cardId: card.id, auditId: audit.id }
  } catch (error) {
    console.error('[setPreparationAuditPackageCountV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo guardar la cantidad de bultos.',
      cardId,
      auditId: auditId || null,
    }
  }
}

/**
 * Cierra la auditoría V2 y avanza la tarjeta a AUDITED (Pendientes de facturación).
 * Valida líneas auditadas, incidencias resueltas y bultos. Luego registra la
 * verificación comercial vigente contra Bsale para la auditoría recién cerrada;
 * si Bsale no está disponible, el cierre no se bloquea y la tarjeta queda con
 * la acción de reintentar la verificación comercial.
 */
export async function finalizePreparationAuditV2(
  cardId: string,
  auditId: string,
): Promise<PreparationAuditMutationV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      auditId: auditId || null,
    }
  }

  try {
    const db = createAdminClient()
    const cardResult = await loadPreparationV2AuditCard(db, access, cardId)
    if (!cardResult.card) {
      return { ok: false, status: 'ERROR', error: cardResult.error, cardId, auditId: auditId || null }
    }
    const card = cardResult.card
    const auditResult = await loadOpenPreparationV2AuditSession(db, card, auditId)
    if (!auditResult.audit) {
      return { ok: false, status: 'ERROR', error: auditResult.error, cardId: card.id, auditId: auditId || null }
    }
    const audit = auditResult.audit
    const ownerError = getPreparationV2AuditOwnerError(audit, access.user.id)
    if (ownerError) {
      return { ok: false, status: 'ERROR', error: ownerError, cardId: card.id, auditId: audit.id }
    }

    const { data: auditLinesData, error: auditLinesError } = await db
      .schema('logistica')
      .from('sales_order_audit_lines')
      .select('id, line_status, audit_quantity')
      .eq('company_id', card.company_id)
      .eq('audit_id', audit.id)
    if (auditLinesError) {
      return { ok: false, status: 'ERROR', error: auditLinesError.message, cardId: card.id, auditId: audit.id }
    }
    const auditLines = (auditLinesData ?? []) as Array<{ id: string; line_status: string; audit_quantity: unknown }>
    if (auditLines.length === 0) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La auditoría no tiene líneas registradas.',
        cardId: card.id,
        auditId: audit.id,
      }
    }
    const pendingCount = auditLines.filter(line => (
      line.line_status === 'PENDING' || toFiniteNumberOrNull(line.audit_quantity) == null
    )).length
    if (pendingCount > 0) {
      return {
        ok: false,
        status: 'ERROR',
        error: `Faltan ${pendingCount} línea${pendingCount === 1 ? '' : 's'} por auditar.`,
        cardId: card.id,
        auditId: audit.id,
      }
    }

    const { data: openIncidentsData, error: openIncidentsError } = await db
      .schema('logistica')
      .from('sales_order_audit_incidents')
      .select('id')
      .eq('company_id', card.company_id)
      .eq('audit_id', audit.id)
      .eq('status', 'OPEN')
    if (openIncidentsError) {
      return { ok: false, status: 'ERROR', error: openIncidentsError.message, cardId: card.id, auditId: audit.id }
    }
    const openIncidentsCount = (openIncidentsData ?? []).length
    if (openIncidentsCount > 0) {
      return {
        ok: false,
        status: 'ERROR',
        error: `Existen ${openIncidentsCount} incidencia${openIncidentsCount === 1 ? '' : 's'} de auditoría abierta${openIncidentsCount === 1 ? '' : 's'}.`,
        cardId: card.id,
        auditId: audit.id,
      }
    }

    if (audit.package_count == null || !Number.isInteger(Number(audit.package_count)) || Number(audit.package_count) < 1) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La cantidad final de bultos es obligatoria y debe ser un entero mayor o igual a 1.',
        cardId: card.id,
        auditId: audit.id,
      }
    }

    const nowIso = new Date().toISOString()
    const { data: completedAudit, error: completeAuditError } = await db
      .schema('logistica')
      .from('sales_order_audits')
      .update({
        status: 'COMPLETED',
        completed_at: nowIso,
        locked_by_user_id: null,
        locked_at: null,
        updated_at: nowIso,
      })
      .eq('id', audit.id)
      .eq('company_id', card.company_id)
      .eq('card_id', card.id)
      .eq('status', 'OPEN')
      .select('id, cycle_no, bsale_nv_id, status')
      .maybeSingle()
    if (completeAuditError || !completedAudit) {
      return {
        ok: false,
        status: 'ERROR',
        error: completeAuditError?.message ?? 'No se pudo cerrar la sesión de auditoría.',
        cardId: card.id,
        auditId: audit.id,
      }
    }

    const { data: updatedCard, error: updateCardError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .update({
        status: 'AUDITED',
        locked_by_user_id: null,
        locked_at: null,
        last_moved_by: access.user.id,
        last_moved_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', card.id)
      .eq('company_id', card.company_id)
      .eq('status', 'IN_AUDIT')
      .select('id')
      .maybeSingle()
    if (updateCardError || !updatedCard) {
      return {
        ok: false,
        status: 'ERROR',
        error: updateCardError?.message ?? 'No se pudo avanzar la tarjeta a Pendientes de facturación.',
        cardId: card.id,
        auditId: audit.id,
      }
    }

    const { error: movementError } = await db
      .schema('logistica')
      .from('sales_order_preparation_movements')
      .insert({
        company_id: card.company_id,
        card_id: card.id,
        from_status: 'IN_AUDIT',
        to_status: 'AUDITED',
        moved_by: access.user.id,
        movement_source: 'USER',
        observation: null,
        metadata: {
          event: 'AUDIT_COMPLETED',
          audit_id: audit.id,
          package_count: audit.package_count,
          auditor_user_id: access.user.id,
          source: 'PREPARATION_V2',
        },
        created_at: nowIso,
      })
    if (movementError) {
      console.error('[finalizePreparationAuditV2] movement log error:', movementError)
    }

    const completedAuditRow = completedAudit as {
      id?: unknown
      cycle_no?: unknown
      bsale_nv_id?: unknown
      status?: unknown
    }
    const verificationCard: PreparationV2CardRecord = {
      id: card.id,
      company_id: card.company_id,
      status: 'AUDITED',
      bsale_nv_id: card.bsale_nv_id,
      current_bsale_nv_id: card.current_bsale_nv_id,
      bsale_nv_folio: card.bsale_nv_folio,
      canonical_bsale_token: card.canonical_bsale_token,
    }
    let commercialVerificationPending = false
    try {
      const verification = await recordPreparationV2ClosedAuditCommercialVerification({
        db,
        companyId: card.company_id,
        card: verificationCard,
        audit: {
          id: audit.id,
          cycle_no: toFiniteNumberOrNull(completedAuditRow.cycle_no) ?? audit.cycle_no,
          status: String(completedAuditRow.status ?? 'COMPLETED'),
          bsale_nv_id: toFiniteNumberOrNull(completedAuditRow.bsale_nv_id)
            ?? card.current_bsale_nv_id
            ?? card.bsale_nv_id,
        },
      })
      if (!verification.ok) {
        commercialVerificationPending = true
        console.error('[finalizePreparationAuditV2] commercial verification pending:', verification.error)
      }
    } catch (verificationError) {
      commercialVerificationPending = true
      console.error('[finalizePreparationAuditV2] commercial verification error:', verificationError)
    }

    return {
      ok: true,
      status: 'FINALIZED',
      error: null,
      cardId: card.id,
      auditId: audit.id,
      commercialVerificationPending,
    }
  } catch (error) {
    console.error('[finalizePreparationAuditV2] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo finalizar la auditoría.',
      cardId,
      auditId: auditId || null,
    }
  }
}

export type PreparationCommercialVerificationV2Result = {
  ok: boolean
  status: 'VERIFIED' | 'ALREADY_VERIFIED' | 'UNAUTHORIZED' | 'ERROR'
  error: string | null
  cardId: string
  auditId: string | null
  verificationId: string | null
}

/**
 * Reintenta/regulariza la verificación comercial vigente de una tarjeta en
 * Pendientes de facturación contra su última auditoría cerrada. No emite
 * factura ni modifica líneas o auditoría.
 */
export async function verifyPreparationV2CommercialVerification(
  cardId: string,
): Promise<PreparationCommercialVerificationV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      auditId: null,
      verificationId: null,
    }
  }
  if (!cardId) {
    return {
      ok: false,
      status: 'ERROR',
      error: 'Tarjeta inválida.',
      cardId,
      auditId: null,
      verificationId: null,
    }
  }

  try {
    const db = createAdminClient()
    const { data: cardData, error: cardError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .select('id, company_id, status, bsale_nv_id, current_bsale_nv_id, bsale_nv_folio, canonical_bsale_token')
      .eq('id', cardId)
      .maybeSingle()
    if (cardError || !cardData) {
      return {
        ok: false,
        status: 'ERROR',
        error: cardError?.message ?? 'Tarjeta no encontrada.',
        cardId,
        auditId: null,
        verificationId: null,
      }
    }
    const card = cardData as PreparationV2CardRecord
    if (access.companyId && card.company_id !== access.companyId) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'Tarjeta no disponible.',
        cardId,
        auditId: null,
        verificationId: null,
      }
    }
    if (card.status !== 'AUDITED' && card.status !== 'READY_TO_INVOICE') {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La verificación comercial solo se regulariza para tarjetas en Pendientes de facturación.',
        cardId: card.id,
        auditId: null,
        verificationId: null,
      }
    }
    if (!card.canonical_bsale_token) {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La tarjeta no tiene token canónico Bsale para verificar comercialmente la NV.',
        cardId: card.id,
        auditId: null,
        verificationId: null,
      }
    }
    if (card.status !== 'AUDITED') {
      return {
        ok: false,
        status: 'ERROR',
        error: 'La tarjeta debe estar en estado AUDITED para registrar la verificación comercial.',
        cardId: card.id,
        auditId: null,
        verificationId: null,
      }
    }

    const verification = await recordPreparationV2ClosedAuditCommercialVerification({
      db,
      companyId: card.company_id,
      card,
    })
    if (!verification.ok) {
      return {
        ok: false,
        status: 'ERROR',
        error: verification.error,
        cardId: card.id,
        auditId: verification.auditId,
        verificationId: null,
      }
    }
    return {
      ok: true,
      status: verification.alreadyValid ? 'ALREADY_VERIFIED' : 'VERIFIED',
      error: null,
      cardId: card.id,
      auditId: verification.auditId,
      verificationId: verification.verificationId,
    }
  } catch (error) {
    console.error('[verifyPreparationV2CommercialVerification] error:', error)
    return {
      ok: false,
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo registrar la verificación comercial.',
      cardId,
      auditId: null,
      verificationId: null,
    }
  }
}

type MovementCardRecord = {
  id: string
  company_id: string
  status: string
  closed_at: string | null
  locked_by_user_id: string | null
  assigned_user_id: string | null
}

async function movePreparationCardV2WithAccess(
  access: PreparationV2Access,
  cardId: string,
  targetStatus: string,
): Promise<MovePreparationCardV2Result> {
  const persistedTarget = getPreparationV2PersistedStatusForTarget(targetStatus)
  const makeError = (
    status: 'ERROR' | 'BLOCKED_BY_BSALE_CHANGE',
    error: string,
    extra?: { fromStatus?: string | null; hasBsaleChange?: boolean },
  ): MovePreparationCardV2Result => ({
    ok: false,
    status,
    error,
    cardId,
    fromStatus: extra?.fromStatus ?? null,
    toStatus: targetStatus,
    persistedStatus: persistedTarget,
    hasBsaleChange: extra?.hasBsaleChange === true,
  })

  if (!cardId || !persistedTarget) {
    return makeError('ERROR', 'Transición de estado no permitida.')
  }
  if (targetStatus === 'INVOICED_READY_FOR_ROUTE' || persistedTarget === 'INVOICED_READY_FOR_ROUTE') {
    return makeError('ERROR', PREPARATION_V2_MANUAL_INVOICED_BLOCK_MESSAGE)
  }

  try {
    const db = createAdminClient()
    const { data: cardData, error: cardError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .select('id, company_id, status, closed_at, locked_by_user_id, assigned_user_id')
      .eq('id', cardId)
      .maybeSingle()

    if (cardError || !cardData) {
      return makeError('ERROR', cardError?.message ?? 'Tarjeta no encontrada.')
    }
    const card = cardData as MovementCardRecord
    const isSuperuserOverride = Boolean(
      access.isSuperUsuario
      && card.status === 'IN_PREPARATION'
      && card.locked_by_user_id
      && card.locked_by_user_id !== access.user.id,
    )
    const previousLockedByUserId = card.locked_by_user_id
    if (access.companyId && card.company_id !== access.companyId) {
      return makeError('ERROR', 'Tarjeta no disponible.', { fromStatus: card.status })
    }
    if (card.closed_at || card.status === 'CANCELLED') {
      return makeError('ERROR', 'La tarjeta está cerrada y no puede moverse.', { fromStatus: card.status })
    }
    if (card.status === 'INVOICED_READY_FOR_ROUTE') {
      return makeError(
        'ERROR',
        'Una tarjeta facturada o anulada con Nota de Crédito no puede volver a un estado operativo.',
        { fromStatus: card.status },
      )
    }
    if (card.status === persistedTarget) {
      return makeError('ERROR', 'La tarjeta ya se encuentra en ese estado.', { fromStatus: card.status })
    }

    // Salir de Auditoría hacia Pendientes de facturación exige bultos
    // registrados y la auditoría finalizada (no se admite salto directo).
    if (persistedTarget === 'AUDITED') {
      if (card.status === 'IN_AUDIT') {
        const { data: openAuditData, error: openAuditError } = await db
          .schema('logistica')
          .from('sales_order_audits')
          .select('id, package_count')
          .eq('company_id', card.company_id)
          .eq('card_id', card.id)
          .eq('status', 'OPEN')
          .order('cycle_no', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (openAuditError) {
          return makeError(
            'ERROR',
            `No se pudo verificar la auditoría abierta: ${openAuditError.message}`,
            { fromStatus: card.status },
          )
        }
        const packageCount = openAuditData
          ? toFiniteNumberOrNull((openAuditData as { package_count?: unknown }).package_count)
          : null
        if (packageCount == null || !Number.isInteger(packageCount) || packageCount < 1) {
          return makeError(
            'ERROR',
            'Debes ingresar la cantidad final de bultos (mínimo 1) antes de avanzar a Pendientes de facturación.',
            { fromStatus: card.status },
          )
        }
        return makeError(
          'ERROR',
          'Debes finalizar la auditoría antes de avanzar a Pendientes de facturación.',
          { fromStatus: card.status },
        )
      }
      return makeError(
        'ERROR',
        'Debes finalizar la auditoría antes de avanzar a Pendientes de facturación.',
        { fromStatus: card.status },
      )
    }

    // Al sacar una tarjeta de En preparación se exige que el usuario la haya
    // abierto/tomado como responsable.
    if (card.status === 'IN_PREPARATION' && persistedTarget !== 'IN_PREPARATION') {
      if (!card.locked_by_user_id) {
        return makeError(
          'ERROR',
          'Abre la nota para registrarla como responsable antes de moverla.',
          { fromStatus: card.status },
        )
      }
      if (!puedeOperarPreparacionV2(access, card)) {
        return makeError(
          'ERROR',
          'Esta preparación está asignada a otro usuario.',
          { fromStatus: card.status },
        )
      }
    }

    // Facturado sólo se alcanza mediante emisión real de factura. Ningún
    // movimiento manual (individual o masivo) puede escribir INVOICED_READY_FOR_ROUTE.
    const hasBsaleChange = false
    const nowIso = new Date().toISOString()

    if (persistedTarget === 'IN_PREPARATION' || persistedTarget === 'IN_AUDIT') {
      const materializeError = await ensurePreparationV2LinesMaterialized(
        db,
        card.company_id,
        card.id,
        access.user.id,
        { targetStatus: persistedTarget },
      )
      if (materializeError) {
        return makeError('ERROR', materializeError, { fromStatus: card.status })
      }
    }

    // La validación de cantidades confirmadas sólo aplica al avance real
    // IN_PREPARATION -> IN_AUDIT. El retroceso desde Pendientes de facturación
    // o Auditada hacia En auditoría no debe exigir re-confirmar la preparación.
    if (card.status === 'IN_PREPARATION' && persistedTarget === 'IN_AUDIT') {
      const { data: linesData, error: linesError } = await db
        .schema('logistica')
        .from('sales_order_preparation_lines')
        .select('id, line_status, prepared_quantity')
        .eq('company_id', card.company_id)
        .eq('card_id', card.id)
        .is('retired_at', null)
      if (linesError) {
        return makeError('ERROR', `No se pudieron verificar las líneas de preparación: ${linesError.message}`, { fromStatus: card.status })
      }
      const activeLines = (linesData ?? []) as Array<{
        id: string
        line_status: string | null
        prepared_quantity: number | string | null
      }>
      if (activeLines.length === 0) {
        return makeError('ERROR', 'La Nota de Venta no tiene líneas de preparación para confirmar.', { fromStatus: card.status })
      }
      const pendingCount = activeLines.filter(line => (
        line.line_status === 'PENDING' || toFiniteNumberOrNull(line.prepared_quantity) == null
      )).length
      if (pendingCount > 0) {
        return makeError(
          'ERROR',
          `No se puede enviar a auditoría: faltan ${pendingCount} producto${pendingCount === 1 ? '' : 's'} por confirmar cantidades.`,
          { fromStatus: card.status },
        )
      }
    }

    // Al devolver una tarjeta desde Auditoría a Preparación, el ciclo OPEN se
    // cierra como CLOSED y sus incidencias abiertas pasan a SUPERSEDED, igual
    // que la interrupción de auditoría del flujo original.
    if (card.status === 'IN_AUDIT' && (persistedTarget === 'IN_PREPARATION' || persistedTarget === 'PENDING_ROUTE_PREP')) {
      const { data: openAuditData, error: openAuditError } = await db
        .schema('logistica')
        .from('sales_order_audits')
        .select('id')
        .eq('company_id', card.company_id)
        .eq('card_id', card.id)
        .eq('status', 'OPEN')
        .order('cycle_no', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (openAuditError) {
        console.error('[movePreparationCardV2WithAccess] open audit lookup error:', openAuditError)
      }
      if (openAuditData) {
        const openAuditId = String((openAuditData as { id: string }).id)
        const { error: closeAuditError } = await db
          .schema('logistica')
          .from('sales_order_audits')
          .update({
            status: 'CLOSED',
            completed_at: nowIso,
            locked_by_user_id: null,
            locked_at: null,
            updated_at: nowIso,
          })
          .eq('id', openAuditId)
          .eq('company_id', card.company_id)
          .eq('card_id', card.id)
          .eq('status', 'OPEN')
        if (closeAuditError) {
          console.error('[movePreparationCardV2WithAccess] close audit error:', closeAuditError)
        }
        const { error: supersedeIncidentsError } = await db
          .schema('logistica')
          .from('sales_order_audit_incidents')
          .update({ status: 'SUPERSEDED', updated_at: nowIso })
          .eq('company_id', card.company_id)
          .eq('audit_id', openAuditId)
          .eq('status', 'OPEN')
        if (supersedeIncidentsError) {
          console.error('[movePreparationCardV2WithAccess] supersede incidents error:', supersedeIncidentsError)
        }
      }
    }

    const { error: updateError } = await db
      .schema('logistica')
      .from('sales_order_preparation_cards')
      .update({
        status: persistedTarget,
        ...(persistedTarget === 'IN_PREPARATION'
          ? {
              assigned_user_id: null,
              locked_by_user_id: null,
              locked_at: null,
            }
          : {
              locked_by_user_id: null,
              locked_at: null,
            }),
        updated_at: nowIso,
        last_moved_by: access.user.id,
        last_moved_at: nowIso,
      })
      .eq('id', card.id)
      .eq('company_id', card.company_id)
    if (updateError) {
      return makeError('ERROR', `No se pudo mover la tarjeta: ${updateError.message}`, { fromStatus: card.status, hasBsaleChange })
    }

    const { error: movementError } = await db
      .schema('logistica')
      .from('sales_order_preparation_movements')
      .insert({
        company_id: card.company_id,
        card_id: card.id,
        from_status: card.status,
        to_status: persistedTarget,
        moved_by: access.user.id,
        movement_source: 'USER',
        observation: null,
        metadata: {
          event: 'PREPARATION_CARD_MOVED',
          source: 'PREPARATION_V2',
          target_status: targetStatus,
          superuser_override: isSuperuserOverride,
          original_locked_by_user_id: isSuperuserOverride ? previousLockedByUserId : null,
        },
        created_at: nowIso,
      })
    if (movementError) {
      console.error('[movePreparationCardV2WithAccess] movement log error:', movementError)
    }

    // Al pasar a PENDING_ROUTE_PREP o INVOICED_READY_FOR_ROUTE, el trigger
    // de estado V2 elimina baseline/banderita/diff automáticamente.
    const clearsState = clearsPreparationV2BsaleStateOnTarget(targetStatus)

    return {
      ok: true,
      status: 'MOVED',
      error: null,
      cardId: card.id,
      fromStatus: card.status,
      toStatus: targetStatus,
      persistedStatus: persistedTarget,
      hasBsaleChange: clearsState ? false : hasBsaleChange,
    }
  } catch (error) {
    console.error('[movePreparationCardV2WithAccess] error:', error)
    return makeError('ERROR', error instanceof Error ? error.message : 'No se pudo mover la tarjeta.')
  }
}

export async function movePreparationCardV2(
  cardId: string,
  targetStatus: string,
): Promise<MovePreparationCardV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    const persistedStatus = getPreparationV2PersistedStatusForTarget(targetStatus)
    return {
      ok: false,
      status: 'UNAUTHORIZED',
      error: error instanceof Error ? error.message : 'No autorizado',
      cardId,
      fromStatus: null,
      toStatus: targetStatus,
      persistedStatus,
      hasBsaleChange: false,
    }
  }
  return movePreparationCardV2WithAccess(access, cardId, targetStatus)
}

export async function movePreparationCardsBulkV2(
  cardIds: string[],
  targetStatus: string,
): Promise<MovePreparationCardsBulkV2Result> {
  const persistedStatus = getPreparationV2PersistedStatusForTarget(targetStatus)
  const emptyResponse = (
    status: 'COMPLETED' | 'UNAUTHORIZED' | 'ERROR',
    error: string | null,
    total = 0,
  ): MovePreparationCardsBulkV2Result => ({
    ok: status === 'COMPLETED',
    status,
    error,
    targetStatus,
    moved: [],
    blocked: [],
    failed: [],
    summary: { total, moved: 0, blocked: 0, failed: 0 },
  })

  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      ...emptyResponse('UNAUTHORIZED', error instanceof Error ? error.message : 'No autorizado'),
    }
  }

  if (!persistedStatus) {
    return emptyResponse('ERROR', 'Transición de estado no permitida.')
  }
  if (targetStatus === 'INVOICED_READY_FOR_ROUTE' || persistedStatus === 'INVOICED_READY_FOR_ROUTE') {
    return emptyResponse('ERROR', PREPARATION_V2_MANUAL_INVOICED_BLOCK_MESSAGE)
  }

  const uniqueCardIds = [...new Set(
    (Array.isArray(cardIds) ? cardIds : [])
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map(id => id.trim()),
  )]
  if (uniqueCardIds.length === 0) {
    return emptyResponse('COMPLETED', null)
  }

  const results = new Array<MovePreparationCardV2Result>(uniqueCardIds.length)
  let cursor = 0
  const worker = async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= uniqueCardIds.length) return
      results[index] = await movePreparationCardV2WithAccess(access, uniqueCardIds[index], targetStatus)
    }
  }
  const workerCount = Math.min(PREPARATION_V2_BULK_CONCURRENCY_LIMIT, uniqueCardIds.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  const moved: string[] = []
  const blocked: Array<{ cardId: string; error: string }> = []
  const failed: Array<{ cardId: string; error: string }> = []
  for (const result of results) {
    if (result.ok) moved.push(result.cardId)
    else if (result.status === 'BLOCKED_BY_BSALE_CHANGE') {
      blocked.push({ cardId: result.cardId, error: result.error ?? PREPARATION_V2_BSALE_CHANGE_INVOICE_GATE_MESSAGE })
    } else {
      failed.push({ cardId: result.cardId, error: result.error ?? 'No se pudo mover la tarjeta.' })
    }
  }

  return {
    ok: failed.length === 0,
    status: failed.length === 0 ? 'COMPLETED' : 'ERROR',
    error: failed.length === 0
      ? null
      : `${failed.length} tarjeta${failed.length === 1 ? '' : 's'} no pudieron moverse.`,
    targetStatus,
    moved,
    blocked,
    failed,
    summary: {
      total: uniqueCardIds.length,
      moved: moved.length,
      blocked: blocked.length,
      failed: failed.length,
    },
  }
}

export type PreparationPrintDataV2 = {
  itemsByNv: Record<string, SalesOrderPreparationItem[]>
  clientByNv: Record<string, SalesOrderClientData>
}

/**
 * Datos de impresión masiva para Preparación V2 (réplica del contrato V1).
 * Usa el guard V2 y lectura autorizada en servidor; no realiza DML.
 */
export async function getPreparationPrintDataV2(
  companyId: string,
  bsaleNvIds: number[],
): Promise<{ data: PreparationPrintDataV2 | null; error: string | null }> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      data: null,
      error: error instanceof Error ? error.message : 'No autorizado',
    }
  }

  try {
    const requestedCompanyId = typeof companyId === 'string' ? companyId.trim() : ''
    if (!requestedCompanyId) return { data: null, error: 'Empresa activa inválida.' }
    if (access.companyId && requestedCompanyId !== access.companyId) {
      return { data: null, error: 'Empresa activa inválida.' }
    }

    const nvIds = [...new Set(
      (Array.isArray(bsaleNvIds) ? bsaleNvIds : [])
        .map(value => Number(value))
        .filter(value => Number.isFinite(value)),
    )]
    const empty: PreparationPrintDataV2 = { itemsByNv: {}, clientByNv: {} }
    if (nvIds.length === 0) return { data: empty, error: null }

    const db = createAdminClient()
    const [itemsResult, documentsResult] = await Promise.all([
      db.schema('integraciones')
        .from('vw_bsale_sales_order_items_for_preparation')
        .select('*')
        .eq('company_id', requestedCompanyId)
        .in('nv_bsale_id', nvIds)
        .order('product_name', { ascending: true }),
      db.schema('integraciones')
        .from('bsale_documents')
        .select('bsale_id, client_id')
        .eq('company_id', requestedCompanyId)
        .in('bsale_id', nvIds),
    ])

    if (itemsResult.error) {
      console.error('[getPreparationPrintDataV2] items error:', itemsResult.error)
      return { data: null, error: itemsResult.error.message }
    }
    if (documentsResult.error) {
      console.error('[getPreparationPrintDataV2] documents error:', documentsResult.error)
    }

    const items = (itemsResult.data ?? []) as SalesOrderPreparationItem[]
    const documents = (documentsResult.data ?? []) as Array<{
      bsale_id?: number | string | null
      client_id?: number | string | null
    }>

    const itemsByNv: Record<string, SalesOrderPreparationItem[]> = {}
    for (const id of nvIds) itemsByNv[String(id)] = []
    for (const item of items) {
      const key = String(item.nv_bsale_id)
      if (!itemsByNv[key]) itemsByNv[key] = []
      itemsByNv[key].push(item)
    }

    const clientIdByNv = new Map<number, number>()
    for (const document of documents) {
      if (document.client_id != null) {
        clientIdByNv.set(Number(document.bsale_id), Number(document.client_id))
      }
    }

    const clientIds = [...new Set([...clientIdByNv.values()])]
    const clientsById = new Map<number, SalesOrderClientData>()
    if (clientIds.length > 0) {
      const { data: clients, error: clientsError } = await db.schema('integraciones')
        .from('bsale_clients')
        .select('bsale_client_id, code, phone, email')
        .eq('company_id', requestedCompanyId)
        .in('bsale_client_id', clientIds)
      if (clientsError) console.error('[getPreparationPrintDataV2] clients error:', clientsError)
      for (const client of (clients ?? []) as Array<{
        bsale_client_id?: number | string | null
        code?: string | null
        phone?: string | null
        email?: string | null
      }>) {
        clientsById.set(Number(client.bsale_client_id), {
          rut: client.code ?? null,
          phone: client.phone ?? null,
          email: client.email ?? null,
        })
      }
    }

    const clientByNv: Record<string, SalesOrderClientData> = {}
    for (const nvId of nvIds) {
      const clientId = clientIdByNv.get(nvId)
      const client = clientId != null ? clientsById.get(clientId) : null
      if (client) clientByNv[String(nvId)] = client
    }

    return { data: { itemsByNv, clientByNv }, error: null }
  } catch (error) {
    console.error('[getPreparationPrintDataV2] unexpected error:', error)
    return {
      data: null,
      error: error instanceof Error ? error.message : 'No se pudieron cargar los datos de impresión.',
    }
  }
}

export type PreparationProfitabilitySummaryV2Result = {
  status: 'OK' | 'UNAUTHORIZED' | 'ERROR'
  data: Record<string, PreparationProfitabilitySummaryV1>
  error: string | null
}

/**
 * Rentabilidad V2 en batch bajo demanda (cliente con caché acotada).
 * Reutiliza la RPC V1 existente y respeta el acceso V2 (incluido OPERADOR_BODEGA,
 * que en V2 sí ve precios/montos). Sin barridos ni llamadas a Bsale en vivo.
 */
export async function getPreparationProfitabilitySummaryV2(params: {
  companyId?: string | null
  nvIds: Array<number | string>
}): Promise<PreparationProfitabilitySummaryV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      status: 'UNAUTHORIZED',
      data: {},
      error: error instanceof Error ? error.message : 'No autorizado',
    }
  }

  try {
    const requestedCompanyId = typeof params?.companyId === 'string' ? params.companyId.trim() : ''
    const companyId = access.companyId ?? requestedCompanyId
    if (!companyId) {
      return { status: 'ERROR', data: {}, error: 'Empresa activa inválida.' }
    }
    if (requestedCompanyId && access.companyId && requestedCompanyId !== access.companyId) {
      return { status: 'ERROR', data: {}, error: 'Empresa activa inválida.' }
    }

    const nvIds = [...new Set(
      (Array.isArray(params?.nvIds) ? params.nvIds : [])
        .map(value => Number(value))
        .filter(value => Number.isSafeInteger(value) && value > 0),
    )]
    if (nvIds.length === 0) {
      return { status: 'OK', data: {}, error: null }
    }

    const db = createAdminClient()
    const byNv: Record<string, PreparationProfitabilitySummaryV1> = {}
    for (const batch of chunkValues(nvIds, CHANGE_QUERY_CHUNK_SIZE)) {
      const { data, error } = await db
        .schema('logistica')
        .rpc('get_sales_order_preparation_profitability_summary_v1', {
          p_company_id: companyId,
          p_bsale_nv_ids: batch,
        })

      if (error) {
        console.error('[getPreparationProfitabilitySummaryV2] RPC error', {
          companyId,
          nvCount: batch.length,
          message: error.message,
        })
        return { status: 'ERROR', data: byNv, error: error.message }
      }

      for (const row of (data ?? []) as PreparationProfitabilitySummaryV1[]) {
        byNv[String(row.bsale_nv_id)] = row
      }
    }

    return { status: 'OK', data: byNv, error: null }
  } catch (error) {
    console.error('[getPreparationProfitabilitySummaryV2] unexpected error:', error)
    return {
      status: 'ERROR',
      data: {},
      error: error instanceof Error ? error.message : 'No se pudo calcular la rentabilidad del tablero.',
    }
  }
}

const PREPARATION_V2_BSALE_CHANGE_BILLING_GATE_MESSAGE =
  'La NV tiene cambios detectados en Bsale sin aceptar. Acepta los cambios en la banderita roja antes de facturar.'

async function authorizePreparationV2Invoicing(): Promise<
  | { ok: true; access: PreparationV2Access }
  | { ok: false; error: string }
> {
  try {
    const access = await requirePreparationV2Access()
    if (access.isOperatorBodega || !access.canManagePreparation) {
      return { ok: false, error: 'No autorizado para facturación.' }
    }
    return { ok: true, access }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'No autorizado',
    }
  }
}

async function evaluatePreparationV2InvoiceChangeState(
  db: ReturnType<typeof createAdminClient>,
  card: { card_id: string; company_id: string; status: string; nv_bsale_id: number },
): Promise<BoardChangeState> {
  const states = await detectPreparationV2BsaleChanges(db, [{
    card_id: card.card_id,
    company_id: card.company_id,
    status: card.status,
    nv_bsale_id: Number(card.nv_bsale_id),
  }])
  return states.get(card.card_id) ?? { has_bsale_change: false, bsale_change_diff: null }
}

type PreparationInvoiceBoardRowV2 = {
  card_id: string
  company_id: string
  status: string
  nv_bsale_id: number
  nv_folio: string
  seller_name: string | null
  client_name: string | null
}

/**
 * Lectura V2 para revisión de facturación real.
 * - Rechaza OPERADOR_BODEGA.
 * - Exige tarjeta física AUDITED.
 * - Revalida cambios Bsale contra baseline_snapshot y actualiza banderita/diff.
 * - Agrega bloqueos SQL de prevalidación y estado de intento pendiente.
 * - No inicia intentos ni escribe en Bsale.
 */
export async function getInvoiceReviewPreviewV2(cardId: string): Promise<PreparationInvoiceReviewPreviewV2Result> {
  const auth = await authorizePreparationV2Invoicing()
  if (!auth.ok) {
    return {
      status: 'UNAUTHORIZED',
      data: null,
      error: auth.error,
      blockers: [],
      has_bsale_change: false,
      bsale_change_diff: null,
    }
  }
  if (!cardId) {
    return {
      status: 'ERROR',
      data: null,
      error: 'Tarjeta inválida.',
      blockers: [],
      has_bsale_change: false,
      bsale_change_diff: null,
    }
  }

  try {
    const db = createAdminClient()
    await loadAndHealPreparationV2CardCanonicalNvById(db, cardId, auth.access.companyId)
    const { data: boardData, error: boardError } = await db
      .schema('logistica')
      .from('vw_sales_order_preparation_board')
      .select('card_id, company_id, status, nv_bsale_id, nv_folio, seller_name, client_name')
      .eq('card_id', cardId)
      .maybeSingle()

    if (boardError) {
      return {
        status: 'ERROR',
        data: null,
        error: boardError.message,
        blockers: [],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }
    if (!boardData) {
      return {
        status: 'ERROR',
        data: null,
        error: 'Tarjeta no encontrada.',
        blockers: [],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    const rawRow = boardData as Record<string, unknown>
    const row: PreparationInvoiceBoardRowV2 = {
      card_id: String(rawRow.card_id ?? ''),
      company_id: String(rawRow.company_id ?? ''),
      status: String(rawRow.status ?? ''),
      nv_bsale_id: Number(rawRow.nv_bsale_id ?? 0),
      nv_folio: String(rawRow.nv_folio ?? ''),
      seller_name: rawRow.seller_name == null ? null : String(rawRow.seller_name),
      client_name: rawRow.client_name == null ? null : String(rawRow.client_name),
    }
    if (auth.access.companyId && row.company_id !== auth.access.companyId) {
      return {
        status: 'ERROR',
        data: null,
        error: 'Tarjeta no disponible.',
        blockers: [],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }
    if (row.status !== 'AUDITED') {
      return {
        status: 'NOT_AUDITED',
        data: null,
        error: 'La tarjeta no está en estado AUDITED (Pendientes de facturación).',
        blockers: ['STATUS_NOT_AUDITED'],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    const clientInvoiceMissingAttributes = await loadPreparationV2MissingInvoiceClientAttributesForNv(
      db,
      row.company_id,
      row.nv_bsale_id,
    )
    if (clientInvoiceMissingAttributes.length > 0) {
      return {
        status: 'BLOCKED',
        data: null,
        error: formatPreparationV2MissingInvoiceClientAttributesMessage(clientInvoiceMissingAttributes),
        blockers: ['CLIENT_INVOICE_DATA_MISSING'],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    let changeState: BoardChangeState
    try {
      changeState = await evaluatePreparationV2InvoiceChangeState(db, row)
    } catch (changeError) {
      console.error('[getInvoiceReviewPreviewV2] bsale change check error:', changeError)
      return {
        status: 'ERROR',
        data: null,
        error: `No se pudo verificar el estado de cambios Bsale: ${changeError instanceof Error ? changeError.message : 'error desconocido'}`,
        blockers: ['BSALE_CHANGE_CHECK_FAILED'],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }
    if (changeState.has_bsale_change) {
      return {
        status: 'BLOCKED_BY_BSALE_CHANGE',
        data: null,
        error: PREPARATION_V2_BSALE_CHANGE_BILLING_GATE_MESSAGE,
        blockers: ['BLOCKED_BY_BSALE_CHANGE'],
        has_bsale_change: true,
        bsale_change_diff: changeState.bsale_change_diff,
      }
    }

    const { data: prevalidationData, error: prevalidationError } = await db
      .schema('logistica')
      .rpc('invoice_attempt_prevalidate', {
        p_company_id: row.company_id,
        p_card_id: row.card_id,
      })
    if (prevalidationError) {
      console.error('[getInvoiceReviewPreviewV2] prevalidation error:', prevalidationError)
      return {
        status: 'ERROR',
        data: null,
        error: `No se pudo precargar la validación de facturación: ${prevalidationError.message}`,
        blockers: ['PREVALIDATION_UNAVAILABLE'],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    const prevalidation = (prevalidationData ?? null) as {
      ready?: boolean
      blockers?: unknown
      current_bsale_nv_id?: unknown
    } | null
    const blockers: string[] = []
    if (prevalidation?.ready !== true) {
      const sqlBlockers = Array.isArray(prevalidation?.blockers)
        ? prevalidation.blockers.map(value => String(value))
        : []
      if (sqlBlockers.length > 0) blockers.push(...sqlBlockers)
      else blockers.push('PREVALIDATION_NOT_READY')
    }

    const effectiveNvId = Number(prevalidation?.current_bsale_nv_id ?? row.nv_bsale_id)
    if (!Number.isSafeInteger(effectiveNvId) || effectiveNvId <= 0) {
      blockers.push('CURRENT_BSALE_NV_ID_REQUIRED')
    } else if (row.nv_bsale_id > 0 && row.nv_bsale_id !== effectiveNvId) {
      blockers.push('CURRENT_BSALE_NV_ID_MISMATCH')
    }

    const canReadInvoiceData = Number.isSafeInteger(effectiveNvId) && effectiveNvId > 0
    const [previewResult, attemptResult] = await Promise.all([
      canReadInvoiceData
        ? getInvoiceReviewPreviews(row.company_id, [{
            card_id: row.card_id,
            current_bsale_nv_id: effectiveNvId,
            folio: row.nv_folio,
            seller_name: row.seller_name,
          }])
        : Promise.resolve({ data: {}, error: null }),
      canReadInvoiceData
        ? db
            .schema('logistica')
            .from('sales_order_invoice_attempts')
            .select('id, status, bsale_invoice_id, bsale_invoice_number, last_error, created_at, updated_at')
            .eq('company_id', row.company_id)
            .eq('card_id', row.card_id)
            .eq('current_bsale_nv_id', effectiveNvId)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ])

    if (attemptResult.error) {
      console.error('[getInvoiceReviewPreviewV2] attempt lookup error:', attemptResult.error)
      return {
        status: 'ERROR',
        data: null,
        error: `No se pudo revisar el estado de intentos de facturación: ${attemptResult.error.message}`,
        blockers: [...new Set([...blockers, 'ATTEMPT_LOOKUP_FAILED'])],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    const rawAttempt = attemptResult.data as Record<string, unknown> | null
    const attempt: PreparationInvoiceAttemptV2 | null = rawAttempt ? {
      id: String(rawAttempt.id),
      status: String(rawAttempt.status ?? ''),
      bsale_invoice_id: rawAttempt.bsale_invoice_id == null ? null : Number(rawAttempt.bsale_invoice_id),
      bsale_invoice_number: rawAttempt.bsale_invoice_number == null ? null : String(rawAttempt.bsale_invoice_number),
      last_error: rawAttempt.last_error == null ? null : String(rawAttempt.last_error),
      created_at: rawAttempt.created_at == null ? null : String(rawAttempt.created_at),
      updated_at: rawAttempt.updated_at == null ? null : String(rawAttempt.updated_at),
    } : null
    if (attempt) {
      if (attempt.status === 'CONFIRMED') blockers.push('ALREADY_INVOICED')
      else if (attempt.status === 'SUBMITTING') blockers.push('INVOICE_IN_PROGRESS')
      else if (attempt.status === 'UNKNOWN' || attempt.status === 'RECONCILIATION_REQUIRED') {
        blockers.push('RECONCILIATION_REQUIRED')
      }
    }

    if (previewResult.error) {
      console.error('[getInvoiceReviewPreviewV2] preview error:', previewResult.error)
      return {
        status: 'ERROR',
        data: null,
        error: previewResult.error,
        blockers: [...new Set(blockers)],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    const previewData = previewResult.data as Record<string, unknown> | null
    const snapshot = canReadInvoiceData
      ? previewData?.[`${row.card_id}:${effectiveNvId}`] as InvoiceReviewSnapshot | undefined
      : undefined
    if (!snapshot) {
      return {
        status: 'ERROR',
        data: null,
        error: 'No se pudo construir la vista previa de facturación.',
        blockers: [...new Set(blockers)],
        has_bsale_change: false,
        bsale_change_diff: null,
      }
    }

    const uniqueBlockers = [...new Set(blockers)]
    const blocked = uniqueBlockers.length > 0
    const safeSnapshot: InvoiceReviewSnapshot = blocked
      ? { ...snapshot, readiness: 'BLOCKED' }
      : snapshot

    return {
      status: blocked ? 'BLOCKED' : 'OK',
      data: {
        card_id: row.card_id,
        snapshot: safeSnapshot,
        has_bsale_change: false,
        bsale_change_diff: null,
        blockers: uniqueBlockers,
        attempt,
      },
      error: blocked ? 'La NV tiene bloqueos de prevalidación para facturar.' : null,
      blockers: uniqueBlockers,
      has_bsale_change: false,
      bsale_change_diff: null,
    }
  } catch (error) {
    console.error('[getInvoiceReviewPreviewV2] unexpected error:', error)
    return {
      status: 'ERROR',
      data: null,
      error: error instanceof Error ? error.message : 'No se pudo cargar la vista previa de facturación.',
      blockers: [],
      has_bsale_change: false,
      bsale_change_diff: null,
    }
  }
}

/**
 * Facturación real V2: revalida physical AUDITED + compuerta V2 de cambios Bsale
 * antes de delegar al motor existente. Si detecta cambios contra baseline_snapshot,
 * actualiza has_bsale_change/diff y aborta sin iniciar intento ni POST a Bsale.
 */
export async function emitSalesOrderInvoiceV2(
  cardId: string,
  selection?: InvoiceCommercialSelection | null,
): Promise<PreparationInvoiceEmissionV2Result> {
  const auth = await authorizePreparationV2Invoicing()
  if (!auth.ok) {
    return { status: 'UNAUTHORIZED', error: auth.error, cardId, hasBsaleChange: false }
  }
  if (!cardId) {
    return { status: 'PREVALIDATION_FAILED', error: 'Tarjeta inválida.', cardId, hasBsaleChange: false }
  }

  try {
    const db = createAdminClient()
    await loadAndHealPreparationV2CardCanonicalNvById(db, cardId, auth.access.companyId)
    const { data: boardData, error: boardError } = await db
      .schema('logistica')
      .from('vw_sales_order_preparation_board')
      .select('card_id, company_id, status, nv_bsale_id')
      .eq('card_id', cardId)
      .maybeSingle()
    if (boardError) {
      return { status: 'PREVALIDATION_FAILED', error: boardError.message, cardId, hasBsaleChange: false }
    }
    if (!boardData) {
      return { status: 'PREVALIDATION_FAILED', error: 'Tarjeta no encontrada.', cardId, hasBsaleChange: false }
    }

    const rawRow = boardData as Record<string, unknown>
    const companyId = String(rawRow.company_id ?? '')
    const status = String(rawRow.status ?? '')
    const nvBsaleId = Number(rawRow.nv_bsale_id ?? 0)
    if (auth.access.companyId && companyId !== auth.access.companyId) {
      return { status: 'PREVALIDATION_FAILED', error: 'Tarjeta no disponible.', cardId, hasBsaleChange: false }
    }
    if (status !== 'AUDITED') {
      return {
        status: 'PREVALIDATION_FAILED',
        error: 'La tarjeta no está en estado AUDITED (Pendientes de facturación).',
        cardId,
        hasBsaleChange: false,
      }
    }

    const clientInvoiceMissingAttributes = await loadPreparationV2MissingInvoiceClientAttributesForNv(
      db,
      companyId,
      nvBsaleId,
    )
    if (clientInvoiceMissingAttributes.length > 0) {
      return {
        status: 'PREVALIDATION_FAILED',
        error: formatPreparationV2MissingInvoiceClientAttributesMessage(clientInvoiceMissingAttributes),
        cardId,
        hasBsaleChange: false,
      }
    }

    let changeState: BoardChangeState
    try {
      changeState = await evaluatePreparationV2InvoiceChangeState(db, {
        card_id: cardId,
        company_id: companyId,
        status,
        nv_bsale_id: nvBsaleId,
      })
    } catch (changeError) {
      console.error('[emitSalesOrderInvoiceV2] bsale change check error:', changeError)
      return {
        status: 'PREVALIDATION_FAILED',
        error: `No se pudo verificar el estado de cambios Bsale: ${changeError instanceof Error ? changeError.message : 'error desconocido'}. No se inició la facturación.`,
        cardId,
        hasBsaleChange: false,
      }
    }
    if (changeState.has_bsale_change) {
      return {
        status: 'BLOCKED_BY_BSALE_CHANGE',
        error: PREPARATION_V2_BSALE_CHANGE_BILLING_GATE_MESSAGE,
        cardId,
        hasBsaleChange: true,
        bsale_change_diff: changeState.bsale_change_diff,
      }
    }

    try {
      return await emitSalesOrderInvoice(cardId, selection ?? null)
    } catch (emissionError) {
      const message = emissionError instanceof Error ? emissionError.message : 'No se pudo emitir la factura.'
      console.error('[emitSalesOrderInvoiceV2] emission engine error:', emissionError)
      if (/no autorizado|permiso|autentic|módulo wms/i.test(message)) {
        return { status: 'UNAUTHORIZED', error: message, cardId, hasBsaleChange: false }
      }
      return { status: 'ERROR', error: message, cardId, hasBsaleChange: false }
    }
  } catch (error) {
    console.error('[emitSalesOrderInvoiceV2] unexpected error:', error)
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'No se pudo emitir la factura.',
      cardId,
      hasBsaleChange: false,
    }
  }
}

/**
 * Lectura V2 de documentos tributarios vinculados para tarjetas ya facturadas.
 * Rechaza OPERADOR_BODEGA y exige que la tarjeta esté INVOICED_READY_FOR_ROUTE.
 */
export async function getInvoiceDocumentPreviewV2(cardId: string): Promise<PreparationInvoiceDocumentPreviewV2Result> {
  const auth = await authorizePreparationV2Invoicing()
  if (!auth.ok) {
    return { status: 'UNAUTHORIZED', cardId, documents: [], error: auth.error }
  }
  if (!cardId) {
    return { status: 'ERROR', cardId, documents: [], error: 'Tarjeta inválida.' }
  }

  try {
    const db = createAdminClient()
    await loadAndHealPreparationV2CardCanonicalNvById(db, cardId, auth.access.companyId)
    const { data: boardData, error: boardError } = await db
      .schema('logistica')
      .from('vw_sales_order_preparation_board')
      .select('card_id, company_id, status, nv_bsale_id, nv_folio, client_name')
      .eq('card_id', cardId)
      .maybeSingle()
    if (boardError) {
      return { status: 'ERROR', cardId, documents: [], error: boardError.message }
    }
    if (!boardData) {
      return { status: 'ERROR', cardId, documents: [], error: 'Tarjeta no encontrada.' }
    }

    const rawRow = boardData as Record<string, unknown>
    const companyId = String(rawRow.company_id ?? '')
    const status = String(rawRow.status ?? '')
    const currentNvId = Number(rawRow.nv_bsale_id ?? 0)
    if (auth.access.companyId && companyId !== auth.access.companyId) {
      return { status: 'ERROR', cardId, documents: [], error: 'Tarjeta no disponible.' }
    }
    if (status !== 'INVOICED_READY_FOR_ROUTE') {
      return {
        status: 'NOT_INVOICED',
        cardId,
        documents: [],
        error: 'La tarjeta no está en estado facturado (INVOICED_READY_FOR_ROUTE).',
      }
    }
    if (!Number.isSafeInteger(currentNvId) || currentNvId <= 0) {
      return { status: 'ERROR', cardId, documents: [], error: 'La tarjeta no tiene NV vigente para consultar facturas.' }
    }

    const previewResult = await getInvoiceDocumentPreviews(companyId, [{
      card_id: cardId,
      current_bsale_nv_id: currentNvId,
      sales_order_folio: String(rawRow.nv_folio ?? ''),
      client_name: rawRow.client_name == null ? '' : String(rawRow.client_name),
    }])
    if (previewResult.error) {
      console.error('[getInvoiceDocumentPreviewV2] preview error:', previewResult.error)
      return { status: 'ERROR', cardId, documents: [], error: previewResult.error }
    }
    const byKey = previewResult.data as Record<string, InvoiceDocumentPreviewReadModel[]> | null
    const baseDocuments = (byKey?.[`${cardId}:${currentNvId}`] ?? []) as PreparationInvoiceDocumentPreviewV2Document[]
    if (baseDocuments.length === 0) {
      return { status: 'OK', cardId, documents: [], error: null }
    }
    const invoiceIds = [...new Set(baseDocuments
      .map(document => Number(document.invoice_bsale_id))
      .filter(value => Number.isSafeInteger(value) && value > 0))]
    const linesByInvoice = new Map<number, Array<{ detail_id: number; sku: string | null; quantity: number }>>()
    if (invoiceIds.length > 0) {
      const { data: detailRows, error: detailError } = await db
        .schema('integraciones')
        .from('bsale_document_details')
        .select('bsale_id, bsale_document_id, variant_code, quantity')
        .eq('company_id', companyId)
        .in('bsale_document_id', invoiceIds)
      if (detailError) {
        console.error('[getInvoiceDocumentPreviewV2] details lookup error:', detailError)
      } else {
        for (const raw of detailRows ?? []) {
          const row = raw as { bsale_id?: unknown; bsale_document_id?: unknown; variant_code?: unknown; quantity?: unknown }
          const invoiceId = toFiniteNumberOrNull(row.bsale_document_id)
          const detailId = toFiniteNumberOrNull(row.bsale_id)
          const quantity = toFiniteNumberOrNull(row.quantity)
          if (invoiceId == null || detailId == null || quantity == null) continue
          const list = linesByInvoice.get(invoiceId) ?? []
          list.push({ detail_id: detailId, sku: cleanPreparationV2Text(row.variant_code), quantity })
          linesByInvoice.set(invoiceId, list)
        }
      }
    }
    const documents: PreparationInvoiceDocumentPreviewV2Document[] = await Promise.all(baseDocuments.map(async document => {
      const invoiceId = Number(document.invoice_bsale_id)
      let creditNoteInfo: { cancelled: boolean; folio: string | null } = { cancelled: false, folio: null }
      if (Number.isSafeInteger(invoiceId) && invoiceId > 0) {
        try {
          creditNoteInfo = await loadPreparationV2CreditNoteInfoForInvoice(db, companyId, invoiceId)
        } catch (error) {
          console.error('[getInvoiceDocumentPreviewV2] credit note lookup error:', error)
        }
      }
      return {
        ...document,
        credit_note_cancelled: creditNoteInfo.cancelled,
        credit_note_folio: creditNoteInfo.folio,
        credit_note_lines: Number.isSafeInteger(invoiceId) && invoiceId > 0 ? linesByInvoice.get(invoiceId) ?? [] : [],
        ...(creditNoteInfo.cancelled
          ? { status: 'CANCELLED' as const, document_status: 'CANCELLED' as const }
          : {}),
      }
    }))
    return {
      status: 'OK',
      cardId,
      documents,
      error: null,
    }
  } catch (error) {
    console.error('[getInvoiceDocumentPreviewV2] unexpected error:', error)
    return {
      status: 'ERROR',
      cardId,
      documents: [],
      error: error instanceof Error ? error.message : 'No se pudieron cargar las facturas de la tarjeta.',
    }
  }
}

type BoardCommercialStatusV2 = {
  status: 'BLOCKED' | 'UNBLOCKED' | 'UNKNOWN'
  commerciallyBlocked: boolean | null
  verifiedAt: string | null
}

function extractPreparationV2SaleConditionRelationId(value: unknown): number | null {
  if (value == null) return null
  if (typeof value === 'number' || typeof value === 'string') {
    const text = String(value).trim()
    if (!text) return null
    const hrefMatch = text.match(/\/sale_conditions\/(\d+)(?:\.json)?$/)
    if (hrefMatch) {
      const id = Number(hrefMatch[1])
      return Number.isSafeInteger(id) && id > 0 ? id : null
    }
    if (!/^[0-9]+$/.test(text)) return null
    const id = Number(text)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const relation = value as Record<string, unknown>
  const href = relation.href
  if (typeof href === 'string') {
    const match = href.match(/\/sale_conditions\/(\d+)(?:\.json)?$/)
    if (match) {
      const id = Number(match[1])
      if (Number.isSafeInteger(id) && id > 0) return id
    }
  }
  const idValue = relation.id ?? relation.saleConditionId ?? relation.sale_condition_id
  if (idValue == null) return null
  const text = String(idValue).trim()
  if (!/^[0-9]+$/.test(text)) return null
  const id = Number(text)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function resolvePreparationV2DocumentSaleConditionId(document: unknown): number | null {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null
  const record = document as Record<string, unknown>
  for (const key of ['saleCondition', 'sale_condition', 'saleConditionId', 'sale_condition_id']) {
    const id = extractPreparationV2SaleConditionRelationId(record[key])
    if (id != null) return id
  }
  return null
}

function normalizePreparationV2DocumentSaleCondition(
  fullDocument: Record<string, unknown>,
  sourceDocument: Record<string, unknown>,
): number | null {
  const resolvedId = resolvePreparationV2DocumentSaleConditionId(fullDocument)
    ?? resolvePreparationV2DocumentSaleConditionId(sourceDocument)
  if (resolvedId == null) return null
  for (const key of ['saleCondition', 'sale_condition']) {
    const existing = fullDocument[key]
    fullDocument[key] = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>), id: String(resolvedId) }
      : { id: String(resolvedId) }
  }
  return resolvedId
}

function extractPreparationV2DocumentSaleConditionRaw(rawJson: unknown): string | null {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) return null
  const record = rawJson as Record<string, unknown>
  for (const key of ['saleCondition', 'sale_condition']) {
    const relation = record[key]
    if (!relation || typeof relation !== 'object' || Array.isArray(relation)) continue
    const idValue = (relation as Record<string, unknown>).id
    if (idValue == null) continue
    const raw = String(idValue).trim()
    if (raw) return raw
  }
  const direct = record.saleConditionId ?? record.sale_condition_id
  if (direct != null) {
    const raw = String(direct).trim()
    if (raw) return raw
  }
  return null
}

function isPreparationV2MissingSaleCondition(params: {
  documentRawJson: unknown
  clientSaleConditionId: unknown
  activeSaleConditionIds: Set<number>
}): boolean {
  const documentSaleConditionRaw = extractPreparationV2DocumentSaleConditionRaw(params.documentRawJson)
  if (documentSaleConditionRaw != null) {
    if (!/^[0-9]+$/.test(documentSaleConditionRaw)) return true
    const conditionId = Number(documentSaleConditionRaw)
    return !Number.isSafeInteger(conditionId) || !params.activeSaleConditionIds.has(conditionId)
  }
  const clientConditionId = toFiniteNumberOrNull(params.clientSaleConditionId)
  if (clientConditionId == null || !Number.isSafeInteger(clientConditionId) || clientConditionId <= 0) return true
  return !params.activeSaleConditionIds.has(clientConditionId)
}

const PREPARATION_V2_REQUIRED_INVOICE_CLIENT_ATTRIBUTES = [
  { key: 'address', label: 'Calle y Número (dirección)' },
  { key: 'city', label: 'Ciudad' },
  { key: 'commune', label: 'Comuna / Municipio' },
  { key: 'activity', label: 'Giro / Actividad' },
] as const

type PreparationV2InvoiceClientAttributeKey = typeof PREPARATION_V2_REQUIRED_INVOICE_CLIENT_ATTRIBUTES[number]['key']

type PreparationV2InvoiceClientAttributes = Partial<Record<PreparationV2InvoiceClientAttributeKey, unknown>>

function getPreparationV2MissingInvoiceClientAttributeLabels(
  client: PreparationV2InvoiceClientAttributes | null,
): string[] {
  if (!client) return []
  const missing: string[] = []
  for (const attribute of PREPARATION_V2_REQUIRED_INVOICE_CLIENT_ATTRIBUTES) {
    if (!cleanPreparationV2Text(client[attribute.key])) missing.push(attribute.label)
  }
  return missing
}

function formatPreparationV2MissingInvoiceClientAttributesMessage(labels: string[]): string {
  if (labels.length === 0) return ''
  return `Falta completar en Bsale la ficha del cliente: ${labels.join(', ')}. Luego pulsa Actualizar y vuelve a intentar facturar.`
}

async function loadPreparationV2MissingInvoiceClientAttributesForNv(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  nvBsaleId: number,
): Promise<string[]> {
  if (!Number.isSafeInteger(nvBsaleId) || nvBsaleId <= 0) return []
  const { data: document, error: documentError } = await db
    .schema('integraciones')
    .from('bsale_documents')
    .select('client_id')
    .eq('company_id', companyId)
    .eq('bsale_id', nvBsaleId)
    .eq('document_type_id', 23)
    .maybeSingle()
  if (documentError) throw new Error(`No se pudo consultar el cliente de la NV: ${documentError.message}`)
  const clientId = toFiniteNumberOrNull((document as { client_id?: unknown } | null)?.client_id)
  if (clientId == null || !Number.isSafeInteger(clientId) || clientId <= 0) return []
  const { data: client, error: clientError } = await db
    .schema('integraciones')
    .from('bsale_clients')
    .select('address, city, commune, activity')
    .eq('company_id', companyId)
    .eq('bsale_client_id', clientId)
    .maybeSingle()
  if (clientError) throw new Error(`No se pudo consultar la ficha del cliente en el espejo: ${clientError.message}`)
  if (!client) return []
  const row = client as Record<string, unknown>
  return getPreparationV2MissingInvoiceClientAttributeLabels({
    address: row.address,
    city: row.city,
    commune: row.commune,
    activity: row.activity,
  })
}

async function loadPreparationV2ClientInvoiceDataMissing(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<{ card_id: string; company_id: string; status: string; nv_bsale_id: number }>,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  const rowsByCompany = new Map<string, Array<{ card_id: string; nv_bsale_id: number }>>()
  for (const row of rows) {
    if (row.status !== 'AUDITED' && row.status !== 'READY_TO_INVOICE') continue
    if (!Number.isSafeInteger(row.nv_bsale_id) || row.nv_bsale_id <= 0) continue
    if (!row.card_id || !row.company_id) continue
    const list = rowsByCompany.get(row.company_id)
    if (list) list.push({ card_id: row.card_id, nv_bsale_id: row.nv_bsale_id })
    else rowsByCompany.set(row.company_id, [{ card_id: row.card_id, nv_bsale_id: row.nv_bsale_id }])
  }

  await Promise.all([...rowsByCompany.entries()].map(async ([companyId, companyRows]) => {
    try {
      const nvIds = [...new Set(companyRows.map(row => row.nv_bsale_id))]
      const clientIdByNv = new Map<number, number>()
      for (const batch of chunkValues(nvIds, CHANGE_QUERY_CHUNK_SIZE)) {
        const { data: documents, error: documentsError } = await db
          .schema('integraciones')
          .from('bsale_documents')
          .select('bsale_id, client_id')
          .eq('company_id', companyId)
          .eq('document_type_id', 23)
          .in('bsale_id', batch)
        if (documentsError) throw documentsError
        for (const raw of documents ?? []) {
          const row = raw as { bsale_id?: unknown; client_id?: unknown }
          const nvId = toFiniteNumberOrNull(row.bsale_id)
          const clientId = toFiniteNumberOrNull(row.client_id)
          if (nvId != null && clientId != null && Number.isSafeInteger(clientId) && clientId > 0) {
            clientIdByNv.set(nvId, clientId)
          }
        }
      }

      const clientIds = [...new Set(clientIdByNv.values())]
      const clientById = new Map<number, PreparationV2InvoiceClientAttributes>()
      for (const batch of chunkValues(clientIds, CHANGE_QUERY_CHUNK_SIZE)) {
        const { data: clients, error: clientsError } = await db
          .schema('integraciones')
          .from('bsale_clients')
          .select('bsale_client_id, address, city, commune, activity')
          .eq('company_id', companyId)
          .in('bsale_client_id', batch)
        if (clientsError) throw clientsError
        for (const raw of clients ?? []) {
          const row = raw as {
            bsale_client_id?: unknown
            address?: unknown
            city?: unknown
            commune?: unknown
            activity?: unknown
          }
          const clientId = toFiniteNumberOrNull(row.bsale_client_id)
          if (clientId != null && Number.isSafeInteger(clientId) && clientId > 0) {
            clientById.set(clientId, {
              address: row.address,
              city: row.city,
              commune: row.commune,
              activity: row.activity,
            })
          }
        }
      }

      for (const row of companyRows) {
        const clientId = clientIdByNv.get(row.nv_bsale_id)
        if (clientId == null) continue
        const labels = getPreparationV2MissingInvoiceClientAttributeLabels(clientById.get(clientId) ?? null)
        if (labels.length > 0) result.set(row.card_id, labels)
      }
    } catch (error) {
      console.error('[loadPreparationV2ClientInvoiceDataMissing] skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2InvoiceCancelledByCreditNote(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<{ card_id: string; company_id: string; status: string }>,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>()
  const rowsByCompany = new Map<string, string[]>()
  for (const row of rows) {
    if (row.status !== 'INVOICED_READY_FOR_ROUTE') continue
    if (!row.card_id || !row.company_id) continue
    const list = rowsByCompany.get(row.company_id)
    if (list) list.push(row.card_id)
    else rowsByCompany.set(row.company_id, [row.card_id])
  }
  if (rowsByCompany.size === 0) return result

  await Promise.all([...rowsByCompany.entries()].map(async ([companyId, cardIdsRaw]) => {
    try {
      const cardIds = [...new Set(cardIdsRaw)]

      const loadConfirmedMovements = (async () => {
        for (const batch of chunkValues(cardIds, CHANGE_QUERY_CHUNK_SIZE)) {
          const { data: movements, error: movementError } = await db
            .schema('logistica')
            .from('sales_order_preparation_movements')
            .select('card_id')
            .eq('company_id', companyId)
            .in('card_id', batch)
            .eq('metadata->>event', 'CREDIT_NOTE_CONFIRMED')
          if (movementError) {
            console.error('[loadPreparationV2InvoiceCancelledByCreditNote] movement lookup error:', movementError)
            continue
          }
          for (const raw of movements ?? []) {
            const cardId = String((raw as { card_id?: unknown }).card_id ?? '')
            if (cardId) result.set(cardId, true)
          }
        }
      })()

      const loadLatestConfirmedInvoiceByCard = (async () => {
        const invoiceByCard = new Map<string, { invoiceId: number; confirmedAt: number }>()
        for (const batch of chunkValues(cardIds, CHANGE_QUERY_CHUNK_SIZE)) {
          const { data: attempts, error } = await db
            .schema('logistica')
            .from('sales_order_invoice_attempts')
            .select('card_id, bsale_invoice_id, confirmed_at')
            .eq('company_id', companyId)
            .eq('status', 'CONFIRMED')
            .not('bsale_invoice_id', 'is', null)
            .in('card_id', batch)
            .order('confirmed_at', { ascending: false })
          if (error) throw error
          for (const raw of attempts ?? []) {
            const row = raw as { card_id?: unknown; bsale_invoice_id?: unknown; confirmed_at?: unknown }
            const cardId = String(row.card_id ?? '')
            const invoiceId = toFiniteNumberOrNull(row.bsale_invoice_id)
            if (!cardId || invoiceId == null) continue
            const confirmedAt = Date.parse(String(row.confirmed_at ?? '')) || 0
            const existing = invoiceByCard.get(cardId)
            if (existing && existing.confirmedAt >= confirmedAt) continue
            invoiceByCard.set(cardId, { invoiceId, confirmedAt })
          }
        }
        return invoiceByCard
      })()

      const [, invoiceByCard] = await Promise.all([
        loadConfirmedMovements,
        loadLatestConfirmedInvoiceByCard,
      ])
      if (invoiceByCard.size === 0) return

      const invoiceIds = [...new Set([...invoiceByCard.values()].map(entry => entry.invoiceId))]
      const { data: cancelledRows, error: cancelledError } = await db
        .schema('logistica')
        .rpc('invoice_ids_fully_cancelled_by_credit_note', {
          p_company_id: companyId,
          p_invoice_ids: invoiceIds,
        })
      if (cancelledError) throw cancelledError
      const cancelledInvoiceIds = new Set<number>()
      for (const raw of (cancelledRows ?? []) as Array<unknown>) {
        const value = raw && typeof raw === 'object'
          ? (raw as { invoice_bsale_id?: unknown }).invoice_bsale_id
          : raw
        const invoiceId = toFiniteNumberOrNull(value)
        if (invoiceId != null) cancelledInvoiceIds.add(invoiceId)
      }
      for (const [cardId, entry] of invoiceByCard.entries()) {
        if (cancelledInvoiceIds.has(entry.invoiceId)) result.set(cardId, true)
      }
    } catch (error) {
      console.error('[loadPreparationV2InvoiceCancelledByCreditNote] skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2CreditNoteInfoForInvoice(
  db: ReturnType<typeof createAdminClient>,
  companyId: string,
  invoiceId: number,
): Promise<{ cancelled: boolean; folio: string | null }> {
  const { data: cancelled, error } = await db
    .schema('logistica')
    .rpc('invoice_fully_cancelled_by_credit_note', {
      p_company_id: companyId,
      p_invoice_id: invoiceId,
    })
  if (error) throw error
  if (cancelled !== true) return { cancelled: false, folio: null }

  let folio: string | null = null
  try {
    const { data: attempt } = await db
      .schema('logistica')
      .from('sales_order_credit_note_attempts')
      .select('bsale_credit_note_number')
      .eq('company_id', companyId)
      .eq('invoice_bsale_id', invoiceId)
      .eq('status', 'CONFIRMED')
      .order('confirmed_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    folio = cleanPreparationV2Text((attempt as { bsale_credit_note_number?: unknown } | null)?.bsale_credit_note_number)
  } catch (error) {
    console.error('[loadPreparationV2CreditNoteInfoForInvoice] attempt lookup error:', error)
  }
  if (folio) return { cancelled: true, folio }

  try {
    const { data: returnRow } = await db
      .schema('integraciones')
      .from('bsale_credit_note_returns')
      .select('bsale_credit_note_id')
      .eq('company_id', companyId)
      .eq('referenced_document_id', invoiceId)
      .order('return_date', { ascending: false })
      .limit(1)
      .maybeSingle()
    const creditNoteId = toFiniteNumberOrNull((returnRow as { bsale_credit_note_id?: unknown } | null)?.bsale_credit_note_id)
    if (creditNoteId != null) {
      const { data: creditNote } = await db
        .schema('integraciones')
        .from('bsale_documents')
        .select('number')
        .eq('company_id', companyId)
        .eq('document_type_id', 2)
        .eq('bsale_id', creditNoteId)
        .maybeSingle()
      folio = cleanPreparationV2Text((creditNote as { number?: unknown } | null)?.number)
    }
  } catch (error) {
    console.error('[loadPreparationV2CreditNoteInfoForInvoice] return lookup error:', error)
  }
  return { cancelled: true, folio }
}

async function loadPreparationV2CommercialVerificationPending(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<{ card_id: string; company_id: string; status: string; nv_bsale_id: number }>,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>()
  const rowsByCompany = new Map<string, Array<{ card_id: string; nv_bsale_id: number }>>()
  for (const row of rows) {
    if (row.status !== 'AUDITED' && row.status !== 'READY_TO_INVOICE') continue
    if (!Number.isSafeInteger(row.nv_bsale_id) || row.nv_bsale_id <= 0) continue
    if (!row.card_id || !row.company_id) continue
    const list = rowsByCompany.get(row.company_id)
    if (list) list.push({ card_id: row.card_id, nv_bsale_id: row.nv_bsale_id })
    else rowsByCompany.set(row.company_id, [{ card_id: row.card_id, nv_bsale_id: row.nv_bsale_id }])
  }

  await Promise.all([...rowsByCompany.entries()].map(async ([companyId, companyRows]) => {
    try {
      const cardIds = [...new Set(companyRows.map(row => row.card_id))]
      const { data: auditRows, error: auditError } = await db
        .schema('logistica')
        .from('sales_order_audits')
        .select('id, card_id, cycle_no, status, bsale_nv_id')
        .eq('company_id', companyId)
        .in('card_id', cardIds)
        .in('status', ['COMPLETED', 'CLOSED'])
      if (auditError) throw auditError
      const latestAuditByCard = new Map<string, ClosedAuditRecord>()
      for (const raw of auditRows ?? []) {
        const row = raw as { id?: unknown; card_id?: unknown; cycle_no?: unknown; status?: unknown; bsale_nv_id?: unknown }
        const cardId = String(row.card_id ?? '')
        if (!cardId) continue
        const audit: ClosedAuditRecord = {
          id: String(row.id ?? ''),
          cycle_no: toFiniteNumberOrNull(row.cycle_no),
          status: String(row.status ?? ''),
          bsale_nv_id: toFiniteNumberOrNull(row.bsale_nv_id),
        }
        const existing = latestAuditByCard.get(cardId)
        if (!existing || (audit.cycle_no ?? -1) > (existing.cycle_no ?? -1)) {
          latestAuditByCard.set(cardId, audit)
        }
      }

      const { data: cardRows, error: cardError } = await db
        .schema('logistica')
        .from('sales_order_preparation_cards')
        .select('id, canonical_bsale_token')
        .eq('company_id', companyId)
        .in('id', cardIds)
      if (cardError) throw cardError
      const tokenByCardId = new Map<string, string | null>()
      for (const raw of cardRows ?? []) {
        const row = raw as { id?: unknown; canonical_bsale_token?: unknown }
        const cardId = String(row.id ?? '')
        if (!cardId) continue
        tokenByCardId.set(cardId, row.canonical_bsale_token == null ? null : String(row.canonical_bsale_token))
      }

      const verificationByAuditId = new Map<string, ClosedAuditVerificationRecord>()
      const auditIds = [...new Set([...latestAuditByCard.values()].map(audit => audit.id).filter(Boolean))]
      for (const batch of chunkValues(auditIds, CHANGE_QUERY_CHUNK_SIZE)) {
        const { data: verifications, error: verificationError } = await db
          .schema('logistica')
          .from('sales_order_audit_commercial_verifications')
          .select('id, audit_id, status, is_current, canonical_bsale_token, current_bsale_nv_id, snapshot')
          .eq('company_id', companyId)
          .in('audit_id', batch)
          .eq('is_current', true)
          .order('verified_at', { ascending: false })
        if (verificationError) throw verificationError
        for (const raw of verifications ?? []) {
          const row = raw as Record<string, unknown>
          const auditId = String(row.audit_id ?? '')
          if (!auditId || verificationByAuditId.has(auditId)) continue
          verificationByAuditId.set(auditId, {
            id: String(row.id ?? ''),
            status: row.status == null ? null : String(row.status),
            is_current: row.is_current === true,
            canonical_bsale_token: row.canonical_bsale_token == null ? null : String(row.canonical_bsale_token),
            current_bsale_nv_id: row.current_bsale_nv_id as number | string | null,
            snapshot: asRecord(row.snapshot),
          })
        }
      }

      for (const row of companyRows) {
        const audit = latestAuditByCard.get(row.card_id) ?? null
        const verification = audit ? verificationByAuditId.get(audit.id) ?? null : null
        const valid = isPreparationV2ClosedAuditVerificationValid({
          audit,
          verification,
          canonicalToken: tokenByCardId.get(row.card_id) ?? null,
          currentNvId: row.nv_bsale_id,
        })
        if (!valid) result.set(row.card_id, true)
      }
    } catch (error) {
      console.error('[loadPreparationV2CommercialVerificationPending] skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2SaleConditionMissing(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<{ card_id: string; company_id: string; status: string; nv_bsale_id: number }>,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>()
  const rowsByCompany = new Map<string, Array<{ card_id: string; nv_bsale_id: number }>>()
  for (const row of rows) {
    if (row.status !== 'AUDITED' && row.status !== 'READY_TO_INVOICE') continue
    if (!Number.isSafeInteger(row.nv_bsale_id) || row.nv_bsale_id <= 0) continue
    if (!row.company_id || !row.card_id) continue
    const list = rowsByCompany.get(row.company_id)
    if (list) list.push({ card_id: row.card_id, nv_bsale_id: row.nv_bsale_id })
    else rowsByCompany.set(row.company_id, [{ card_id: row.card_id, nv_bsale_id: row.nv_bsale_id }])
  }

  await Promise.all([...rowsByCompany.entries()].map(async ([companyId, companyRows]) => {
    try {
      const nvIds = [...new Set(companyRows.map(row => row.nv_bsale_id))]
      const { data: saleConditions, error: saleConditionsError } = await db
        .schema('integraciones')
        .from('bsale_sale_conditions')
        .select('bsale_id')
        .eq('company_id', companyId)
        .eq('state', 0)
      if (saleConditionsError) throw saleConditionsError
      const activeSaleConditionIds = new Set<number>()
      for (const condition of saleConditions ?? []) {
        const conditionId = toFiniteNumberOrNull((condition as { bsale_id?: unknown }).bsale_id)
        if (conditionId != null && Number.isSafeInteger(conditionId) && conditionId > 0) {
          activeSaleConditionIds.add(conditionId)
        }
      }

      const documentsByNvId = new Map<number, { clientId: number | null; rawJson: unknown }>()
      const clientIds = new Set<number>()
      for (const batch of chunkValues(nvIds, CHANGE_QUERY_CHUNK_SIZE)) {
        const { data: documents, error: documentsError } = await db
          .schema('integraciones')
          .from('bsale_documents')
          .select('bsale_id, client_id, raw_json')
          .eq('company_id', companyId)
          .in('bsale_id', batch)
        if (documentsError) throw documentsError
        for (const document of documents ?? []) {
          const row = document as { bsale_id?: unknown; client_id?: unknown; raw_json?: unknown }
          const documentNvId = toFiniteNumberOrNull(row.bsale_id)
          if (documentNvId == null || !Number.isSafeInteger(documentNvId) || documentNvId <= 0) continue
          const clientId = toFiniteNumberOrNull(row.client_id)
          documentsByNvId.set(documentNvId, { clientId, rawJson: row.raw_json })
          if (clientId != null && Number.isSafeInteger(clientId) && clientId > 0) clientIds.add(clientId)
        }
      }

      const clientSaleConditionById = new Map<number, unknown>()
      for (const batch of chunkValues([...clientIds], CHANGE_QUERY_CHUNK_SIZE)) {
        const { data: clients, error: clientsError } = await db
          .schema('integraciones')
          .from('bsale_clients')
          .select('bsale_client_id, sale_condition_id')
          .eq('company_id', companyId)
          .in('bsale_client_id', batch)
        if (clientsError) throw clientsError
        for (const client of clients ?? []) {
          const row = client as { bsale_client_id?: unknown; sale_condition_id?: unknown }
          const clientId = toFiniteNumberOrNull(row.bsale_client_id)
          if (clientId != null && Number.isSafeInteger(clientId) && clientId > 0) {
            clientSaleConditionById.set(clientId, row.sale_condition_id)
          }
        }
      }

      for (const row of companyRows) {
        const document = documentsByNvId.get(row.nv_bsale_id)
        if (!document) {
          result.set(row.card_id, false)
          continue
        }
        result.set(row.card_id, isPreparationV2MissingSaleCondition({
          documentRawJson: document.rawJson,
          clientSaleConditionId: document.clientId != null ? clientSaleConditionById.get(document.clientId) ?? null : null,
          activeSaleConditionIds,
        }))
      }
    } catch (error) {
      console.error('[loadPreparationV2SaleConditionMissing] skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2ClientCommercialStatuses(
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, BoardCommercialStatusV2>> {
  const result = new Map<string, BoardCommercialStatusV2>()
  const cardIdsByCompany = new Map<string, string[]>()
  for (const row of rows) {
    const companyId = String(row.company_id ?? '')
    const cardId = String(row.card_id ?? '')
    if (!companyId || !cardId) continue
    const list = cardIdsByCompany.get(companyId)
    if (list) list.push(cardId)
    else cardIdsByCompany.set(companyId, [cardId])
  }

  await Promise.all([...cardIdsByCompany.entries()].map(async ([companyId, cardIds]) => {
    try {
      // Lectura local del espejo integraciones.bsale_clients. No consulta Bsale en vivo.
      const statuses = await getCardClientCommercialStatusesBatch(companyId, cardIds)
      for (const [cardId, info] of statuses) {
        result.set(cardId, {
          status: info.status,
          commerciallyBlocked: info.commerciallyBlocked,
          verifiedAt: info.verifiedAt,
        })
      }
    } catch (error) {
      console.error('[getPreparationBoardV2] client commercial status skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2LinesCountsForCompany(
  companyId: string,
  cards: Array<{ card_id: string; nv_bsale_id: number; status: string }>,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>()
  if (cards.length === 0) return result

  const cardIds = [...new Set(cards.map(card => card.card_id).filter(Boolean))]
  if (cardIds.length === 0) return result

  // Una sola RPC agregada: cuenta líneas activas de preparación o, en su
  // defecto, detalles Bsale, sólo para las tarjetas activas del tablero.
  const db = createAdminClient()
  const { data, error } = await db
    .schema('logistica')
    .rpc('get_preparation_v2_board_lines_counts', {
      p_company_id: companyId,
      p_card_ids: cardIds,
    })
  if (error) throw error

  for (const raw of (data ?? []) as Array<{ card_id?: unknown; lines_count?: unknown }>) {
    const cardId = String(raw.card_id ?? '')
    const count = toFiniteNumberOrNull(raw.lines_count)
    if (!cardId || count == null) continue
    result.set(cardId, Math.max(0, Math.trunc(count)))
  }
  return result
}

async function loadPreparationV2LinesCounts(
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>()
  const cardsByCompany = new Map<string, Array<{ card_id: string; nv_bsale_id: number; status: string }>>()
  for (const row of rows) {
    const companyId = String(row.company_id ?? '')
    const cardId = String(row.card_id ?? '')
    if (!companyId || !cardId) continue
    const list = cardsByCompany.get(companyId)
    const card = {
      card_id: cardId,
      nv_bsale_id: Number(row.nv_bsale_id ?? 0),
      status: String(row.status ?? ''),
    }
    if (list) list.push(card)
    else cardsByCompany.set(companyId, [card])
  }

  await Promise.all([...cardsByCompany.entries()].map(async ([companyId, cards]) => {
    try {
      const counts = await loadPreparationV2LinesCountsForCompany(companyId, cards)
      for (const [cardId, count] of counts) result.set(cardId, count)
    } catch (error) {
      // El contador de líneas es complementario: si falla, la tarjeta omite el dato.
      console.error('[getPreparationBoardV2] lines count skipped:', error)
    }
  }))

  return result
}

const PREPARATION_V2_ATTEMPT_ALERT_STATUSES = new Set([
  'SUBMITTING',
  'UNKNOWN',
  'RECONCILIATION_REQUIRED',
])

type PreparationV2OpenAuditRow = {
  id: string
  card_id: string
  assigned_auditor_user_id: string | null
  locked_by_user_id: string | null
  locked_at: string | null
}

type PreparationV2AuditLockInfo = {
  locked_by_user_id: string | null
  locked_by_user_name: string | null
  assigned_auditor_user_name: string | null
}

async function loadPreparationV2OpenCommercialIncidentCounts(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, number>> {
  const result = new Map<string, number>()
  const cardsByCompany = new Map<string, string[]>()
  for (const raw of rows) {
    const companyId = String(raw.company_id ?? '')
    const cardId = String(raw.card_id ?? '')
    if (!companyId || !cardId) continue
    const list = cardsByCompany.get(companyId)
    if (list) list.push(cardId)
    else cardsByCompany.set(companyId, [cardId])
  }

  await Promise.all([...cardsByCompany.entries()].map(async ([companyId, cardIds]) => {
    try {
      for (const batch of chunkValues([...new Set(cardIds)], CHANGE_QUERY_CHUNK_SIZE)) {
        const { data, error } = await db
          .schema('logistica')
          .from('sales_order_preparation_incidents')
          .select('card_id')
          .eq('company_id', companyId)
          .eq('status', 'OPEN')
          .in('card_id', batch)
        if (error) throw error
        for (const raw of (data ?? []) as Array<{ card_id?: unknown }>) {
          const cardId = String(raw.card_id ?? '')
          if (!cardId) continue
          result.set(cardId, (result.get(cardId) ?? 0) + 1)
        }
      }
    } catch (error) {
      console.error('[getPreparationBoardV2] open commercial incidents skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2OpenAuditRows(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, PreparationV2OpenAuditRow>> {
  const result = new Map<string, PreparationV2OpenAuditRow>()
  const cardsByCompany = new Map<string, string[]>()
  for (const raw of rows) {
    if (String(raw.status ?? '') !== 'IN_AUDIT') continue
    const companyId = String(raw.company_id ?? '')
    const cardId = String(raw.card_id ?? '')
    if (!companyId || !cardId) continue
    const list = cardsByCompany.get(companyId)
    if (list) list.push(cardId)
    else cardsByCompany.set(companyId, [cardId])
  }
  if (cardsByCompany.size === 0) return result

  await Promise.all([...cardsByCompany.entries()].map(async ([companyId, cardIds]) => {
    try {
      for (const batch of chunkValues([...new Set(cardIds)], CHANGE_QUERY_CHUNK_SIZE)) {
        const { data, error } = await db
          .schema('logistica')
          .from('sales_order_audits')
          .select('id, card_id, assigned_auditor_user_id, locked_by_user_id, locked_at')
          .eq('company_id', companyId)
          .eq('status', 'OPEN')
          .in('card_id', batch)
        if (error) throw error
        for (const raw of (data ?? []) as Array<Record<string, unknown>>) {
          const cardId = String(raw.card_id ?? '')
          if (!cardId) continue
          result.set(cardId, {
            id: String(raw.id ?? ''),
            card_id: cardId,
            assigned_auditor_user_id: raw.assigned_auditor_user_id == null ? null : String(raw.assigned_auditor_user_id),
            locked_by_user_id: raw.locked_by_user_id == null ? null : String(raw.locked_by_user_id),
            locked_at: raw.locked_at == null ? null : String(raw.locked_at),
          })
        }
      }
    } catch (error) {
      console.error('[getPreparationBoardV2] audit locks skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2InvoiceAttemptAlertStatuses(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const cardsByCompany = new Map<string, Map<string, number>>()
  for (const raw of rows) {
    const status = String(raw.status ?? '')
    if (status !== 'AUDITED' && status !== 'READY_TO_INVOICE') continue
    const companyId = String(raw.company_id ?? '')
    const cardId = String(raw.card_id ?? '')
    if (!companyId || !cardId) continue
    let cards = cardsByCompany.get(companyId)
    if (!cards) {
      cards = new Map<string, number>()
      cardsByCompany.set(companyId, cards)
    }
    cards.set(cardId, Number(raw.nv_bsale_id ?? 0))
  }
  if (cardsByCompany.size === 0) return result

  await Promise.all([...cardsByCompany.entries()].map(async ([companyId, cards]) => {
    try {
      const cardIds = [...cards.keys()]
      for (const batch of chunkValues(cardIds, CHANGE_QUERY_CHUNK_SIZE)) {
        const { data, error } = await db
          .schema('logistica')
          .from('sales_order_invoice_attempts')
          .select('card_id, status, current_bsale_nv_id, created_at')
          .eq('company_id', companyId)
          .in('card_id', batch)
          .order('created_at', { ascending: false })
        if (error) throw error
        const settled = new Set<string>()
        for (const raw of (data ?? []) as Array<Record<string, unknown>>) {
          const cardId = String(raw.card_id ?? '')
          if (!cardId || !cards.has(cardId) || settled.has(cardId)) continue
          const cardNvId = cards.get(cardId) ?? 0
          const attemptNvId = toFiniteNumberOrNull(raw.current_bsale_nv_id)
          if (cardNvId > 0 && attemptNvId != null && attemptNvId !== cardNvId) continue
          settled.add(cardId)
          const status = String(raw.status ?? '')
          if (PREPARATION_V2_ATTEMPT_ALERT_STATUSES.has(status)) result.set(cardId, status)
        }
      }
    } catch (error) {
      console.error('[getPreparationBoardV2] invoice attempts skipped:', error)
    }
  }))

  return result
}

async function loadPreparationV2CreditNoteAttemptAlertStatuses(
  db: ReturnType<typeof createAdminClient>,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const cardsByCompany = new Map<string, string[]>()
  for (const raw of rows) {
    if (String(raw.status ?? '') !== 'INVOICED_READY_FOR_ROUTE') continue
    const companyId = String(raw.company_id ?? '')
    const cardId = String(raw.card_id ?? '')
    if (!companyId || !cardId) continue
    const list = cardsByCompany.get(companyId)
    if (list) list.push(cardId)
    else cardsByCompany.set(companyId, [cardId])
  }
  if (cardsByCompany.size === 0) return result

  await Promise.all([...cardsByCompany.entries()].map(async ([companyId, cardIds]) => {
    try {
      for (const batch of chunkValues([...new Set(cardIds)], CHANGE_QUERY_CHUNK_SIZE)) {
        const { data, error } = await db
          .schema('logistica')
          .from('sales_order_credit_note_attempts')
          .select('card_id, status, created_at')
          .eq('company_id', companyId)
          .in('card_id', batch)
          .order('created_at', { ascending: false })
        if (error) throw error
        const settled = new Set<string>()
        for (const raw of (data ?? []) as Array<Record<string, unknown>>) {
          const cardId = String(raw.card_id ?? '')
          if (!cardId || settled.has(cardId)) continue
          settled.add(cardId)
          const status = String(raw.status ?? '')
          if (PREPARATION_V2_ATTEMPT_ALERT_STATUSES.has(status)) result.set(cardId, status)
        }
      }
    } catch (error) {
      console.error('[getPreparationBoardV2] credit note attempts skipped:', error)
    }
  }))

  return result
}

/**
 * Board V2 rápido: lectura del read model de tarjetas + detección de cambios
 * Bsale contra el espejo sincronizado + estado local de cliente y conteo de
 * líneas. Sin rentabilidad batch aquí, sin alertas comerciales en vivo y sin
 * llamadas en vivo a Bsale.
 */
export async function getPreparationBoardV2(): Promise<PreparationBoardV2Result> {
  let access: PreparationV2Access
  try {
    access = await requirePreparationV2Access()
  } catch (error) {
    return {
      status: 'UNAUTHORIZED',
      data: [],
      error: error instanceof Error ? error.message : 'No autorizado',
      isOperatorBodega: false,
      isSuperUsuario: false,
      canManagePreparation: false,
      canManageExclusions: false,
      canViewExclusions: false,
      viewer_user_id: null,
    }
  }

  try {
    const db = createAdminClient()
    const runBoardQuery = () => db
      .schema('logistica')
      .from('vw_sales_order_preparation_board')
      .select(
        'card_id, company_id, status, priority, assigned_user_id, route_date, normalized_city, nv_bsale_id, nv_folio, nv_emission_date, nv_generation_date, client_name, city_raw, municipality_raw, address_raw, seller_bsale_id, seller_name, total_quantity, total_amount, invoice_folio, is_invoiced, created_at, updated_at, net_amount, tax_amount, gross_amount, locked_by_user_id, locked_at',
      )
      .order('priority', { ascending: false })
      .order('nv_emission_date', { ascending: true })

    // La reconciliación canónica y la lectura del tablero son independientes.
    // Si la reconciliación corrige algún ID, se repite la lectura para no
    // devolver una fila construida con el ID anterior.
    const [reconciled, initialBoardResult] = await Promise.all([
      reconcilePreparationV2BoardCardsCanonicalNv(db, access.companyId),
      runBoardQuery(),
    ])
    const { data, error } = reconciled ? await runBoardQuery() : initialBoardResult

    if (error) {
      console.error('[getPreparationBoardV2] board query error:', error)
      return {
        status: 'ERROR',
        data: [],
        error: 'No se pudo cargar el tablero de Preparación V2.',
        isOperatorBodega: access.isOperatorBodega,
        isSuperUsuario: access.isSuperUsuario,
        canManagePreparation: access.canManagePreparation,
        canManageExclusions: access.canManageExclusions,
        canViewExclusions: access.canViewExclusions,
        viewer_user_id: access.user.id,
      }
    }

    const rawRows = (data ?? []) as Array<Record<string, unknown>>
    // Defensa contra duplicados del read model: una tarjeta pertenece a una
    // única columna y debe renderizarse una sola vez en el Kanban.
    const rowsById = new Map<string, Record<string, unknown>>()
    for (const row of rawRows) {
      const cardId = String(row.card_id ?? '')
      if (!cardId || rowsById.has(cardId)) continue
      rowsById.set(cardId, row)
    }
    const rows = [...rowsById.values()]
    const userIds = [...new Set(
      rows.flatMap(row => [row.assigned_user_id, row.locked_by_user_id])
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    )]

    const openAuditRowsPromise = loadPreparationV2OpenAuditRows(db, rows)

    const [
      userLookup,
      commercialStatusByCard,
      saleConditionMissingByCard,
      clientInvoiceDataMissingByCard,
      invoiceCancelledByCreditNoteByCard,
      commercialVerificationPendingByCard,
      linesCountByCard,
      changeStates,
      openCommercialIncidentsByCard,
      invoiceAttemptAlertByCard,
      creditNoteAttemptAlertByCard,
    ] = await Promise.all([
      (async () => {
        const openAuditRows = await openAuditRowsPromise
        const auditUserIds = [...new Set(
          [...openAuditRows.values()]
            .flatMap(row => [row.assigned_auditor_user_id, row.locked_by_user_id])
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        )]
        const allUserIds = [...new Set([...userIds, ...auditUserIds])]
        const names = new Map<string, string>()
        if (allUserIds.length > 0) {
          const { data: users, error: usersError } = await db
            .from('users')
            .select('id, nombre, apellido')
            .in('id', allUserIds)

          if (usersError) {
            console.error('[getPreparationBoardV2] users lookup error:', usersError)
          } else {
            for (const user of users ?? []) {
              const name = `${user.nombre ?? ''} ${user.apellido ?? ''}`.trim()
              if (name) names.set(String(user.id), name)
            }
          }
        }
        const auditLocksByCard = new Map<string, PreparationV2AuditLockInfo>()
        for (const [cardId, audit] of openAuditRows.entries()) {
          auditLocksByCard.set(cardId, {
            locked_by_user_id: audit.locked_by_user_id,
            locked_by_user_name: audit.locked_by_user_id ? names.get(audit.locked_by_user_id) ?? null : null,
            assigned_auditor_user_name: audit.assigned_auditor_user_id ? names.get(audit.assigned_auditor_user_id) ?? null : null,
          })
        }
        return { nameById: names, auditLocksByCard }
      })(),
      loadPreparationV2ClientCommercialStatuses(rows),
      loadPreparationV2SaleConditionMissing(
        db,
        rows.map(row => ({
          card_id: String(row.card_id ?? ''),
          company_id: String(row.company_id ?? ''),
          status: String(row.status ?? ''),
          nv_bsale_id: Number(row.nv_bsale_id ?? 0),
        })),
      ),
      loadPreparationV2ClientInvoiceDataMissing(
        db,
        rows.map(row => ({
          card_id: String(row.card_id ?? ''),
          company_id: String(row.company_id ?? ''),
          status: String(row.status ?? ''),
          nv_bsale_id: Number(row.nv_bsale_id ?? 0),
        })),
      ),
      loadPreparationV2InvoiceCancelledByCreditNote(
        db,
        rows.map(row => ({
          card_id: String(row.card_id ?? ''),
          company_id: String(row.company_id ?? ''),
          status: String(row.status ?? ''),
        })),
      ),
      loadPreparationV2CommercialVerificationPending(
        db,
        rows.map(row => ({
          card_id: String(row.card_id ?? ''),
          company_id: String(row.company_id ?? ''),
          status: String(row.status ?? ''),
          nv_bsale_id: Number(row.nv_bsale_id ?? 0),
        })),
      ),
      loadPreparationV2LinesCounts(rows),
      (async () => {
        try {
          return await detectPreparationV2BsaleChanges(
            db,
            rows.map(row => ({
              card_id: String(row.card_id),
              company_id: String(row.company_id ?? ''),
              status: String(row.status ?? ''),
              nv_bsale_id: Number(row.nv_bsale_id ?? 0),
            })),
          )
        } catch (changeError) {
          // La detección es complementaria: si el estado V2 no está disponible
          // todavía (migración pendiente / error transitorio), el board sigue
          // cargando sin bloquear la operación.
          console.error('[getPreparationBoardV2] bsale change detection skipped:', changeError)
          return new Map<string, BoardChangeState>()
        }
      })(),
      loadPreparationV2OpenCommercialIncidentCounts(db, rows),
      loadPreparationV2InvoiceAttemptAlertStatuses(db, rows),
      loadPreparationV2CreditNoteAttemptAlertStatuses(db, rows),
    ])
    const { nameById, auditLocksByCard } = userLookup

    const cards: SalesOrderPreparationCardV2[] = rows.map(row => {
      const cardId = String(row.card_id)
      const commercialInfo = commercialStatusByCard.get(cardId)
      const auditLock = auditLocksByCard.get(cardId)
      return mapBoardRowToCardV2(row, nameById, changeStates.get(cardId), {
        lines_count: linesCountByCard.get(cardId) ?? null,
        client_commercial_status: commercialInfo?.status ?? 'UNKNOWN',
        client_commercially_blocked: commercialInfo?.commerciallyBlocked ?? null,
        client_commercial_verified_at: commercialInfo?.verifiedAt ?? null,
        sale_condition_missing: saleConditionMissingByCard.get(cardId) ?? false,
        commercial_verification_pending: commercialVerificationPendingByCard.get(cardId) === true,
        client_invoice_data_missing: (clientInvoiceDataMissingByCard.get(cardId)?.length ?? 0) > 0,
        client_invoice_missing_attributes: clientInvoiceDataMissingByCard.get(cardId) ?? [],
        invoice_cancelled_by_credit_note: invoiceCancelledByCreditNoteByCard.get(cardId) === true,
        open_commercial_incident_count: openCommercialIncidentsByCard.get(cardId) ?? 0,
        invoice_attempt_status: invoiceAttemptAlertByCard.get(cardId) ?? null,
        credit_note_attempt_status: creditNoteAttemptAlertByCard.get(cardId) ?? null,
        audit_locked_by_user_id: auditLock?.locked_by_user_id ?? null,
        audit_locked_by_user_name: auditLock?.locked_by_user_name ?? null,
        audit_assigned_auditor_user_name: auditLock?.assigned_auditor_user_name ?? null,
      })
    })
    // Regla de negocio: una factura anulada por Nota de Crédito total cierra
    // definitivamente la NV; no vuelve al tablero operativo ni a ningún estado activo.
    const visibleCards = cards.filter(card => !card.invoice_cancelled_by_credit_note)

    return {
      status: 'OK',
      data: visibleCards,
      error: null,
      isOperatorBodega: access.isOperatorBodega,
      isSuperUsuario: access.isSuperUsuario,
      canManagePreparation: access.canManagePreparation,
      canManageExclusions: access.canManageExclusions,
      canViewExclusions: access.canViewExclusions,
      viewer_user_id: access.user.id,
    }
  } catch (error) {
    console.error('[getPreparationBoardV2] unexpected error:', error)
    return {
      status: 'ERROR',
      data: [],
      error: 'No se pudo cargar el tablero de Preparación V2.',
      isOperatorBodega: access.isOperatorBodega,
      isSuperUsuario: access.isSuperUsuario,
      canManagePreparation: access.canManagePreparation,
      canManageExclusions: access.canManageExclusions,
      canViewExclusions: access.canViewExclusions,
      viewer_user_id: access.user.id,
    }
  }
}
