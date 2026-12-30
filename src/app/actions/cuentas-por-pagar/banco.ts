'use server'

import { getActiveCompanyId } from '@/app/actions/companies'
import { createClient } from '@/lib/supabase/server'
import type {
  BankBsaleCashDocument,
  BankBsaleCashDocumentsPage,
  BankCashDepositResult,
  BankDestinationAccount,
  BankDirectCategories,
  BankDirectCategory,
  BankDirectCategoryKind,
  BankDocumentCashToggleResult,
  BankDocumentDeposit,
  BankDocumentDepositDocument,
  BankDocumentDepositVoidResult,
  BankDirectIncome,
  BankDirectIncomeCategoryCode,
  BankDirectIncomeVoidResult,
  BankBalanceMovement,
  BankBalanceAccount,
  BankBalancesAndMovements,
  BankOpeningBalanceResult,
  BankMovementPage,
  BankOverview,
  BankReconciliationView,
  PendingBankCashPayment,
  RegisterBankCashDepositInput,
  RegisterBankDocumentDepositInput,
  CreateBankDirectIncomeInput,
  UpsertBankOpeningBalanceInput,
} from '@/modules/cuentas-por-pagar/banco-types'

const CAYLO = 'd1000000-0000-0000-0000-000000000001'
const PENDING_CONFIGURATION_MESSAGE =
  'Módulo Banco pendiente de configurar. Conecta una fuente de datos para habilitar esta sección.'
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DIRECT_INCOME_CATEGORIES = new Set<string>([
  'APORTE_CAPITAL',
  'DEVOLUCION_PROVEEDOR',
  'REEMBOLSO_SEGURO',
  'INTERES_BANCARIO',
  'PRESTAMO_DESEMBOLSO',
  'OTRO_INGRESO',
])

type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string }

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

function isValidCivilDate(value: string): boolean {
  if (!CIVIL_DATE_RE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

function extractSafeRpcError(
  error: { code?: string | null; message?: string | null },
  fallback: string,
): string {
  if (error.code === '42501') {
    return 'No tiene acceso autorizado a Banco / Conciliación.'
  }
  if (error.code === 'P0001' && error.message) return error.message
  return fallback
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function mapDepositDocument(
  row: Record<string, unknown>,
): BankDocumentDepositDocument {
  return {
    bsale_document_id: Number(row.bsale_document_id ?? 0),
    document_type: row.document_type === 'Boleta' ? 'Boleta' : 'Factura',
    folio: String(row.folio ?? ''),
    emission_date: String(row.emission_date ?? ''),
    client_name: String(row.client_name ?? 'Cliente no informado'),
    document_amount: Number(row.document_amount ?? 0),
  }
}

function mapBankDocumentDeposit(row: Record<string, unknown>): BankDocumentDeposit {
  const differenceType =
    row.difference_type === 'FALTANTE' || row.difference_type === 'SOBRANTE'
      ? row.difference_type
      : 'NONE'
  return {
    id: String(row.id ?? ''),
    company_id: row.company_id == null ? undefined : String(row.company_id),
    origin_account_id: String(row.origin_account_id ?? ''),
    origin_account_name: String(row.origin_account_name ?? 'Cuenta'),
    deposit_date: String(row.deposit_date ?? ''),
    reference_number:
      row.reference_number == null ? null : String(row.reference_number),
    expected_amount: Number(row.expected_amount ?? 0),
    authorized_expense_amount: Number(row.authorized_expense_amount ?? 0),
    authorized_expense_note:
      row.authorized_expense_note == null
        ? null
        : String(row.authorized_expense_note),
    deposited_amount: Number(row.deposited_amount ?? 0),
    difference_amount: Number(row.difference_amount ?? 0),
    difference_type: differenceType,
    difference_note:
      row.difference_note == null ? null : String(row.difference_note),
    status: row.status === 'VOIDED' ? 'VOIDED' : 'ACTIVE',
    voided_at: row.voided_at == null ? null : String(row.voided_at),
    void_reason: row.void_reason == null ? null : String(row.void_reason),
    created_at: String(row.created_at ?? ''),
    documents: Array.isArray(row.documents)
      ? (row.documents as Array<Record<string, unknown>>).map(mapDepositDocument)
      : [],
  }
}

function mapBankDirectIncome(row: Record<string, unknown>): BankDirectIncome {
  const rawCategory = String(row.category_code ?? 'OTRO_INGRESO')
  const categoryCode = DIRECT_INCOME_CATEGORIES.has(rawCategory)
    ? (rawCategory as BankDirectIncomeCategoryCode)
    : 'OTRO_INGRESO'
  return {
    id: String(row.id ?? ''),
    company_id: row.company_id == null ? undefined : String(row.company_id),
    origin_account_id: String(row.origin_account_id ?? ''),
    origin_account_name: String(row.origin_account_name ?? 'Cuenta'),
    income_date: String(row.income_date ?? ''),
    category_code: categoryCode,
    category_label: String(row.category_label ?? categoryCode),
    amount: Number(row.amount ?? 0),
    description: String(row.description ?? ''),
    reference_number:
      row.reference_number == null ? null : String(row.reference_number),
    status: row.status === 'VOIDED' ? 'VOIDED' : 'ACTIVE',
    voided_at: row.voided_at == null ? null : String(row.voided_at),
    voided_by: row.voided_by == null ? null : String(row.voided_by),
    void_reason: row.void_reason == null ? null : String(row.void_reason),
    created_by: row.created_by == null ? null : String(row.created_by),
    created_at: String(row.created_at ?? ''),
  }
}

async function verifyBankAccess() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user || (await getActiveCompanyId(user)) !== CAYLO) {
    throw new Error(
      'Seleccione Caylo y acceda con un usuario autorizado a Banco / Conciliación.',
    )
  }

  const db = supabase.schema('public')
  const { data, error } = await db.rpc('cxp_bank_access_check')
  if (error) {
    throw new Error(
      extractSafeRpcError(
        error,
        'No tiene acceso autorizado a Banco / Conciliación.',
      ),
    )
  }
  if (data !== true) {
    throw new Error(
      'No tiene acceso autorizado a Banco / Conciliación de Cuentas por Pagar.',
    )
  }
  return db
}

/**
 * Guard server-side fail-closed para acciones de Banco / Conciliación CxP.
 */
export async function canAccessBank(): Promise<boolean> {
  try {
    await verifyBankAccess()
    return true
  } catch {
    return false
  }
}

/**
 * Catálogo de categorías propias de Banco / CxP. Se mantiene operativo:
 * no depende de `comercial.financial_*` ni de Rendiciones de Guías.
 */
export async function getBankDirectCategories(): Promise<
  ActionResult<BankDirectCategories>
> {
  try {
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_direct_categories', {
      p_company_id: CAYLO,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudieron cargar las categorías de Banco.',
        ),
      }
    }
    const expenses: BankDirectCategory[] = []
    const incomes: BankDirectCategory[] = []
    for (const row of (data ?? []) as Array<{
      category_kind: BankDirectCategoryKind | null
      code: string
      label: string
    }>) {
      if (row.category_kind !== 'EXPENSE' && row.category_kind !== 'INCOME') {
        continue
      }
      const category: BankDirectCategory = {
        kind: row.category_kind,
        code: row.code,
        label: row.label,
      }
      if (row.category_kind === 'EXPENSE') expenses.push(category)
      else incomes.push(category)
    }
    return { ok: true, data: { expenses, incomes } }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudieron cargar las categorías de Banco.',
      ),
    }
  }
}

/**
 * Paso 1 Control de Efectivo: facturas y boletas emitidas en Bsale desde
 * 2026-01-01, ordenadas de mayor a menor. No usa comercial.financial_* ni
 * Rendiciones de Guías.
 */
export async function listBankBsaleDocuments(input?: {
  search?: string
  onlyCash?: boolean
  limit?: number
  offset?: number
}): Promise<ActionResult<BankBsaleCashDocumentsPage>> {
  try {
    const db = await verifyBankAccess()
    const limit = Math.min(
      Math.max(Math.trunc(Number(input?.limit ?? 50) || 50), 1),
      10000,
    )
    const offset = Math.max(Math.trunc(Number(input?.offset ?? 0) || 0), 0)
    const search = input?.search?.trim() || null
    const { data, error } = await db.rpc('cxp_bank_list_bsale_documents', {
      p_search: search,
      p_only_cash: Boolean(input?.onlyCash),
      p_limit: limit,
      p_offset: offset,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo cargar Control de Efectivo desde Bsale.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return {
        ok: false,
        error: 'No se pudo cargar Control de Efectivo desde Bsale.',
      }
    }

    const payload = data as {
      total?: number | string
      limit?: number | string
      offset?: number | string
      summary?: {
        pending_cash_count?: number | string
        pending_cash_total?: number | string
      }
      documents?: Array<Record<string, unknown>>
    }
    const documents: BankBsaleCashDocument[] = (payload.documents ?? []).map(
      row => {
        const depositStatus =
          row.deposit_status === 'PENDING' || row.deposit_status === 'DEPOSITED'
            ? row.deposit_status
            : null
        return {
          bsale_document_id: Number(row.bsale_document_id ?? 0),
          document_type_id: Number(row.document_type_id ?? 0),
          document_type: row.document_type === 'Boleta' ? 'Boleta' : 'Factura',
          folio: String(row.folio ?? ''),
          emission_date: String(row.emission_date ?? ''),
          client_name: String(row.client_name ?? 'Cliente no informado'),
          total_amount: Number(row.total_amount ?? 0),
          is_cash: row.is_cash === true,
          deposit_status: depositStatus,
          marked_at: row.marked_at == null ? null : String(row.marked_at),
        }
      },
    )

    return {
      ok: true,
      data: {
        total: Number(payload.total ?? 0),
        limit: Number(payload.limit ?? limit),
        offset: Number(payload.offset ?? offset),
        documents,
        summary: {
          pending_cash_count: Number(
            payload.summary?.pending_cash_count ?? 0,
          ),
          pending_cash_total: Number(payload.summary?.pending_cash_total ?? 0),
        },
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo cargar Control de Efectivo desde Bsale.',
      ),
    }
  }
}

export async function toggleBankDocumentCash(input: {
  bsaleDocumentId: number
  isCash: boolean
}): Promise<ActionResult<BankDocumentCashToggleResult>> {
  try {
    const bsaleDocumentId = Number(input?.bsaleDocumentId)
    if (!Number.isSafeInteger(bsaleDocumentId) || bsaleDocumentId <= 0) {
      return { ok: false, error: 'Documento Bsale inválido.' }
    }
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_toggle_document_cash', {
      p_bsale_document_id: bsaleDocumentId,
      p_is_cash: Boolean(input?.isCash),
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo actualizar Efectivo: Sí / No.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return {
        ok: false,
        error: 'No se pudo actualizar Efectivo: Sí / No.',
      }
    }
    const row = data as Record<string, unknown>
    const depositStatus =
      row.deposit_status === 'DEPOSITED' ? 'DEPOSITED' : 'PENDING'
    return {
      ok: true,
      data: {
        bsale_document_id: Number(row.bsale_document_id ?? bsaleDocumentId),
        is_cash: row.is_cash === true,
        deposit_status: depositStatus,
        marked_by: row.marked_by == null ? null : String(row.marked_by),
        marked_at: row.marked_at == null ? null : String(row.marked_at),
        updated_at: row.updated_at == null ? null : String(row.updated_at),
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error, 'No se pudo actualizar Efectivo: Sí / No.'),
    }
  }
}

export async function getBankDestinationAccounts(): Promise<
  ActionResult<BankDestinationAccount[]>
> {
  try {
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_payment_origin_accounts')
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudieron cargar las cuentas destino de Banco.',
        ),
      }
    }
    const rows = Array.isArray(data)
      ? (data as Array<Record<string, unknown>>)
      : []
    const accounts = rows
      .filter(row => {
        const kind = String(row.account_kind ?? '').trim().toUpperCase()
        const code = String(row.code ?? '').trim().toUpperCase()
        return kind !== 'CASH' && code !== 'CAJA' && row.is_active !== false
      })
      .map(row => ({
        id: String(row.id ?? ''),
        code: String(row.code ?? ''),
        name: String(row.name ?? 'Cuenta'),
        account_kind: String(row.account_kind ?? ''),
        sort_order: Number(row.sort_order ?? 0),
      }))
      .sort(
        (a, b) =>
          a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'es'),
      )
    return { ok: true, data: accounts }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudieron cargar las cuentas destino de Banco.',
      ),
    }
  }
}

export async function registerBankDocumentDeposit(
  input: RegisterBankDocumentDepositInput,
): Promise<ActionResult<BankDocumentDeposit>> {
  try {
    const originAccountId = String(input?.originAccountId ?? '').trim()
    if (!isUuid(originAccountId)) {
      return { ok: false, error: 'Cuenta destino inválida.' }
    }
    const depositDate = String(input?.depositDate ?? '').trim()
    if (!isValidCivilDate(depositDate)) {
      return { ok: false, error: 'Ingrese una fecha de depósito válida.' }
    }
    const bsaleDocumentIds = Array.isArray(input?.bsaleDocumentIds)
      ? input.bsaleDocumentIds.map(id => Number(id))
      : []
    if (bsaleDocumentIds.length === 0) {
      return {
        ok: false,
        error: 'Debe seleccionar al menos un documento Efectivo: Sí pendiente.',
      }
    }
    if (
      bsaleDocumentIds.some(
        id => !Number.isSafeInteger(id) || id <= 0,
      )
    ) {
      return { ok: false, error: 'La selección contiene documentos inválidos.' }
    }
    if (new Set(bsaleDocumentIds).size !== bsaleDocumentIds.length) {
      return { ok: false, error: 'La selección contiene documentos duplicados.' }
    }
    const authorizedExpenseAmount = Number(
      input?.authorizedExpenseAmount ?? 0,
    )
    if (
      !Number.isSafeInteger(authorizedExpenseAmount) ||
      authorizedExpenseAmount < 0
    ) {
      return {
        ok: false,
        error: 'El gasto autorizado debe ser un monto CLP entero mayor o igual a 0.',
      }
    }
    const depositedAmount = Number(input?.depositedAmount)
    if (
      !Number.isSafeInteger(depositedAmount) ||
      depositedAmount <= 0
    ) {
      return {
        ok: false,
        error: 'El monto depositado debe ser un monto CLP entero mayor a 0.',
      }
    }
    const referenceNumber = input.referenceNumber?.trim() || null
    const authorizedExpenseNote =
      input.authorizedExpenseNote?.trim() || null
    const differenceNote = input.differenceNote?.trim() || null
    if (referenceNumber && referenceNumber.length > 200) {
      return { ok: false, error: 'La referencia no puede superar 200 caracteres.' }
    }
    if (authorizedExpenseNote && authorizedExpenseNote.length > 500) {
      return {
        ok: false,
        error: 'La glosa del gasto no puede superar 500 caracteres.',
      }
    }
    if (differenceNote && differenceNote.length > 500) {
      return {
        ok: false,
        error: 'La nota de diferencia no puede superar 500 caracteres.',
      }
    }

    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_register_document_deposit', {
      p_origin_account_id: originAccountId,
      p_deposit_date: depositDate,
      p_bsale_document_ids: bsaleDocumentIds,
      p_deposited_amount: depositedAmount,
      p_reference_number: referenceNumber,
      p_authorized_expense_amount: authorizedExpenseAmount,
      p_authorized_expense_note: authorizedExpenseNote,
      p_difference_note: differenceNote,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo registrar el depósito de documentos.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return {
        ok: false,
        error: 'No se pudo registrar el depósito de documentos.',
      }
    }
    return {
      ok: true,
      data: mapBankDocumentDeposit(data as Record<string, unknown>),
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo registrar el depósito de documentos.',
      ),
    }
  }
}

export async function listBankDocumentDeposits(): Promise<
  ActionResult<BankDocumentDeposit[]>
> {
  try {
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_list_document_deposits', {
      p_limit: 100,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo cargar el historial de depósitos.',
        ),
      }
    }
    const rows = Array.isArray(data)
      ? (data as Array<Record<string, unknown>>)
      : []
    return { ok: true, data: rows.map(mapBankDocumentDeposit) }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo cargar el historial de depósitos.',
      ),
    }
  }
}

export async function voidBankDocumentDeposit(input: {
  depositId: string
  reason: string
}): Promise<ActionResult<BankDocumentDepositVoidResult>> {
  try {
    const depositId = String(input?.depositId ?? '').trim()
    if (!isUuid(depositId)) {
      return { ok: false, error: 'Depósito inválido.' }
    }
    const reason = String(input?.reason ?? '').trim()
    if (!reason) {
      return { ok: false, error: 'El motivo de anulación es obligatorio.' }
    }
    if (reason.length > 500) {
      return {
        ok: false,
        error: 'El motivo de anulación no puede superar 500 caracteres.',
      }
    }
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_void_document_deposit', {
      p_deposit_id: depositId,
      p_reason: reason,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo anular el depósito.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'No se pudo anular el depósito.' }
    }
    const row = data as Record<string, unknown>
    return {
      ok: true,
      data: {
        deposit_id: String(row.deposit_id ?? depositId),
        status: 'VOIDED',
        voided_at: String(row.voided_at ?? new Date().toISOString()),
        void_reason: String(row.void_reason ?? reason),
        released_documents_count: Number(row.released_documents_count ?? 0),
        released_document_ids: Array.isArray(row.released_document_ids)
          ? (row.released_document_ids as unknown[]).map(id => Number(id))
          : [],
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error, 'No se pudo anular el depósito.'),
    }
  }
}

export async function listBankDirectIncomes(): Promise<
  ActionResult<BankDirectIncome[]>
> {
  try {
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_list_direct_incomes', {
      p_limit: 200,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo cargar el historial de ingresos directos.',
        ),
      }
    }
    const rows = Array.isArray(data)
      ? (data as Array<Record<string, unknown>>)
      : []
    return { ok: true, data: rows.map(mapBankDirectIncome) }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo cargar el historial de ingresos directos.',
      ),
    }
  }
}

export async function createBankDirectIncome(
  input: CreateBankDirectIncomeInput,
): Promise<ActionResult<BankDirectIncome>> {
  try {
    const originAccountId = String(input?.originAccountId ?? '').trim()
    if (!isUuid(originAccountId)) {
      return { ok: false, error: 'Cuenta destino inválida.' }
    }
    const incomeDate = String(input?.incomeDate ?? '').trim()
    if (!isValidCivilDate(incomeDate)) {
      return { ok: false, error: 'Ingrese una fecha de ingreso válida.' }
    }
    const categoryCode = String(input?.categoryCode ?? '').trim().toUpperCase()
    if (!DIRECT_INCOME_CATEGORIES.has(categoryCode)) {
      return { ok: false, error: 'Seleccione una categoría de ingreso válida.' }
    }
    const amount = Number(input?.amount)
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return {
        ok: false,
        error: 'El monto del ingreso debe ser un monto CLP entero mayor a 0.',
      }
    }
    const description = String(input?.description ?? '').trim()
    if (!description) {
      return { ok: false, error: 'La glosa o descripción es obligatoria.' }
    }
    if (description.length > 500) {
      return {
        ok: false,
        error: 'La glosa o descripción no puede superar 500 caracteres.',
      }
    }
    const referenceNumber = input.referenceNumber?.trim() || null
    if (referenceNumber && referenceNumber.length > 200) {
      return { ok: false, error: 'La referencia no puede superar 200 caracteres.' }
    }

    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_create_direct_income', {
      p_origin_account_id: originAccountId,
      p_income_date: incomeDate,
      p_category_code: categoryCode,
      p_amount: amount,
      p_description: description,
      p_reference_number: referenceNumber,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo registrar el ingreso directo.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'No se pudo registrar el ingreso directo.' }
    }
    return {
      ok: true,
      data: mapBankDirectIncome(data as Record<string, unknown>),
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error, 'No se pudo registrar el ingreso directo.'),
    }
  }
}

export async function voidBankDirectIncome(input: {
  incomeId: string
  reason: string
}): Promise<ActionResult<BankDirectIncomeVoidResult>> {
  try {
    const incomeId = String(input?.incomeId ?? '').trim()
    if (!isUuid(incomeId)) {
      return { ok: false, error: 'Ingreso directo inválido.' }
    }
    const reason = String(input?.reason ?? '').trim()
    if (!reason) {
      return { ok: false, error: 'El motivo de anulación es obligatorio.' }
    }
    if (reason.length > 500) {
      return {
        ok: false,
        error: 'El motivo de anulación no puede superar 500 caracteres.',
      }
    }
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_void_direct_income', {
      p_income_id: incomeId,
      p_reason: reason,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo anular el ingreso directo.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'No se pudo anular el ingreso directo.' }
    }
    const row = data as Record<string, unknown>
    return {
      ok: true,
      data: {
        income_id: String(row.income_id ?? incomeId),
        status: 'VOIDED',
        voided_at: String(row.voided_at ?? new Date().toISOString()),
        void_reason: String(row.void_reason ?? reason),
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error, 'No se pudo anular el ingreso directo.'),
    }
  }
}

export async function getBankBalancesAndMovements(): Promise<
  ActionResult<BankBalancesAndMovements>
> {
  try {
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_get_balances_and_movements')
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudieron cargar los saldos y movimientos de Banco.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return {
        ok: false,
        error: 'No se pudieron cargar los saldos y movimientos de Banco.',
      }
    }
    const payload = data as Record<string, unknown>
    const accounts: BankBalanceAccount[] = Array.isArray(payload.accounts)
      ? (payload.accounts as Array<Record<string, unknown>>).map(row => ({
          origin_account_id: String(row.origin_account_id ?? ''),
          account_name: String(row.account_name ?? 'Cuenta'),
          opening_configured: row.opening_configured === true,
          opening_date:
            row.opening_date == null ? null : String(row.opening_date),
          opening_balance: Number(row.opening_balance ?? 0),
          total_inflows: Number(row.total_inflows ?? 0),
          total_outflows: Number(row.total_outflows ?? 0),
          current_balance: Number(row.current_balance ?? 0),
        }))
      : []
    const consolidated = (payload.consolidated ?? {}) as Record<string, unknown>
    const sinTipo = (payload.sin_tipo ?? {}) as Record<string, unknown>
    const movements: BankBalanceMovement[] = Array.isArray(payload.movements)
      ? (payload.movements as Array<Record<string, unknown>>).map(row => {
          const source = String(row.source_type ?? 'BSALE')
          const sourceType: BankBalanceMovement['source_type'] =
            source === 'CASH_DEPOSIT' ||
            source === 'DIRECT_INCOME' ||
            source === 'CXP_PAYMENT'
              ? source
              : 'BSALE'
          return {
            id: String(row.id ?? ''),
            movement_date: String(row.movement_date ?? ''),
            origin_account_id: String(row.origin_account_id ?? ''),
            account_name: String(row.account_name ?? 'Cuenta'),
            direction: row.direction === 'OUT' ? 'OUT' : 'IN',
            source_type: sourceType,
            description: String(row.description ?? ''),
            reference: row.reference == null ? null : String(row.reference),
            amount: Number(row.amount ?? 0),
          }
        })
      : []
    return {
      ok: true,
      data: {
        generated_at: String(payload.generated_at ?? new Date().toISOString()),
        accounts,
        consolidated: {
          total_inflows: Number(consolidated.total_inflows ?? 0),
          total_outflows: Number(consolidated.total_outflows ?? 0),
          current_balance: Number(consolidated.current_balance ?? 0),
        },
        sin_tipo: {
          count: Number(sinTipo.count ?? 0),
          amount: Number(sinTipo.amount ?? 0),
        },
        movements,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudieron cargar los saldos y movimientos de Banco.',
      ),
    }
  }
}

export async function upsertBankOpeningBalance(
  input: UpsertBankOpeningBalanceInput,
): Promise<ActionResult<BankOpeningBalanceResult>> {
  try {
    const originAccountId = String(input?.originAccountId ?? '').trim()
    if (!isUuid(originAccountId)) {
      return { ok: false, error: 'Cuenta bancaria inválida.' }
    }
    const openingDate = String(input?.openingDate ?? '').trim()
    if (!isValidCivilDate(openingDate)) {
      return { ok: false, error: 'Ingrese una fecha de corte válida.' }
    }
    const openingBalance = Number(input?.openingBalance)
    if (!Number.isSafeInteger(openingBalance)) {
      return {
        ok: false,
        error: 'El saldo inicial debe ser un monto CLP entero.',
      }
    }
    const notes = input?.notes?.trim() || null
    if (notes && notes.length > 500) {
      return { ok: false, error: 'La nota no puede superar 500 caracteres.' }
    }
    const db = await verifyBankAccess()
    const { data, error } = await db.rpc('cxp_bank_upsert_opening_balance', {
      p_origin_account_id: originAccountId,
      p_opening_date: openingDate,
      p_opening_balance: openingBalance,
      p_notes: notes,
    })
    if (error) {
      return {
        ok: false,
        error: extractSafeRpcError(
          error,
          'No se pudo guardar el saldo inicial.',
        ),
      }
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'No se pudo guardar el saldo inicial.' }
    }
    const row = data as Record<string, unknown>
    return {
      ok: true,
      data: {
        origin_account_id: String(row.origin_account_id ?? originAccountId),
        origin_account_name: String(row.origin_account_name ?? 'Cuenta'),
        opening_date: String(row.opening_date ?? openingDate),
        opening_balance: Number(row.opening_balance ?? openingBalance),
        notes: row.notes == null ? null : String(row.notes),
        updated_at: String(row.updated_at ?? new Date().toISOString()),
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error, 'No se pudo guardar el saldo inicial.'),
    }
  }
}

/**
 * Corte 2 desconectado de `comercial.financial_*` y Rendiciones de Guías.
 * Devuelve contrato vacío hasta reconstruir las fuentes de datos de Banco.
 */
export async function getBankOverview(): Promise<ActionResult<BankOverview>> {
  try {
    await verifyBankAccess()
    return {
      ok: true,
      data: {
        company_id: CAYLO,
        generated_at: new Date().toISOString(),
        accounts: [],
        consolidated: {
          accounts_count: 0,
          balance: 0,
          total_credits: 0,
          total_debits: 0,
          movement_count: 0,
        },
        bsale_income: {
          valid_count: 0,
          valid_amount: 0,
          bank_count: 0,
          bank_amount: 0,
          cash_count: 0,
          cash_amount: 0,
          unknown_count: 0,
          unknown_amount: 0,
          sin_tipo: { count: 0, amount: 0 },
        },
        sin_tipo: { count: 0, amount: 0 },
        configuration_status: 'PENDING_CONFIGURATION',
        configuration_message: PENDING_CONFIGURATION_MESSAGE,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo verificar el acceso a Banco / Conciliación.',
      ),
    }
  }
}

export async function getBankMovements(input?: {
  bankAccountId?: string | null
  limit?: number
  offset?: number
}): Promise<ActionResult<BankMovementPage>> {
  try {
    await verifyBankAccess()
    const limit = Math.min(
      Math.max(Math.trunc(Number(input?.limit ?? 100) || 100), 1),
      500,
    )
    const offset = Math.max(Math.trunc(Number(input?.offset ?? 0) || 0), 0)
    return {
      ok: true,
      data: {
        total: 0,
        limit,
        offset,
        rows: [],
        configuration_status: 'PENDING_CONFIGURATION',
        configuration_message: PENDING_CONFIGURATION_MESSAGE,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo verificar el acceso a movimientos bancarios.',
      ),
    }
  }
}

export async function getPendingBankCashPayments(): Promise<
  ActionResult<PendingBankCashPayment[]>
> {
  try {
    await verifyBankAccess()
    return { ok: true, data: [] }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo verificar el acceso a efectivo pendiente de depósito.',
      ),
    }
  }
}

export async function getBankReconciliationView(): Promise<
  ActionResult<BankReconciliationView>
> {
  try {
    await verifyBankAccess()
    return {
      ok: true,
      data: {
        company_id: CAYLO,
        generated_at: new Date().toISOString(),
        accounts: [],
        configuration_status: 'PENDING_CONFIGURATION',
        configuration_message: PENDING_CONFIGURATION_MESSAGE,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo verificar el acceso a conciliación bancaria.',
      ),
    }
  }
}

export async function registerBankCashDeposit(
  input: RegisterBankCashDepositInput,
): Promise<ActionResult<BankCashDepositResult>> {
  try {
    await verifyBankAccess()
    void input
    return {
      ok: false,
      error:
        'Módulo Banco pendiente de configurar: el registro de depósitos de efectivo aún no está habilitado.',
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(
        error,
        'No se pudo verificar el acceso a registro de depósitos.',
      ),
    }
  }
}
