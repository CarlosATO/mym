'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { createClient as createServerClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { syncBsaleClients } from '@/lib/integraciones/bsale-clients-sync'
import { syncBsaleProductTypes } from '@/lib/integraciones/bsale-product-types-sync'
import { syncBsaleProducts } from '@/lib/integraciones/bsale-products-sync'
import { syncBsaleReceptions } from '@/lib/integraciones/bsale-receptions-sync'
import { getSyncStatus as getStatus } from '@/lib/integraciones/sync-core'
import { runFullWarehouseBsaleRefresh, runReplenishmentBsaleSync } from '@/app/actions/integraciones/bsale-sync'
import { createClient } from '@supabase/supabase-js'
import { syncBsaleStockKardex } from '@/lib/integraciones/bsale-stock-kardex'

async function requireSuperUsuario() {
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error('No autorizado')

  const admin = createAdminClient()
  const { data: profile, error } = await admin
    .from('users')
    .select('role_id, roles:role_id(name)')
    .eq('id', user.id)
    .single()
  if (error) throw new Error(error.message)
  const roleName = String((profile?.roles as { name?: string } | null)?.name || '').toUpperCase()
  if (roleName !== 'SUPER_USUARIO') {
    throw new Error('Solo SUPER_USUARIO puede ejecutar sincronización manual.')
  }

  return { userId: user.id }
}

async function getAuthenticatedCompanyContext() {
  const supabase = await createServerClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return null

  const companyId = await getActiveCompanyId(user)
  if (!companyId) return null

  const admin = createAdminClient()
  const [{ data: access, error: accessError }, { data: company, error: companyError }] = await Promise.all([
    admin
      .schema('core')
      .from('user_company_access')
      .select('id')
      .eq('user_id', user.id)
      .eq('company_id', companyId)
      .eq('is_active', true)
      .maybeSingle(),
    admin
      .schema('core')
      .from('companies')
      .select('id')
      .eq('id', companyId)
      .eq('is_active', true)
      .maybeSingle(),
  ])
  if (accessError || companyError || !access || !company) return null

  return { userId: user.id, companyId, supabase }
}

const SYNC_STATUS_ENTITY_PERMISSIONS: Record<string, string[]> = {
  'BSALE:products': ['adquisiciones.products.view', 'module.adquisiciones.view'],
  'BSALE:product_types': ['adquisiciones.suppliers.view', 'module.adquisiciones.view'],
  'BSALE:clients': ['module.comercial.view'],
}

async function canReadSyncStatus(
  supabase: Awaited<ReturnType<typeof createServerClient>>,
  provider: string,
  entity: string,
) {
  const allowedPermissions = SYNC_STATUS_ENTITY_PERMISSIONS[`${provider.toUpperCase()}:${entity.toLowerCase()}`]
  if (!allowedPermissions) return false

  for (const permission of allowedPermissions) {
    const { data, error } = await supabase.rpc('has_permission', { p_permission_code: permission })
    if (!error && data === true) return true
  }
  return false
}

function isoDate(value: Date) {
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`
}

function daysBetween(from: string, to: string) {
  const fromDate = new Date(`${from}T00:00:00Z`)
  const toDate = new Date(`${to}T00:00:00Z`)
  return Math.floor((toDate.getTime() - fromDate.getTime()) / 86400000) + 1
}

export async function forceSyncBsaleClients() {
  const context = await getAuthenticatedCompanyContext()
  if (!context) throw new Error('No autorizado')

  const { data: allowed, error } = await context.supabase.rpc('has_permission', {
    p_permission_code: 'module.comercial.view',
  })
  if (error || allowed !== true) throw new Error('Permisos insuficientes para sincronizar clientes.')

  const result = await syncBsaleClients({
    companyId: context.companyId,
    triggerType: 'MANUAL',
    isDryRun: false,
    recordDryRun: true
  })

  return result
}

export async function forceSyncBsaleProductTypes() {
  await requireSuperUsuario()
  const companyId = await getActiveCompanyId()
  if (!companyId) throw new Error('Empresa no activa')

  const result = await syncBsaleProductTypes({
    companyId,
    triggerType: 'MANUAL',
    isDryRun: false,
    recordDryRun: true
  })

  return result
}

export async function forceSyncBsaleProducts() {
  await requireSuperUsuario()
  const companyId = await getActiveCompanyId()
  if (!companyId) throw new Error('Empresa no activa')

  const result = await syncBsaleProducts({
    companyId,
    triggerType: 'MANUAL',
    isDryRun: false,
    recordDryRun: true
  })

  return result
}

export async function canForceBsaleManualSync(): Promise<boolean> {
  try {
    await requireSuperUsuario()
    return true
  } catch {
    return false
  }
}

export async function forceSyncBsaleReceptions(params?: { dateFrom?: string; dateTo?: string; allowLargeBackfill?: boolean }) {
  await requireSuperUsuario()
  const companyId = await getActiveCompanyId()
  if (!companyId) throw new Error('Empresa no activa')

  const today = new Date()
  const defaultTo = isoDate(today)
  const defaultFromDate = new Date(today)
  defaultFromDate.setUTCDate(defaultFromDate.getUTCDate() - 6)
  const defaultFrom = isoDate(defaultFromDate)

  const dateFrom = params?.dateFrom || defaultFrom
  const dateTo = params?.dateTo || defaultTo
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    throw new Error('dateFrom/dateTo deben venir en formato YYYY-MM-DD')
  }
  if (dateFrom > dateTo) throw new Error('dateFrom no puede ser mayor que dateTo')

  const rangeDays = daysBetween(dateFrom, dateTo)
  if (rangeDays > 31 && !params?.allowLargeBackfill) {
    throw new Error('El rango máximo permitido sin allowLargeBackfill es de 31 días')
  }

  return syncBsaleReceptions({
    companyId,
    trigger: 'MANUAL',
    dateFrom,
    dateTo,
    allowLargeBackfill: Boolean(params?.allowLargeBackfill),
  })
}

export async function forceSyncBsaleStockKardex(params?: { dateFrom?: string; dateTo?: string; allowLargeBackfill?: boolean }) {
  await requireSuperUsuario()
  const companyId = await getActiveCompanyId()
  if (!companyId) throw new Error('Empresa no activa')

  const today = new Date()
  const defaultTo = isoDate(today)
  const defaultFromDate = new Date(today)
  defaultFromDate.setUTCDate(defaultFromDate.getUTCDate() - 59)
  const defaultFrom = isoDate(defaultFromDate)
  const dateFrom = params?.dateFrom || defaultFrom
  const dateTo = params?.dateTo || defaultTo
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    throw new Error('dateFrom/dateTo deben venir en formato YYYY-MM-DD')
  }
  if (dateFrom > dateTo) throw new Error('dateFrom no puede ser mayor que dateTo')
  if (daysBetween(dateFrom, dateTo) > 60 && !params?.allowLargeBackfill) {
    throw new Error('El rango máximo permitido sin allowLargeBackfill es de 60 días')
  }
  return syncBsaleStockKardex({ companyId, dateFrom, dateTo, officeId: 1 })
}

export async function getSyncStatus(provider: string, entity: string) {
  const context = await getAuthenticatedCompanyContext()
  if (!context) return null
  const allowed = await canReadSyncStatus(context.supabase, provider, entity)
  if (!allowed) return null
  return getStatus(context.companyId, provider, entity)
}

export async function getRecentSyncRuns(provider: string, entity: string, limit: number = 5) {
  const context = await getAuthenticatedCompanyContext()
  if (!context) return []
  const { companyId } = context

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )

  const { data } = await admin.schema('integraciones').from('sync_runs')
    .select('id, status, started_at, finished_at, read_count, inserted_count, updated_count, error_count, message')
    .eq('company_id', companyId)
    .eq('provider', provider)
    .eq('entity', entity)
    .order('started_at', { ascending: false })
    .limit(limit)

  return data || []
}

export type BsaleSalesSyncRunSummary = {
  id: string
  status: string
  trigger: string
  started_at: string | null
  completed_at: string | null
  error_message: string | null
  documents_count: number | null
  document_details_count: number | null
  stocks_count: number | null
  metrics?: Record<string, number> | null
}

export type BsaleSalesSyncHealth = {
  latestRun: BsaleSalesSyncRunSummary | null
  latestSuccessfulRun: BsaleSalesSyncRunSummary | null
  latestScheduledRun: BsaleSalesSyncRunSummary | null
  scheduledRunsCount: number
  manualRunsCount: number
  failedRunsCount: number
  lastSuccessAgeMinutes: number | null
  isFresh: boolean
  hasScheduledEvidence: boolean
}

export async function getBsaleSalesSyncHealth(): Promise<BsaleSalesSyncHealth> {
  const context = await getAuthenticatedCompanyContext()
  if (!context) {
    return {
      latestRun: null,
      latestSuccessfulRun: null,
      latestScheduledRun: null,
      scheduledRunsCount: 0,
      manualRunsCount: 0,
      failedRunsCount: 0,
      lastSuccessAgeMinutes: null,
      isFresh: false,
      hasScheduledEvidence: false,
    }
  }
  const { companyId } = context

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )

  const salesRuns = admin.schema('integraciones').from('bsale_sync_runs')
  const runColumns = 'id, status, trigger, started_at, completed_at, error_message, documents_count, document_details_count, stocks_count'

  const [latestResult, latestSuccessResult, latestScheduledResult, scheduledCountResult, manualCountResult, failedCountResult] = await Promise.all([
    salesRuns.select(runColumns).eq('company_id', companyId).not('documents_count', 'is', null).order('started_at', { ascending: false }).limit(1).maybeSingle(),
    salesRuns.select(runColumns).eq('company_id', companyId).eq('status', 'COMPLETED').not('documents_count', 'is', null).order('completed_at', { ascending: false }).limit(1).maybeSingle(),
    salesRuns.select(runColumns).eq('company_id', companyId).eq('trigger', 'SCHEDULED').not('documents_count', 'is', null).order('started_at', { ascending: false }).limit(1).maybeSingle(),
    salesRuns.select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('trigger', 'SCHEDULED').not('documents_count', 'is', null),
    salesRuns.select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('trigger', 'MANUAL').not('documents_count', 'is', null),
    salesRuns.select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('status', 'FAILED').not('documents_count', 'is', null),
  ])

  const firstError = latestResult.error || latestSuccessResult.error || latestScheduledResult.error || scheduledCountResult.error || manualCountResult.error || failedCountResult.error
  if (firstError) throw new Error(`Error leyendo salud sync Bsale ventas: ${firstError.message}`)

  const latestSuccessfulRun = latestSuccessResult.data as BsaleSalesSyncRunSummary | null
  const lastCompletedAt = latestSuccessfulRun?.completed_at || latestSuccessfulRun?.started_at || null
  const lastSuccessAgeMinutes = lastCompletedAt ? Math.round((Date.now() - new Date(lastCompletedAt).getTime()) / 60000) : null

  return {
    latestRun: latestResult.data as BsaleSalesSyncRunSummary | null,
    latestSuccessfulRun,
    latestScheduledRun: latestScheduledResult.data as BsaleSalesSyncRunSummary | null,
    scheduledRunsCount: scheduledCountResult.count || 0,
    manualRunsCount: manualCountResult.count || 0,
    failedRunsCount: failedCountResult.count || 0,
    lastSuccessAgeMinutes,
    isFresh: lastSuccessAgeMinutes !== null && lastSuccessAgeMinutes <= 180,
    hasScheduledEvidence: (scheduledCountResult.count || 0) > 0,
  }
}

export type WarehousePreparationSyncHealth = {
  latestRun: BsaleSalesSyncRunSummary | null
  latestSuccessfulRun: BsaleSalesSyncRunSummary | null
  lastSuccessAgeMinutes: number | null
  isFresh: boolean
}

export async function getWarehousePreparationSyncHealth(): Promise<WarehousePreparationSyncHealth> {
  const context = await getAuthenticatedCompanyContext()
  if (!context) {
    return { latestRun: null, latestSuccessfulRun: null, lastSuccessAgeMinutes: null, isFresh: false }
  }
  const { companyId } = context

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
  const runs = admin.schema('integraciones').from('bsale_sync_runs')
  const columns = 'id, status, trigger, started_at, completed_at, error_message, documents_count, document_details_count, stocks_count, metrics'
  const [latestResult, successfulResult] = await Promise.all([
    runs.select(columns).eq('company_id', companyId).eq('trigger', 'WAREHOUSE_OPERATIONAL').order('started_at', { ascending: false }).limit(1).maybeSingle(),
    runs.select(columns).eq('company_id', companyId).eq('trigger', 'WAREHOUSE_OPERATIONAL').eq('status', 'COMPLETED').order('completed_at', { ascending: false }).limit(1).maybeSingle(),
  ])
  if (latestResult.error || successfulResult.error) {
    throw new Error(`Error leyendo salud operacional de Bodega: ${(latestResult.error || successfulResult.error)?.message}`)
  }

  const latestSuccessfulRun = successfulResult.data as BsaleSalesSyncRunSummary | null
  const lastCompletedAt = latestSuccessfulRun?.completed_at || latestSuccessfulRun?.started_at || null
  const lastSuccessAgeMinutes = lastCompletedAt
    ? Math.round((Date.now() - new Date(lastCompletedAt).getTime()) / 60000)
    : null

  return {
    latestRun: latestResult.data as BsaleSalesSyncRunSummary | null,
    latestSuccessfulRun,
    lastSuccessAgeMinutes,
    isFresh: lastSuccessAgeMinutes !== null && lastSuccessAgeMinutes <= 90,
  }
}

export type LatestBsaleSyncRun = {
  id: string
  status: string
  trigger: string
  started_at: string | null
  completed_at: string | null
  error_message: string | null
}

export async function getLatestBsaleSyncRun(): Promise<LatestBsaleSyncRun | null> {
  const context = await getAuthenticatedCompanyContext()
  if (!context) return null
  const { companyId } = context

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )

  const { data, error } = await admin.schema('integraciones')
    .from('bsale_sync_runs')
    .select('id, status, trigger, started_at, completed_at, error_message')
    .eq('company_id', companyId)
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) throw new Error(`Error leyendo última sincronización Bsale: ${error.message}`)
  return data as LatestBsaleSyncRun | null
}

export async function forceSyncBsaleReplenishment() {
  await requireSuperUsuario()
  const companyId = await getActiveCompanyId()
  if (!companyId) throw new Error('Empresa no activa')

  return runReplenishmentBsaleSync(companyId, 'MANUAL')
}

export async function forceFullWarehouseBsaleRefresh(params?: { confirm?: boolean }) {
  await requireSuperUsuario()
  if (params?.confirm !== true) {
    throw new Error('El FULL Warehouse requiere confirmación explícita: { confirm: true }.')
  }
  const companyId = await getActiveCompanyId()
  if (!companyId) throw new Error('Empresa no activa')
  return runFullWarehouseBsaleRefresh(companyId)
}

export async function getWarehouseFullSyncHealth(): Promise<WarehousePreparationSyncHealth> {
  const context = await getAuthenticatedCompanyContext()
  if (!context) return { latestRun: null, latestSuccessfulRun: null, lastSuccessAgeMinutes: null, isFresh: false }
  const { companyId } = context

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
  const runs = admin.schema('integraciones').from('bsale_sync_runs')
  const columns = 'id, status, trigger, started_at, completed_at, error_message, documents_count, document_details_count, stocks_count, metrics'
  const [latestResult, successfulResult] = await Promise.all([
    runs.select(columns).eq('company_id', companyId).eq('trigger', 'WAREHOUSE_FULL').order('started_at', { ascending: false }).limit(1).maybeSingle(),
    runs.select(columns).eq('company_id', companyId).eq('trigger', 'WAREHOUSE_FULL').eq('status', 'COMPLETED').order('completed_at', { ascending: false }).limit(1).maybeSingle(),
  ])
  if (latestResult.error || successfulResult.error) {
    throw new Error(`Error leyendo salud FULL de Bodega: ${(latestResult.error || successfulResult.error)?.message}`)
  }
  const latestSuccessfulRun = successfulResult.data as BsaleSalesSyncRunSummary | null
  const lastCompletedAt = latestSuccessfulRun?.completed_at || latestSuccessfulRun?.started_at || null
  const lastSuccessAgeMinutes = lastCompletedAt ? Math.round((Date.now() - new Date(lastCompletedAt).getTime()) / 60000) : null
  return {
    latestRun: latestResult.data as BsaleSalesSyncRunSummary | null,
    latestSuccessfulRun,
    lastSuccessAgeMinutes,
    isFresh: lastSuccessAgeMinutes !== null && lastSuccessAgeMinutes <= 1440,
  }
}
