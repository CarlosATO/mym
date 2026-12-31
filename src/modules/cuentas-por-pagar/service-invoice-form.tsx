'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Paperclip,
  Plus,
  ReceiptText,
  ShoppingBasket,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  createDirectExpense,
  createDirectExpenseCategory,
  createDirectExpensesBatch,
  getCxpPaymentOriginAccounts,
  getDirectExpenseCategories,
  getServiceSuppliers,
} from '@/app/actions/cuentas-por-pagar'
import { LocalCombobox, type ComboboxOption } from '@/components/ui/local-combobox'
import { formatCivilDate, todayInSantiago } from '@/lib/datetime'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import {
  DEFAULT_DIRECT_EXPENSE_CATEGORY_OPTIONS,
  DIRECT_EXPENSE_CATEGORY_LABELS,
  type DirectExpenseCategoryOption,
} from './direct-expense-utils'
import {
  DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS,
  buildDirectExpenseEntrySignature,
  formatDirectExpenseAmountDisplay,
  validateDirectExpenseEntryDraft,
  type DirectExpenseEntryStatus,
  type DirectExpenseEntryValidated,
} from './direct-expense-entry-model'
import {
  DirectExpenseCategoryCombobox,
  type CreateDirectExpenseCategoryResult,
} from './direct-expense-category-combobox'
import {
  resolveOperationIdForAttempt,
  type OperationAttemptTracker,
} from './financial-detail-model'
import { ClpAmountInput } from './payment-schedule-modals'
import {
  CXP_PAYMENT_METHOD_OPTIONS,
  type CxpPaymentMethod,
  type PaymentOriginAccount,
  type ServiceSupplierOption,
} from './types'

type DirectExpenseSuccessData = Extract<
  Awaited<ReturnType<typeof createDirectExpense>>,
  { ok: true }
>['data']

interface DirectExpenseBasketItem {
  operationId: string
  status: DirectExpenseEntryStatus
  issueDate: string
  dueDate: string | null
  expenseCategory: string
  categoryLabel: string
  concept: string
  totalAmount: number
  beneficiaryName: string | null
  supplierId: string | null
  notes: string | null
  confirmUnpaid: boolean
  paymentDate: string | null
  originAccountId: string | null
  originAccountName: string | null
  paymentMethod: CxpPaymentMethod | null
  paymentMethodLabel: string | null
  attachment: File | null
  error?: string | null
}

function createAttemptUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function buildSingleDirectExpenseFormData(
  operationId: string,
  validated: DirectExpenseEntryValidated,
  attachment: File | null,
): FormData {
  const formData = new FormData()
  formData.set('operationId', operationId)
  formData.set('status', validated.status)
  formData.set('concept', validated.concept)
  formData.set('expenseCategory', validated.expenseCategory)
  formData.set('issueDate', validated.issueDate)
  formData.set('totalAmount', String(validated.totalAmount))
  if (validated.dueDate) formData.set('dueDate', validated.dueDate)
  if (validated.beneficiaryName) {
    formData.set('beneficiaryName', validated.beneficiaryName)
  }
  if (validated.supplierId) formData.set('supplierId', validated.supplierId)
  if (validated.notes) formData.set('notes', validated.notes)
  formData.set(
    'confirmUnpaid',
    validated.status === 'PENDING' ? 'true' : 'false',
  )
  if (validated.status === 'PAID') {
    formData.set('paymentDate', validated.paymentDate ?? '')
    formData.set('originAccountId', validated.originAccountId ?? '')
    formData.set('paymentMethod', validated.paymentMethod ?? '')
  }
  if (attachment) formData.set('attachment', attachment)
  return formData
}

export function DirectExpenseEntryForm({
  variant = 'page',
  onSuccess,
  onCancel,
}: {
  variant?: 'page' | 'modal'
  onSuccess?: (data: DirectExpenseSuccessData) => void
  onCancel?: () => void
}) {
  const router = useRouter()
  const todaySantiago = todayInSantiago()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const conceptInputRef = useRef<HTMLInputElement>(null)
  const attemptRef = useRef<OperationAttemptTracker | null>(null)

  const [status, setStatus] = useState<DirectExpenseEntryStatus>('PENDING')
  const [issueDate, setIssueDate] = useState(todaySantiago)
  const [dueDate, setDueDate] = useState('')
  const [expenseCategory, setExpenseCategory] = useState('OTROS')
  const [concept, setConcept] = useState('')
  const [totalAmount, setTotalAmount] = useState<number | null>(null)
  const [beneficiaryName, setBeneficiaryName] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [notes, setNotes] = useState('')
  const [confirmUnpaid, setConfirmUnpaid] = useState(false)
  const [paymentDate, setPaymentDate] = useState(todaySantiago)
  const [originAccountId, setOriginAccountId] = useState('')
  const [paymentMethod, setPaymentMethod] =
    useState<CxpPaymentMethod>('TRANSFER')
  const [attachment, setAttachment] = useState<File | null>(null)
  const [optionalOpen, setOptionalOpen] = useState(false)

  const [categories, setCategories] = useState<DirectExpenseCategoryOption[]>(
    DEFAULT_DIRECT_EXPENSE_CATEGORY_OPTIONS,
  )
  const [categoriesError, setCategoriesError] = useState<string | null>(null)
  const [suppliers, setSuppliers] = useState<ServiceSupplierOption[]>([])
  const [loadingSuppliers, setLoadingSuppliers] = useState(false)
  const [supplierLoadError, setSupplierLoadError] = useState<string | null>(null)
  const [accounts, setAccounts] = useState<PaymentOriginAccount[]>([])
  const [loadingAccounts, setLoadingAccounts] = useState(false)
  const [accountsLoaded, setAccountsLoaded] = useState(false)
  const [accountsError, setAccountsError] = useState<string | null>(null)

  const [basket, setBasket] = useState<DirectExpenseBasketItem[]>([])
  const [batchSubmitting, setBatchSubmitting] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [batchSuccess, setBatchSuccess] = useState<string | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const isBusy = submitting || batchSubmitting

  useEffect(() => {
    let active = true
    getDirectExpenseCategories()
      .then(result => {
        if (!active) return
        if (result.ok) {
          if (result.categories.length > 0) {
            setCategories(result.categories)
            setExpenseCategory(prev =>
              result.categories.some(category => category.code === prev)
                ? prev
                : result.categories[0].code,
            )
          }
          setCategoriesError(null)
        } else {
          setCategoriesError(result.error)
        }
      })
      .catch(() => {
        if (active) {
          setCategoriesError(
            'No se pudieron cargar las categorías dinámicas; se usa la lista base.',
          )
        }
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    let active = true
    Promise.resolve()
      .then(() => {
        if (active) setLoadingSuppliers(true)
        return getServiceSuppliers()
      })
      .then(list => {
        if (active) setSuppliers(list)
      })
      .catch(() => {
        if (active) {
          setSupplierLoadError(
            'No se pudo cargar el catálogo de proveedores. Puede registrar el gasto indicando un beneficiario.',
          )
        }
      })
      .finally(() => {
        if (active) setLoadingSuppliers(false)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (status !== 'PAID' || accountsLoaded) return
    let active = true
    Promise.resolve()
      .then(() => {
        if (!active) return null
        setLoadingAccounts(true)
        setAccountsError(null)
        return getCxpPaymentOriginAccounts()
      })
      .then(res => {
        if (!active || !res) return
        if (res.ok) {
          setAccounts(res.accounts)
          setOriginAccountId(prev => prev || res.accounts[0]?.id || '')
        } else {
          setAccountsError(res.error)
        }
      })
      .catch(() => {
        if (active) {
          setAccountsError('No se pudieron cargar las cuentas de origen.')
        }
      })
      .finally(() => {
        if (active) {
          setLoadingAccounts(false)
          setAccountsLoaded(true)
        }
      })
    return () => {
      active = false
    }
  }, [status, accountsLoaded])

  const categoryCodes = useMemo(
    () => categories.map(category => category.code),
    [categories],
  )

  const supplierOptions = useMemo<ComboboxOption[]>(
    () =>
      suppliers.map(supplier => ({
        value: supplier.id,
        label:
          supplier.business_name ||
          supplier.fantasy_name ||
          'Proveedor sin nombre',
        searchText: `${supplier.business_name ?? ''} ${supplier.fantasy_name ?? ''}`,
      })),
    [suppliers],
  )

  const draft = useMemo(
    () => ({
      status,
      issueDate,
      dueDate,
      expenseCategory,
      concept,
      totalAmount,
      beneficiaryName,
      supplierId,
      notes,
      confirmUnpaid,
      paymentDate,
      originAccountId,
      paymentMethod,
    }),
    [
      status,
      issueDate,
      dueDate,
      expenseCategory,
      concept,
      totalAmount,
      beneficiaryName,
      supplierId,
      notes,
      confirmUnpaid,
      paymentDate,
      originAccountId,
      paymentMethod,
    ],
  )

  const validation = useMemo(
    () =>
      validateDirectExpenseEntryDraft(draft, {
        todaySantiago,
        allowedCategories: categoryCodes,
      }),
    [draft, todaySantiago, categoryCodes],
  )
  const canSubmit =
    validation.ok &&
    !isBusy &&
    !(status === 'PAID' && loadingAccounts)
  const amountDisplay = formatDirectExpenseAmountDisplay(totalAmount)
  const basketTotal = useMemo(
    () => basket.reduce((sum, item) => sum + item.totalAmount, 0),
    [basket],
  )
  const basketTotalDisplay = formatDirectExpenseAmountDisplay(basketTotal) || '$ 0'

  function resetForm() {
    const today = todayInSantiago()
    const defaultCategory = categories.some(category => category.code === 'OTROS')
      ? 'OTROS'
      : categories[0]?.code ?? 'OTROS'
    setStatus('PENDING')
    setIssueDate(today)
    setDueDate('')
    setExpenseCategory(defaultCategory)
    setConcept('')
    setTotalAmount(null)
    setBeneficiaryName('')
    setSupplierId('')
    setNotes('')
    setConfirmUnpaid(false)
    setPaymentDate(today)
    setOriginAccountId(accounts[0]?.id ?? '')
    setPaymentMethod('TRANSFER')
    setAttachment(null)
    setOptionalOpen(false)
    setSubmitError(null)
    setBatchError(null)
    attemptRef.current = null
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function clearAfterBasketAdd() {
    setConcept('')
    setTotalAmount(null)
    setBeneficiaryName('')
    setSupplierId('')
    setNotes('')
    setAttachment(null)
    setOptionalOpen(false)
    setSubmitError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
    requestAnimationFrame(() => {
      conceptInputRef.current?.focus()
    })
  }

  function handleSelectStatus(nextStatus: DirectExpenseEntryStatus) {
    setStatus(nextStatus)
    setSubmitError(null)
    if (nextStatus === 'PENDING') {
      setConfirmUnpaid(false)
    }
  }

  async function handleCreateCategory(
    label: string,
  ): Promise<CreateDirectExpenseCategoryResult> {
    const result = await createDirectExpenseCategory({ label })
    if (!result.ok) return result

    setCategories(prev => {
      const exists = prev.some(category => category.code === result.category.code)
      const next = exists
        ? prev.map(category =>
            category.code === result.category.code ? result.category : category,
          )
        : [...prev, result.category]
      return next.sort((a, b) => a.label.localeCompare(b.label, 'es'))
    })
    setCategoriesError(null)
    if (result.created) {
      toast.success(
        `Categoría "${result.category.label}" creada y seleccionada.`,
      )
    }
    return result
  }

  function buildBasketItem(
    validated: DirectExpenseEntryValidated,
  ): DirectExpenseBasketItem {
    const categoryLabel =
      categories.find(category => category.code === validated.expenseCategory)
        ?.label ??
      DIRECT_EXPENSE_CATEGORY_LABELS[validated.expenseCategory] ??
      validated.expenseCategory
    const accountName = validated.originAccountId
      ? accounts.find(account => account.id === validated.originAccountId)?.name ??
        null
      : null
    const methodLabel = validated.paymentMethod
      ? CXP_PAYMENT_METHOD_OPTIONS.find(
          option => option.value === validated.paymentMethod,
        )?.label ?? validated.paymentMethod
      : null

    return {
      operationId: createAttemptUuid(),
      status: validated.status,
      issueDate: validated.issueDate,
      dueDate: validated.dueDate,
      expenseCategory: validated.expenseCategory,
      categoryLabel,
      concept: validated.concept,
      totalAmount: validated.totalAmount,
      beneficiaryName: validated.beneficiaryName,
      supplierId: validated.supplierId,
      notes: validated.notes,
      confirmUnpaid: validated.confirmUnpaid,
      paymentDate: validated.paymentDate,
      originAccountId: validated.originAccountId,
      originAccountName: accountName,
      paymentMethod: validated.paymentMethod,
      paymentMethodLabel: methodLabel,
      attachment,
    }
  }

  function handleAddToBasket(event: React.FormEvent) {
    event.preventDefault()
    if (isBusy) return
    setSubmitError(null)

    const currentValidation = validateDirectExpenseEntryDraft(draft, {
      todaySantiago: todayInSantiago(),
      allowedCategories: categoryCodes,
    })
    if (!currentValidation.ok) {
      setSubmitError(currentValidation.error)
      return
    }

    setBasket(prev => [...prev, buildBasketItem(currentValidation.data)])
    setBatchError(null)
    setBatchSuccess(null)
    clearAfterBasketAdd()
  }

  async function submitSingleExpense() {
    if (isBusy) return
    setSubmitError(null)

    const currentValidation = validateDirectExpenseEntryDraft(draft, {
      todaySantiago: todayInSantiago(),
      allowedCategories: categoryCodes,
    })
    if (!currentValidation.ok) {
      setSubmitError(currentValidation.error)
      return
    }
    const validated = currentValidation.data
    const signature = buildDirectExpenseEntrySignature(
      validated,
      attachment
        ? {
            name: attachment.name,
            size: attachment.size,
            type: attachment.type,
            lastModified: attachment.lastModified,
          }
        : null,
    )
    const tracker = resolveOperationIdForAttempt(
      attemptRef.current,
      signature,
      createAttemptUuid,
    )
    attemptRef.current = tracker

    setSubmitting(true)
    try {
      const result = await createDirectExpense(
        buildSingleDirectExpenseFormData(
          tracker.operationId,
          validated,
          attachment,
        ),
      )
      if (!result.ok) {
        setSubmitError(result.error)
        return
      }

      attemptRef.current = null
      const isPaidResult = result.data.status === 'PAID'
      const message = result.data.idempotentReplay
        ? isPaidResult
          ? 'Gasto y pago ya estaban registrados (confirmación idempotente).'
          : 'Gasto pendiente ya estaba registrado (confirmación idempotente).'
        : isPaidResult
          ? 'Gasto y pago registrados correctamente.'
          : 'Gasto pendiente registrado en Cuentas por Pagar.'
      toast.success(message)
      resetForm()

      if (variant === 'page') {
        router.push('/dashboard/cuentas-por-pagar')
      } else {
        onSuccess?.(result.data)
      }
    } catch (error) {
      setSubmitError(
        error instanceof Error
          ? error.message
          : 'No se pudo registrar el gasto directo. Puede reintentar sin riesgo de duplicar.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  async function handleSubmitBasket() {
    if (isBusy || basket.length === 0) return
    setBatchSubmitting(true)
    setBatchError(null)
    setBatchSuccess(null)
    setSubmitError(null)

    const pendingItems = basket.map(item => ({ ...item, error: null }))
    setBasket(pendingItems)

    try {
      const formData = new FormData()
      formData.set(
        'items',
        JSON.stringify(
          pendingItems.map(item => ({
            operationId: item.operationId,
            status: item.status,
            issueDate: item.issueDate,
            dueDate: item.dueDate,
            expenseCategory: item.expenseCategory,
            concept: item.concept,
            totalAmount: item.totalAmount,
            beneficiaryName: item.beneficiaryName,
            supplierId: item.supplierId,
            notes: item.notes,
            confirmUnpaid: item.confirmUnpaid,
            paymentDate: item.paymentDate,
            originAccountId: item.originAccountId,
            paymentMethod: item.paymentMethod,
          })),
        ),
      )
      for (const item of pendingItems) {
        if (item.attachment) {
          formData.set(`attachment:${item.operationId}`, item.attachment)
        }
      }

      const response = await createDirectExpensesBatch(formData)
      if (!response.ok) {
        setBatchError(response.error)
        return
      }

      const resultsByOperationId = new Map(
        response.results.map(entry => [entry.operationId, entry.result]),
      )
      const failed: DirectExpenseBasketItem[] = []
      let successCount = 0
      let successTotal = 0
      for (const item of pendingItems) {
        const result = resultsByOperationId.get(item.operationId)
        if (result?.ok) {
          successCount += 1
          successTotal += item.totalAmount
        } else {
          failed.push({
            ...item,
            error:
              result && !result.ok
                ? result.error
                : 'No se pudo registrar este gasto.',
          })
        }
      }

      if (failed.length === 0) {
        const message = `Se registraron ${successCount} ${
          successCount === 1 ? 'gasto' : 'gastos'
        } por ${formatDirectExpenseAmountDisplay(successTotal)}.`
        setBasket([])
        setBatchSuccess(message)
        toast.success(message)
        resetForm()
      } else {
        setBasket(failed)
        if (successCount > 0) {
          toast.success(
            `${successCount} ${
              successCount === 1 ? 'gasto registrado' : 'gastos registrados'
            } correctamente.`,
          )
        }
        setBatchError(
          successCount > 0
            ? `Se registraron ${successCount} gastos. Quedaron ${failed.length} en la canasta con error; revise y reintente.`
            : `No se pudieron registrar ${failed.length} ${
                failed.length === 1 ? 'gasto' : 'gastos'
              }. Revise el detalle en la canasta y reintente.`,
        )
      }
    } catch (error) {
      setBatchError(
        error instanceof Error
          ? error.message
          : 'No se pudo registrar la canasta. Puede reintentar sin riesgo de duplicar.',
      )
    } finally {
      setBatchSubmitting(false)
    }
  }

  function handleRemoveBasketItem(operationId: string) {
    setBasket(prev => prev.filter(item => item.operationId !== operationId))
    setBatchError(null)
  }

  function handleClearBasket() {
    if (isBusy) return
    setBasket([])
    setBatchError(null)
    setBatchSuccess(null)
  }

  const isPaid = status === 'PAID'
  const hasOptionalData = Boolean(
    beneficiaryName.trim() || supplierId || notes.trim() || attachment,
  )

  return (
    <div className="w-full space-y-3">
      {variant === 'page' && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border pb-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <h1 className="text-[14px] font-semibold tracking-tight text-theme-text">
              Ingreso de gastos
            </h1>
            <span className="text-[11px] text-theme-text-muted">
              Gastos directos · Caylo
            </span>
          </div>
          <Link
            href="/dashboard/cuentas-por-pagar"
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-theme-border bg-theme-surface px-2.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-hover"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Volver a bandeja
          </Link>
        </header>
      )}

      <form
        onSubmit={handleAddToBasket}
        className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_310px]"
      >
        <section className="overflow-hidden rounded-lg border border-theme-border bg-theme-surface">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border bg-theme-surface-hover/40 px-3.5 py-2">
            <h2 className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
              <ReceiptText className="h-3.5 w-3.5" />
              Datos del gasto
            </h2>
          </div>

          <div className="space-y-3.5 p-3.5">
            <div className="space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                Qué es el gasto
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(180px,220px)_140px] xl:grid-cols-[minmax(0,1fr)_minmax(200px,230px)_150px]">
                <div className="min-w-0">
                  <label
                    htmlFor="cxp-gd-concept"
                    className="mb-1 block text-[11px] font-semibold text-theme-text"
                  >
                    Descripción <span className="text-red-500">*</span>
                  </label>
                  <input
                    ref={conceptInputRef}
                    id="cxp-gd-concept"
                    type="text"
                    required
                    maxLength={500}
                    disabled={isBusy}
                    value={concept}
                    onChange={e => {
                      setConcept(e.target.value)
                      setSubmitError(null)
                    }}
                    placeholder="Ej. Arriendo bodega diciembre, flete, mantención..."
                    className={`${erpInputClass} h-9 w-full px-3 text-xs`}
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="cxp-gd-category"
                    className="mb-1 block text-[11px] font-semibold text-theme-text"
                  >
                    Categoría <span className="text-red-500">*</span>
                  </label>
                  <DirectExpenseCategoryCombobox
                    id="cxp-gd-category"
                    value={expenseCategory}
                    categories={categories}
                    onChange={code => {
                      setExpenseCategory(code)
                      setSubmitError(null)
                    }}
                    onCreate={handleCreateCategory}
                    disabled={isBusy}
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="cxp-gd-amount"
                    className="mb-1 block text-[11px] font-semibold text-theme-text"
                  >
                    Monto CLP <span className="text-red-500">*</span>
                  </label>
                  <ClpAmountInput
                    id="cxp-gd-amount"
                    value={totalAmount}
                    onChangeValue={next => {
                      setTotalAmount(next)
                      setSubmitError(null)
                    }}
                    placeholder="$ 0"
                    disabled={isBusy}
                    formatValue={formatDirectExpenseAmountDisplay}
                    className={`${erpInputClass} h-9 w-full px-3 text-right text-xs font-semibold tabular-nums`}
                  />
                </div>
              </div>
              {categoriesError && (
                <p className="text-[10.5px] text-red-600 dark:text-red-400">
                  {categoriesError}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                Cuándo y cómo se paga
              </p>
              <div
                className={
                  isPaid
                    ? 'grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-[132px_145px_145px_minmax(0,1.15fr)_minmax(0,1fr)]'
                    : 'grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-[132px_155px_175px_minmax(0,1fr)]'
                }
              >
                <div className="min-w-0">
                  <span className="mb-1 block text-[11px] font-semibold text-theme-text">
                    Estado <span className="text-red-500">*</span>
                  </span>
                  <div
                    role="group"
                    aria-label="Pendiente o Pagado"
                    className="inline-flex h-9 w-full rounded-lg border border-theme-border bg-theme-bg p-0.5 text-[11px] font-semibold"
                  >
                    {DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS.map(option => {
                      const active = status === option.value
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={active}
                          disabled={isBusy}
                          onClick={() => handleSelectStatus(option.value)}
                          title={option.hint}
                          className={`h-full flex-1 rounded-md px-2 transition-colors ${
                            active
                              ? 'bg-theme-text text-theme-surface shadow-2xs'
                              : 'text-theme-text-muted hover:text-theme-text'
                          }`}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="cxp-gd-issue-date"
                    className="mb-1 block text-[11px] font-semibold text-theme-text"
                  >
                    Fecha gasto <span className="text-red-500">*</span>
                  </label>
                  <input
                    id="cxp-gd-issue-date"
                    type="date"
                    required
                    disabled={isBusy}
                    value={issueDate}
                    onChange={e => {
                      setIssueDate(e.target.value)
                      setSubmitError(null)
                    }}
                    className={`${erpInputClass} h-9 w-full px-3 text-xs`}
                  />
                </div>

                {isPaid ? (
                  <>
                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-payment-date"
                        className="mb-1 block text-[11px] font-semibold text-theme-text"
                      >
                        Fecha de pago <span className="text-red-500">*</span>
                      </label>
                      <input
                        id="cxp-gd-payment-date"
                        type="date"
                        required
                        max={todaySantiago}
                        disabled={isBusy}
                        value={paymentDate}
                        onChange={e => {
                          setPaymentDate(e.target.value)
                          setSubmitError(null)
                        }}
                        className={`${erpInputClass} h-9 w-full px-3 text-xs`}
                      />
                    </div>

                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-origin-account"
                        className="mb-1 block text-[11px] font-semibold text-theme-text"
                      >
                        Cuenta de origen <span className="text-red-500">*</span>
                      </label>
                      <select
                        id="cxp-gd-origin-account"
                        required
                        disabled={isBusy || loadingAccounts}
                        value={originAccountId}
                        onChange={e => {
                          setOriginAccountId(e.target.value)
                          setSubmitError(null)
                        }}
                        className={`${erpSelectClass} h-9 w-full px-3 text-xs`}
                      >
                        {accounts.length === 0 && (
                          <option value="">
                            {loadingAccounts
                              ? 'Cargando cuentas…'
                              : 'Sin cuentas activas'}
                          </option>
                        )}
                        {accounts.map(account => (
                          <option key={account.id} value={account.id}>
                            {account.name}
                          </option>
                        ))}
                      </select>
                      {accountsError && (
                        <p className="mt-0.5 text-[10.5px] text-red-600 dark:text-red-400">
                          {accountsError}
                        </p>
                      )}
                    </div>

                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-payment-method"
                        className="mb-1 block text-[11px] font-semibold text-theme-text"
                      >
                        Medio de pago <span className="text-red-500">*</span>
                      </label>
                      <select
                        id="cxp-gd-payment-method"
                        required
                        disabled={isBusy}
                        value={paymentMethod}
                        onChange={e => {
                          setPaymentMethod(e.target.value as CxpPaymentMethod)
                          setSubmitError(null)
                        }}
                        className={`${erpSelectClass} h-9 w-full px-3 text-xs`}
                      >
                        {CXP_PAYMENT_METHOD_OPTIONS.map(option => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-due-date"
                        className="mb-1 block text-[11px] font-semibold text-theme-text"
                      >
                        Vencimiento{' '}
                        <span className="font-normal text-theme-text-muted">
                          (opcional)
                        </span>
                      </label>
                      <input
                        id="cxp-gd-due-date"
                        type="date"
                        min={issueDate}
                        disabled={isBusy}
                        value={dueDate}
                        onChange={e => {
                          setDueDate(e.target.value)
                          setSubmitError(null)
                        }}
                        className={`${erpInputClass} h-9 w-full px-3 text-xs`}
                      />
                    </div>

                    <div className="min-w-0">
                      <span className="mb-1 hidden text-[11px] font-semibold text-theme-text xl:block">
                        &nbsp;
                      </span>
                      <label className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg border border-theme-border bg-theme-bg/40 px-2.5 py-1.5 text-[11px] leading-snug text-theme-text">
                        <input
                          type="checkbox"
                          checked={confirmUnpaid}
                          onChange={e => {
                            setConfirmUnpaid(e.target.checked)
                            setSubmitError(null)
                          }}
                          disabled={isBusy}
                          className="h-3.5 w-3.5 shrink-0 rounded border-theme-border"
                        />
                        <span>
                          Confirmo que este gasto se registra como una deuda
                          pendiente de pago.
                        </span>
                      </label>
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="rounded-lg border border-theme-border bg-theme-bg/25">
              <button
                type="button"
                aria-expanded={optionalOpen}
                aria-controls="cxp-gd-optional-fields"
                disabled={isBusy}
                onClick={() => setOptionalOpen(prev => !prev)}
                className="flex h-9 w-full items-center justify-between gap-2 px-3 text-left text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover/60 disabled:opacity-50"
              >
                <span className="flex items-center gap-2">
                  Datos opcionales
                  {hasOptionalData && (
                    <span className="inline-flex items-center rounded border border-theme-border bg-theme-surface px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
                      Con datos
                    </span>
                  )}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 text-theme-text-muted transition-transform ${
                    optionalOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {optionalOpen && (
                <div
                  id="cxp-gd-optional-fields"
                  className="space-y-3 border-t border-theme-border px-3 py-3"
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-beneficiary"
                        className="mb-1 block text-[11px] font-semibold text-theme-text"
                      >
                        Beneficiario
                      </label>
                      <input
                        id="cxp-gd-beneficiary"
                        type="text"
                        maxLength={200}
                        disabled={isBusy}
                        value={beneficiaryName}
                        onChange={e => {
                          setBeneficiaryName(e.target.value)
                          setSubmitError(null)
                        }}
                        placeholder="Ej. Juan Pérez, pensión particular"
                        className={`${erpInputClass} h-9 w-full px-3 text-xs`}
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="mb-1 block text-[11px] font-semibold text-theme-text">
                        Proveedor
                      </label>
                      <LocalCombobox
                        value={supplierId}
                        onChange={nextId => {
                          setSupplierId(nextId)
                          setSubmitError(null)
                        }}
                        options={supplierOptions}
                        placeholder={
                          loadingSuppliers
                            ? 'Cargando proveedores…'
                            : 'Buscar proveedor del catálogo…'
                        }
                        emptyText="Sin proveedores coincidentes"
                        clearable
                        disabled={isBusy || loadingSuppliers}
                        className={`${erpInputClass} h-9 w-full px-3 pr-8 text-xs font-medium`}
                      />
                      {supplierLoadError && (
                        <p className="mt-0.5 text-[10.5px] text-red-600 dark:text-red-400">
                          {supplierLoadError}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-notes"
                        className="mb-1 block text-[11px] font-semibold text-theme-text"
                      >
                        Observaciones
                      </label>
                      <input
                        id="cxp-gd-notes"
                        type="text"
                        maxLength={1000}
                        disabled={isBusy}
                        value={notes}
                        onChange={e => {
                          setNotes(e.target.value)
                          setSubmitError(null)
                        }}
                        placeholder="Detalle para Tesorería o auditoría..."
                        className={`${erpInputClass} h-9 w-full px-3 text-xs`}
                      />
                    </div>

                    <div className="min-w-0">
                      <span className="mb-1 block text-[11px] font-semibold text-theme-text">
                        Comprobante
                      </span>
                      <div className="flex min-h-9 min-w-0 flex-wrap items-center gap-1.5">
                        <input
                          ref={fileInputRef}
                          id="cxp-gd-attachment"
                          type="file"
                          accept="application/pdf,image/jpeg,image/png,image/webp"
                          className="hidden"
                          onChange={e => {
                            setAttachment(e.target.files?.[0] ?? null)
                            setSubmitError(null)
                          }}
                        />
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => fileInputRef.current?.click()}
                          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-theme-border bg-theme-surface px-2.5 text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                        >
                          <Paperclip className="h-3.5 w-3.5" />
                          {attachment ? 'Cambiar' : 'Adjuntar'}
                        </button>
                        {attachment ? (
                          <>
                            <span className="min-w-0 max-w-[160px] truncate text-[10.5px] text-theme-text-muted">
                              {attachment.name} ({formatFileSize(attachment.size)})
                            </span>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setAttachment(null)
                                if (fileInputRef.current) {
                                  fileInputRef.current.value = ''
                                }
                              }}
                              aria-label="Quitar comprobante"
                              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-theme-border text-theme-text-muted hover:bg-theme-surface-hover hover:text-theme-text"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </>
                        ) : (
                          <span className="text-[10.5px] text-theme-text-muted">
                            PDF/imagen · 20 MB
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {submitError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:text-red-300"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{submitError}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-theme-border pt-3">
              <p className="text-[10.5px] leading-snug text-theme-text-muted">
                Al agregar a la canasta se conservan estado, fecha, cuenta y medio
                de pago para cargar gastos seguidos.
              </p>
              <div className="flex items-center gap-1.5">
                {onCancel && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onCancel}
                    className="inline-flex h-8 items-center justify-center rounded-lg border border-theme-border bg-theme-surface px-2.5 text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                  >
                    Cancelar
                  </button>
                )}
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={resetForm}
                  className="inline-flex h-8 items-center justify-center rounded-lg border border-theme-border bg-theme-surface px-2.5 text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                >
                  Limpiar
                </button>
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-transparent bg-theme-accent px-3 text-xs font-semibold text-white transition-colors hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:border-theme-border disabled:bg-theme-surface disabled:text-theme-text-muted disabled:opacity-100"
                >
                  {batchSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  Agregar a la canasta
                </button>
              </div>
            </div>
          </div>
        </section>

        <aside className="min-w-0">
          <div className="overflow-hidden rounded-lg border border-theme-border bg-theme-surface">
            <div className="flex items-center gap-1.5 border-b border-theme-border bg-theme-surface-hover/40 px-3.5 py-2">
              <ShoppingBasket className="h-3.5 w-3.5 text-theme-text-muted" />
              <h2 className="text-[10.5px] font-semibold uppercase tracking-wide text-theme-text-muted">
                Canasta de gastos
              </h2>
            </div>

            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 border-b border-theme-border px-3.5 py-2 text-[11px]">
              <span className="text-theme-text-muted">
                <strong className="font-semibold tabular-nums text-theme-text">
                  {basket.length}
                </strong>{' '}
                {basket.length === 1
                  ? 'gasto en canasta'
                  : 'gastos en canasta'}
              </span>
              <span className="text-theme-text-muted">
                Total CLP:{' '}
                <strong className="text-[12.5px] font-semibold tabular-nums text-theme-text">
                  {basketTotalDisplay}
                </strong>
              </span>
            </div>

            <div className="space-y-2.5 p-3 text-xs">
              {batchSuccess && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-md border border-theme-border bg-theme-bg/50 px-2.5 py-2 text-[11px] leading-snug text-theme-text"
                >
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-theme-text-muted" />
                  <span>{batchSuccess}</span>
                </div>
              )}

              {batchError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/[0.06] px-2.5 py-2 text-[11px] leading-snug text-red-700 dark:text-red-300"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{batchError}</span>
                </div>
              )}

              {basket.length === 0 ? (
                <div className="rounded-md border border-dashed border-theme-border px-3 py-4 text-center">
                  <ShoppingBasket className="mx-auto h-5 w-5 text-theme-text-muted/70" />
                  <p className="mt-1.5 text-[11px] font-medium text-theme-text-muted">
                    La canasta está vacía.
                  </p>
                  <p className="mt-0.5 text-[10.5px] leading-snug text-theme-text-muted">
                    Agrega gastos desde el formulario o registra directamente el
                    gasto actual si ya está completo.
                  </p>
                </div>
              ) : (
                <ul className="max-h-[330px] divide-y divide-theme-border overflow-y-auto rounded-md border border-theme-border">
                  {basket.map(item => (
                    <li
                      key={item.operationId}
                      className="p-2.5 transition-colors hover:bg-theme-surface-hover/40"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p
                          className="min-w-0 flex-1 truncate text-[11.5px] font-semibold text-theme-text"
                          title={item.concept}
                        >
                          {item.concept}
                        </p>
                        <button
                          type="button"
                          aria-label="Quitar gasto de la canasta"
                          title="Quitar gasto"
                          disabled={isBusy}
                          onClick={() => handleRemoveBasketItem(item.operationId)}
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-sm leading-none text-theme-text-muted transition-colors hover:bg-theme-surface-hover hover:text-theme-text disabled:opacity-50"
                        >
                          ×
                        </button>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <span className="inline-flex max-w-full items-center truncate rounded border border-theme-border bg-theme-bg px-1.5 py-0.5 text-[9.5px] font-medium text-theme-text-muted">
                          {item.categoryLabel}
                        </span>
                        <span
                          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[9.5px] font-medium ${
                            item.status === 'PAID'
                              ? 'border-theme-border bg-theme-surface text-theme-text'
                              : 'border-theme-border bg-theme-bg text-theme-text-muted'
                          }`}
                        >
                          {item.status === 'PAID' ? 'Pagado' : 'Pendiente'}
                        </span>
                      </div>

                      <div className="mt-1 flex items-end justify-between gap-2">
                        <p className="min-w-0 flex-1 truncate text-[10px] text-theme-text-muted">
                          {item.status === 'PAID'
                            ? item.originAccountName ?? 'Sin cuenta'
                            : item.dueDate
                              ? `Vence ${formatCivilDate(item.dueDate)}`
                              : 'Sin vencimiento'}
                        </p>
                        <p className="shrink-0 text-[11.5px] font-semibold tabular-nums text-theme-text">
                          {formatDirectExpenseAmountDisplay(item.totalAmount)}
                        </p>
                      </div>

                      {item.error && (
                        <p className="mt-1 rounded bg-red-500/[0.06] px-1.5 py-1 text-[10px] leading-snug text-red-700 dark:text-red-300">
                          {item.error}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              <div className="space-y-1.5 border-t border-theme-border pt-2.5">
                {basket.length > 0 ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleSubmitBasket()}
                      className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-transparent bg-theme-accent px-3 text-xs font-semibold text-white transition-colors hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:border-theme-border disabled:bg-theme-surface disabled:text-theme-text-muted disabled:opacity-100"
                    >
                      {batchSubmitting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      )}
                      {batchSubmitting
                        ? 'Registrando gastos…'
                        : `Registrar ${basket.length} ${
                            basket.length === 1 ? 'gasto' : 'gastos'
                          } (${basketTotalDisplay})`}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={handleClearBasket}
                      className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-theme-border bg-theme-surface px-2.5 text-[11px] font-medium text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Vaciar canasta
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={!canSubmit || basket.length > 0}
                      onClick={() => void submitSingleExpense()}
                      className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-transparent bg-theme-accent px-3 text-xs font-semibold text-white transition-colors hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:border-theme-border disabled:bg-theme-surface disabled:text-theme-text-muted disabled:opacity-100"
                    >
                      {submitting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      )}
                      {submitting
                        ? 'Registrando…'
                        : `Registrar gasto (${amountDisplay || '$ 0'})`}
                    </button>
                    {!validation.ok && !submitError && (
                      <p className="text-[10.5px] leading-snug text-theme-text-muted">
                        {validation.error}
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </aside>
      </form>
    </div>
  )
}
