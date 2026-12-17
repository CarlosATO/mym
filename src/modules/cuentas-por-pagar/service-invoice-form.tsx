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
  ReceiptText,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  createDirectExpense,
  getCxpPaymentOriginAccounts,
  getServiceSuppliers,
} from '@/app/actions/cuentas-por-pagar'
import { LocalCombobox, type ComboboxOption } from '@/components/ui/local-combobox'
import { formatCivilDate, todayInSantiago } from '@/lib/datetime'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import {
  DIRECT_EXPENSE_CATEGORY_OPTIONS,
  type DirectExpenseCategory,
} from './direct-expense-utils'
import {
  DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS,
  buildDirectExpenseEntrySignature,
  formatDirectExpenseAmountDisplay,
  validateDirectExpenseEntryDraft,
  type DirectExpenseEntryStatus,
} from './direct-expense-entry-model'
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
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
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
  const attemptRef = useRef<OperationAttemptTracker | null>(null)

  const [status, setStatus] = useState<DirectExpenseEntryStatus>('PENDING')
  const [issueDate, setIssueDate] = useState(todaySantiago)
  const [dueDate, setDueDate] = useState('')
  const [expenseCategory, setExpenseCategory] =
    useState<DirectExpenseCategory>('OTROS')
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

  const [suppliers, setSuppliers] = useState<ServiceSupplierOption[]>([])
  const [loadingSuppliers, setLoadingSuppliers] = useState(false)
  const [supplierLoadError, setSupplierLoadError] = useState<string | null>(null)
  const [accounts, setAccounts] = useState<PaymentOriginAccount[]>([])
  const [loadingAccounts, setLoadingAccounts] = useState(false)
  const [accountsLoaded, setAccountsLoaded] = useState(false)
  const [accountsError, setAccountsError] = useState<string | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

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
    setLoadingAccounts(true)
    setAccountsError(null)
    getCxpPaymentOriginAccounts()
      .then(res => {
        if (!active) return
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
    () => validateDirectExpenseEntryDraft(draft, { todaySantiago }),
    [draft, todaySantiago],
  )
  const selectedAccount = originAccountId
    ? accounts.find(account => account.id === originAccountId) ?? null
    : null
  const canSubmit =
    validation.ok &&
    !submitting &&
    !(status === 'PAID' && loadingAccounts)

  function resetForm() {
    const today = todayInSantiago()
    setStatus('PENDING')
    setIssueDate(today)
    setDueDate('')
    setExpenseCategory('OTROS')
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
    attemptRef.current = null
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function handleSelectStatus(nextStatus: DirectExpenseEntryStatus) {
    setStatus(nextStatus)
    setSubmitError(null)
    if (nextStatus === 'PENDING') {
      setConfirmUnpaid(false)
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting) return
    setSubmitError(null)

    const currentValidation = validateDirectExpenseEntryDraft(draft, {
      todaySantiago: todayInSantiago(),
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

    const formData = new FormData()
    formData.set('operationId', tracker.operationId)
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

    setSubmitting(true)
    try {
      const result = await createDirectExpense(formData)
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

  const isPaid = status === 'PAID'
  const statusLabel = isPaid ? 'Pagado' : 'Pendiente'
  const amountDisplay = formatDirectExpenseAmountDisplay(totalAmount)
  const showSummaryDetails = isPaid
    ? Boolean(paymentDate || selectedAccount || paymentMethod)
    : Boolean(dueDate)

  return (
    <div className="w-full space-y-2.5">
      {variant === 'page' && (
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h1 className="text-[16px] font-bold tracking-tight text-theme-text">
              Ingreso de gastos
            </h1>
            <span className="inline-flex items-center rounded-md border border-sky-500/25 bg-sky-500/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-300">
              Gastos directos · Caylo
            </span>
          </div>
          <Link
            href="/dashboard/cuentas-por-pagar"
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-theme-border bg-theme-surface px-2.5 text-xs font-semibold text-theme-text transition-colors hover:bg-theme-surface-hover"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Volver a bandeja
          </Link>
        </header>
      )}

      <form
        onSubmit={handleSubmit}
        className="grid grid-cols-1 gap-2.5 lg:grid-cols-[minmax(0,1fr)_250px]"
      >
        <section className="overflow-hidden rounded-xl border border-theme-border bg-theme-surface shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border px-3 py-2">
            <h2 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-theme-text">
              <ReceiptText className="h-3.5 w-3.5 text-theme-accent" />
              Datos del gasto
            </h2>

            <div
              role="group"
              aria-label="Pendiente o Pagado"
              className="inline-flex rounded-lg border border-theme-border bg-theme-bg p-0.5 text-[11px] font-semibold"
            >
              {DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS.map(option => {
                const active = status === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    disabled={submitting}
                    onClick={() => handleSelectStatus(option.value)}
                    title={option.hint}
                    className={`h-6 rounded-md px-2.5 transition-colors ${
                      active
                        ? option.value === 'PAID'
                          ? 'bg-emerald-600 text-white shadow-2xs'
                          : 'bg-amber-500 text-white shadow-2xs'
                        : 'text-theme-text-muted hover:text-theme-text'
                    }`}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-2.5 p-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_160px]">
              <div className="min-w-0">
                <label
                  htmlFor="cxp-gd-concept"
                  className="mb-0.5 block text-[11px] font-medium text-theme-text"
                >
                  Descripción <span className="text-red-500">*</span>
                </label>
                <input
                  id="cxp-gd-concept"
                  type="text"
                  required
                  maxLength={500}
                  disabled={submitting}
                  value={concept}
                  onChange={e => {
                    setConcept(e.target.value)
                    setSubmitError(null)
                  }}
                  placeholder="Ej. Arriendo bodega diciembre, flete, mantención..."
                  className={`${erpInputClass} h-8 w-full px-2.5 text-xs`}
                />
              </div>

              <div className="min-w-0">
                <label
                  htmlFor="cxp-gd-amount"
                  className="mb-0.5 block text-[11px] font-medium text-theme-text"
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
                  disabled={submitting}
                  formatValue={formatDirectExpenseAmountDisplay}
                  className={`${erpInputClass} h-8 w-full px-2.5 text-right text-xs font-semibold tabular-nums`}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[150px_minmax(0,1fr)]">
              <div className="min-w-0">
                <label
                  htmlFor="cxp-gd-issue-date"
                  className="mb-0.5 block text-[11px] font-medium text-theme-text"
                >
                  Fecha <span className="text-red-500">*</span>
                </label>
                <input
                  id="cxp-gd-issue-date"
                  type="date"
                  required
                  disabled={submitting}
                  value={issueDate}
                  onChange={e => {
                    setIssueDate(e.target.value)
                    setSubmitError(null)
                  }}
                  className={`${erpInputClass} h-8 w-full px-2.5 text-xs`}
                />
              </div>

              <div className="min-w-0">
                <label
                  htmlFor="cxp-gd-category"
                  className="mb-0.5 block text-[11px] font-medium text-theme-text"
                >
                  Categoría <span className="text-red-500">*</span>
                </label>
                <select
                  id="cxp-gd-category"
                  required
                  disabled={submitting}
                  value={expenseCategory}
                  onChange={e => {
                    setExpenseCategory(e.target.value as DirectExpenseCategory)
                    setSubmitError(null)
                  }}
                  className={`${erpSelectClass} h-8 w-full px-2.5 text-xs`}
                >
                  {DIRECT_EXPENSE_CATEGORY_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {isPaid ? (
              <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.04] p-2.5">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[140px_minmax(0,1fr)_minmax(0,1fr)]">
                  <div className="min-w-0">
                    <label
                      htmlFor="cxp-gd-payment-date"
                      className="mb-0.5 block text-[11px] font-medium text-theme-text"
                    >
                      Fecha de pago <span className="text-red-500">*</span>
                    </label>
                    <input
                      id="cxp-gd-payment-date"
                      type="date"
                      required
                      max={todaySantiago}
                      disabled={submitting}
                      value={paymentDate}
                      onChange={e => {
                        setPaymentDate(e.target.value)
                        setSubmitError(null)
                      }}
                      className={`${erpInputClass} h-8 w-full px-2.5 text-xs`}
                    />
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="cxp-gd-origin-account"
                      className="mb-0.5 block text-[11px] font-medium text-theme-text"
                    >
                      Cuenta de origen <span className="text-red-500">*</span>
                    </label>
                    <select
                      id="cxp-gd-origin-account"
                      required
                      disabled={submitting || loadingAccounts}
                      value={originAccountId}
                      onChange={e => {
                        setOriginAccountId(e.target.value)
                        setSubmitError(null)
                      }}
                      className={`${erpSelectClass} h-8 w-full px-2.5 text-xs`}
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
                      className="mb-0.5 block text-[11px] font-medium text-theme-text"
                    >
                      Medio de pago <span className="text-red-500">*</span>
                    </label>
                    <select
                      id="cxp-gd-payment-method"
                      required
                      disabled={submitting}
                      value={paymentMethod}
                      onChange={e => {
                        setPaymentMethod(e.target.value as CxpPaymentMethod)
                        setSubmitError(null)
                      }}
                      className={`${erpSelectClass} h-8 w-full px-2.5 text-xs`}
                    >
                      {CXP_PAYMENT_METHOD_OPTIONS.map(option => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.04] px-2.5 py-2">
                <div className="min-w-0">
                  <label
                    htmlFor="cxp-gd-due-date"
                    className="mb-0.5 block text-[11px] font-medium text-theme-text"
                  >
                    Vencimiento (opcional)
                  </label>
                  <input
                    id="cxp-gd-due-date"
                    type="date"
                    min={issueDate}
                    disabled={submitting}
                    value={dueDate}
                    onChange={e => {
                      setDueDate(e.target.value)
                      setSubmitError(null)
                    }}
                    className={`${erpInputClass} h-8 w-[160px] px-2.5 text-xs`}
                  />
                </div>

                <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-[11px] leading-snug text-theme-text sm:pt-4">
                  <input
                    type="checkbox"
                    checked={confirmUnpaid}
                    onChange={e => {
                      setConfirmUnpaid(e.target.checked)
                      setSubmitError(null)
                    }}
                    disabled={submitting}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-theme-border"
                  />
                  <span>
                    Confirmo que este gasto se registra como una deuda
                    pendiente de pago.
                  </span>
                </label>
              </div>
            )}

            <div className="rounded-lg border border-theme-border bg-theme-bg/25">
              <button
                type="button"
                aria-expanded={optionalOpen}
                aria-controls="cxp-gd-optional-fields"
                disabled={submitting}
                onClick={() => setOptionalOpen(prev => !prev)}
                className="flex h-8 w-full items-center justify-between gap-2 px-2.5 text-left text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover/60 disabled:opacity-50"
              >
                <span>Datos opcionales</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 text-theme-text-muted transition-transform ${
                    optionalOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {optionalOpen && (
                <div
                  id="cxp-gd-optional-fields"
                  className="space-y-2.5 border-t border-theme-border px-2.5 py-2.5"
                >
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-beneficiary"
                        className="mb-0.5 block text-[11px] font-medium text-theme-text"
                      >
                        Beneficiario
                      </label>
                      <input
                        id="cxp-gd-beneficiary"
                        type="text"
                        maxLength={200}
                        disabled={submitting}
                        value={beneficiaryName}
                        onChange={e => {
                          setBeneficiaryName(e.target.value)
                          setSubmitError(null)
                        }}
                        placeholder="Ej. Juan Pérez, pensión particular"
                        className={`${erpInputClass} h-8 w-full px-2.5 text-xs`}
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="mb-0.5 block text-[11px] font-medium text-theme-text">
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
                        disabled={submitting || loadingSuppliers}
                        className={`${erpInputClass} h-8 w-full px-2.5 pr-8 text-xs font-medium`}
                      />
                      {supplierLoadError && (
                        <p className="mt-0.5 text-[10.5px] text-amber-700 dark:text-amber-300">
                          {supplierLoadError}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="min-w-0">
                      <label
                        htmlFor="cxp-gd-notes"
                        className="mb-0.5 block text-[11px] font-medium text-theme-text"
                      >
                        Observaciones
                      </label>
                      <input
                        id="cxp-gd-notes"
                        type="text"
                        maxLength={1000}
                        disabled={submitting}
                        value={notes}
                        onChange={e => {
                          setNotes(e.target.value)
                          setSubmitError(null)
                        }}
                        placeholder="Detalle para Tesorería o auditoría..."
                        className={`${erpInputClass} h-8 w-full px-2.5 text-xs`}
                      />
                    </div>

                    <div className="min-w-0">
                      <span className="mb-0.5 block text-[11px] font-medium text-theme-text">
                        Comprobante
                      </span>
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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
                          disabled={submitting}
                          onClick={() => fileInputRef.current?.click()}
                          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-theme-border bg-theme-surface px-2.5 text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                        >
                          <Paperclip className="h-3.5 w-3.5" />
                          {attachment ? 'Cambiar' : 'Adjuntar'}
                        </button>
                        {attachment ? (
                          <>
                            <span className="min-w-0 max-w-[140px] truncate text-[10.5px] text-theme-text-muted">
                              {attachment.name} ({formatFileSize(attachment.size)})
                            </span>
                            <button
                              type="button"
                              disabled={submitting}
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
                className="flex items-start gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-700 dark:text-red-300"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{submitError}</span>
              </div>
            )}
          </div>
        </section>

        <aside className="min-w-0">
          <div className="overflow-hidden rounded-xl border border-theme-border bg-theme-surface shadow-xs">
            <div className="flex items-center justify-between gap-2 border-b border-theme-border px-3 py-2">
              <h2 className="text-[11px] font-bold uppercase tracking-wider text-theme-text">
                Resumen
              </h2>
              <span
                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                  isPaid
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                }`}
              >
                {statusLabel}
              </span>
            </div>

            <div className="space-y-2.5 p-3 text-xs">
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                  Concepto
                </p>
                <p className="mt-0.5 break-words text-xs font-semibold leading-snug text-theme-text">
                  {concept.trim() || 'Sin concepto'}
                </p>
              </div>

              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted">
                  Monto
                </p>
                <p className="mt-0.5 text-base font-bold tabular-nums text-theme-accent">
                  {amountDisplay || '$ 0'}
                </p>
              </div>

              {showSummaryDetails && (
                <dl className="space-y-1.5 border-t border-theme-border pt-2 text-[11px]">
                  {isPaid ? (
                  <>
                    {paymentDate && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-theme-text-muted">Pago</dt>
                        <dd className="font-semibold tabular-nums text-theme-text">
                          {formatCivilDate(paymentDate)}
                        </dd>
                      </div>
                    )}
                    {selectedAccount && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-theme-text-muted">Origen</dt>
                        <dd className="max-w-[140px] truncate text-right font-semibold text-theme-text">
                          {selectedAccount.name}
                        </dd>
                      </div>
                    )}
                    {paymentMethod && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-theme-text-muted">Medio</dt>
                        <dd className="text-right font-semibold text-theme-text">
                          {CXP_PAYMENT_METHOD_OPTIONS.find(
                            option => option.value === paymentMethod,
                          )?.label ?? paymentMethod}
                        </dd>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {dueDate && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-theme-text-muted">Vence</dt>
                        <dd className="font-semibold tabular-nums text-theme-text">
                          {formatCivilDate(dueDate)}
                        </dd>
                      </div>
                    )}
                    </>
                  )}
                </dl>
              )}

              {!validation.ok && !submitError && (
                <p className="text-[10.5px] leading-snug text-amber-700 dark:text-amber-300">
                  {validation.error}
                </p>
              )}

              <div className="flex flex-col gap-1.5 pt-0.5">
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-theme-accent px-3 text-xs font-semibold text-white transition-colors hover:bg-theme-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  {submitting
                    ? 'Registrando…'
                    : isPaid
                      ? 'Registrar gasto pagado'
                      : 'Registrar gasto pendiente'}
                </button>
                <div className="flex gap-1.5">
                  {onCancel && (
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={onCancel}
                      className="inline-flex h-7 flex-1 items-center justify-center rounded-lg border border-theme-border bg-theme-surface px-2 text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                    >
                      Cancelar
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={resetForm}
                    className="inline-flex h-7 flex-1 items-center justify-center rounded-lg border border-theme-border bg-theme-surface px-2 text-[11px] font-semibold text-theme-text hover:bg-theme-surface-hover disabled:opacity-50"
                  >
                    Limpiar
                  </button>
                </div>
              </div>
            </div>
          </div>
        </aside>
      </form>
    </div>
  )
}
