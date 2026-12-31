import {
  CXP_PAYMENT_METHOD_OPTIONS,
  type CxpPaymentMethod,
} from './types'

export type DirectExpenseEntryStatus = 'PENDING' | 'PAID'

export const DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS: Array<{
  value: DirectExpenseEntryStatus
  label: string
  hint: string
}> = [
  {
    value: 'PENDING',
    label: 'Pendiente',
    hint: 'Registra una deuda por pagar; el vencimiento es opcional.',
  },
  {
    value: 'PAID',
    label: 'Pagado',
    hint: 'Registra gasto y pago juntos con cuenta de origen y medio de pago.',
  },
]

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const CATEGORY_CODE_RE = /^[A-Z0-9][A-Z0-9_]{0,79}$/
const ALLOWED_PAYMENT_METHODS = new Set<string>(
  CXP_PAYMENT_METHOD_OPTIONS.map(option => option.value),
)

export interface DirectExpenseEntryDraft {
  status: string
  issueDate: string
  dueDate: string
  expenseCategory: string
  concept: string
  totalAmount: string | number | null
  beneficiaryName: string
  supplierId: string
  notes: string
  confirmUnpaid: boolean
  paymentDate: string
  originAccountId: string
  paymentMethod: string
}

export interface DirectExpenseEntryValidated {
  status: DirectExpenseEntryStatus
  issueDate: string
  dueDate: string | null
  expenseCategory: string
  concept: string
  totalAmount: number
  beneficiaryName: string | null
  supplierId: string | null
  notes: string | null
  confirmUnpaid: boolean
  paymentDate: string | null
  originAccountId: string | null
  paymentMethod: CxpPaymentMethod | null
}

export type DirectExpenseEntryValidationResult =
  | { ok: true; data: DirectExpenseEntryValidated }
  | { ok: false; error: string }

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

export function formatDirectExpenseAmountDisplay(
  amount: number | null | undefined,
): string {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount)) || Number(amount) < 0) {
    return ''
  }
  return `$ ${Math.round(Number(amount)).toLocaleString('es-CL')}`
}

function parseClpAmount(raw: string | number | null): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null
  }
  if (raw === null || raw === undefined) return null
  const trimmed = String(raw).trim()
  if (!trimmed) return null
  const isFormattedClp = /^\$\s?\d{1,3}(?:\.\d{3})*$/.test(trimmed)
  if (!/^\d+$/.test(trimmed) && !isFormattedClp) return null
  const parsed = Number(trimmed.replace(/\D/g, ''))
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

export function normalizeDirectExpenseEntryStatus(
  raw: unknown,
): DirectExpenseEntryStatus | null {
  const normalized = String(raw ?? '').trim().toUpperCase()
  if (normalized === 'PENDING' || normalized === 'PENDIENTE') return 'PENDING'
  if (normalized === 'PAID' || normalized === 'PAGADO') return 'PAID'
  return null
}

export function validateDirectExpenseEntryDraft(
  draft: DirectExpenseEntryDraft,
  options: { todaySantiago: string; allowedCategories?: Iterable<string> },
): DirectExpenseEntryValidationResult {
  const status = normalizeDirectExpenseEntryStatus(draft.status)
  if (!status) {
    return {
      ok: false,
      error: 'Seleccione si el gasto queda Pendiente o Pagado.',
    }
  }

  const concept = String(draft.concept ?? '').trim()
  if (concept.length < 3 || concept.length > 500) {
    return {
      ok: false,
      error: 'La descripción del gasto debe tener entre 3 y 500 caracteres.',
    }
  }

  const expenseCategory = String(draft.expenseCategory ?? '')
    .trim()
    .toUpperCase()
  if (!CATEGORY_CODE_RE.test(expenseCategory)) {
    return { ok: false, error: 'Seleccione una categoría de gasto válida.' }
  }
  if (options.allowedCategories) {
    const allowed = new Set(
      Array.from(options.allowedCategories, category =>
        String(category).trim().toUpperCase(),
      ),
    )
    if (!allowed.has(expenseCategory)) {
      return { ok: false, error: 'Seleccione una categoría de gasto válida.' }
    }
  }

  const issueDate = String(draft.issueDate ?? '').trim()
  if (!isValidCivilDate(issueDate)) {
    return { ok: false, error: 'Ingrese una fecha de gasto válida.' }
  }

  const totalAmount = parseClpAmount(draft.totalAmount)
  if (totalAmount === null) {
    return {
      ok: false,
      error: 'Ingrese un monto en CLP válido y mayor a 0.',
    }
  }

  const beneficiaryName = String(draft.beneficiaryName ?? '').trim()
  if (beneficiaryName.length > 200) {
    return {
      ok: false,
      error: 'El nombre del beneficiario no puede superar los 200 caracteres.',
    }
  }

  const supplierId = String(draft.supplierId ?? '').trim()
  if (supplierId && !UUID_RE.test(supplierId)) {
    return {
      ok: false,
      error: 'Seleccione un proveedor válido o déjelo vacío.',
    }
  }

  const notes = String(draft.notes ?? '').trim()
  if (notes.length > 1000) {
    return {
      ok: false,
      error: 'Las observaciones no pueden exceder 1000 caracteres.',
    }
  }

  if (status === 'PENDING') {
    const dueDate = String(draft.dueDate ?? '').trim()
    if (dueDate) {
      if (!isValidCivilDate(dueDate)) {
        return { ok: false, error: 'Ingrese un vencimiento válido.' }
      }
      if (dueDate < issueDate) {
        return {
          ok: false,
          error:
            'La fecha de vencimiento no puede ser anterior a la fecha del gasto.',
        }
      }
    }
    if (!draft.confirmUnpaid) {
      return {
        ok: false,
        error:
          'Debe confirmar que el gasto se registra como una deuda pendiente de pago.',
      }
    }
    return {
      ok: true,
      data: {
        status: 'PENDING',
        issueDate,
        dueDate: dueDate || null,
        expenseCategory,
        concept,
        totalAmount,
        beneficiaryName: beneficiaryName || null,
        supplierId: supplierId || null,
        notes: notes || null,
        confirmUnpaid: true,
        paymentDate: null,
        originAccountId: null,
        paymentMethod: null,
      },
    }
  }

  const paymentDate = String(draft.paymentDate ?? '').trim()
  if (!isValidCivilDate(paymentDate)) {
    return { ok: false, error: 'Ingrese una fecha de pago válida.' }
  }
  if (paymentDate > options.todaySantiago) {
    return {
      ok: false,
      error: 'La fecha de pago no puede ser futura respecto de Chile.',
    }
  }

  const originAccountId = String(draft.originAccountId ?? '').trim()
  if (!originAccountId || !UUID_RE.test(originAccountId)) {
    return { ok: false, error: 'Seleccione una cuenta de origen.' }
  }

  const paymentMethod = String(draft.paymentMethod ?? '')
    .trim()
    .toUpperCase() as CxpPaymentMethod
  if (!ALLOWED_PAYMENT_METHODS.has(paymentMethod)) {
    return { ok: false, error: 'Seleccione un medio de pago válido.' }
  }

  return {
    ok: true,
    data: {
      status: 'PAID',
      issueDate,
      dueDate: null,
      expenseCategory,
      concept,
      totalAmount,
      beneficiaryName: beneficiaryName || null,
      supplierId: supplierId || null,
      notes: notes || null,
      confirmUnpaid: false,
      paymentDate,
      originAccountId,
      paymentMethod,
    },
  }
}

export function buildDirectExpenseEntrySignature(
  data: DirectExpenseEntryValidated,
  attachment?: {
    name: string
    size: number
    type: string
    lastModified?: number
  } | null,
): string {
  return JSON.stringify({
    status: data.status,
    issueDate: data.issueDate,
    dueDate: data.dueDate,
    expenseCategory: data.expenseCategory,
    concept: data.concept,
    totalAmount: data.totalAmount,
    beneficiaryName: data.beneficiaryName,
    supplierId: data.supplierId,
    notes: data.notes,
    confirmUnpaid: data.confirmUnpaid,
    paymentDate: data.paymentDate,
    originAccountId: data.originAccountId,
    paymentMethod: data.paymentMethod,
    attachment: attachment
      ? {
          name: attachment.name,
          size: attachment.size,
          type: attachment.type,
          lastModified: attachment.lastModified ?? null,
        }
      : null,
  })
}
