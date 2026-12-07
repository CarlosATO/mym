'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, Loader2, Plus, ReceiptText, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  createDirectExpense,
  getServiceSuppliers,
} from '@/app/actions/cuentas-por-pagar'
import { LocalCombobox, type ComboboxOption } from '@/components/ui/local-combobox'
import { todayInSantiago } from '@/lib/datetime'
import { erpInputClass } from '@/lib/form-styles'
import {
  DIRECT_EXPENSE_CATEGORY_OPTIONS,
  DIRECT_EXPENSE_DOCUMENT_TYPE_OPTIONS,
  type DirectExpenseCategory,
  type DirectExpenseDocumentType,
} from './direct-expense-utils'
import { InvoicePaymentForm } from './invoice-payment-form'
import { QuickSupplierModal } from './quick-supplier-modal'
import { upsertSupplierOption } from './service-rules'
import type { ServiceSupplierOption } from './types'
import { formatClp, formatRut } from './validation-rules'

export function DirectExpenseModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  onCreated: () => void
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const inFlightRef = useRef(false)
  const operationIdRef = useRef<string | null>(null)

  const [suppliers, setSuppliers] = useState<ServiceSupplierOption[]>([])
  const [loadingSuppliers, setLoadingSuppliers] = useState(false)
  const [quickSupplierOpen, setQuickSupplierOpen] = useState(false)

  const [supplierId, setSupplierId] = useState('')
  const [concept, setConcept] = useState('')
  const [expenseCategory, setExpenseCategory] =
    useState<DirectExpenseCategory>('OTROS')
  const [documentType, setDocumentType] =
    useState<DirectExpenseDocumentType>('SIN_DOCUMENTO')
  const [documentFolio, setDocumentFolio] = useState('')
  const [issueDate, setIssueDate] = useState(() => todayInSantiago())
  const [dueDate, setDueDate] = useState(() => todayInSantiago())
  const [totalAmountText, setTotalAmountText] = useState('')
  const [notes, setNotes] = useState('')
  const [confirmUnpaid, setConfirmUnpaid] = useState(false)
  const [attachment, setAttachment] = useState<File | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const [createdObligation, setCreatedObligation] = useState<{
    invoiceId: string
    supplierId: string
    totalAmount: number
    concept: string
  } | null>(null)

  useEffect(() => {
    if (!open || suppliers.length > 0) return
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
          setFormError('No se pudo cargar el catálogo de proveedores.')
        }
      })
      .finally(() => {
        if (active) setLoadingSuppliers(false)
      })
    return () => {
      active = false
    }
  }, [open, suppliers.length])

  const supplierOptions = useMemo<ComboboxOption[]>(() => {
    return suppliers.map(s => ({
      value: s.id,
      label: s.business_name || s.fantasy_name || 'Proveedor sin nombre',
      description: s.rut ? formatRut(s.rut) : undefined,
      searchText: `${s.business_name ?? ''} ${s.fantasy_name ?? ''} ${s.rut ?? ''}`,
    }))
  }, [suppliers])

  const requiresFolio = documentType !== 'SIN_DOCUMENTO'

  if (!open) return null

  const resetForm = () => {
    setSupplierId('')
    setConcept('')
    setExpenseCategory('OTROS')
    setDocumentType('SIN_DOCUMENTO')
    setDocumentFolio('')
    const today = todayInSantiago()
    setIssueDate(today)
    setDueDate(today)
    setTotalAmountText('')
    setNotes('')
    setConfirmUnpaid(false)
    setAttachment(null)
    setFormError(null)
    setCreatedObligation(null)
    operationIdRef.current = null
  }

  const handleClose = () => {
    if (submitting) return
    resetForm()
    onClose()
  }

  const handleSubmit = async (openPaymentStepAfterSave: boolean) => {
    if (submitting || inFlightRef.current) return
    setFormError(null)

    if (!supplierId) {
      setFormError('Selecciona un proveedor o beneficiario.')
      return
    }
    const trimmedConcept = concept.trim()
    if (trimmedConcept.length < 3 || trimmedConcept.length > 500) {
      setFormError(
        'Ingresa el concepto o descripción del gasto (mínimo 3 caracteres).',
      )
      return
    }
    if (requiresFolio && !/^[0-9]+$/.test(documentFolio.trim())) {
      setFormError(
        'Ingresa el número de documento numérico correspondiente al respaldo.',
      )
      return
    }
    const parsedAmount = Number(totalAmountText.replace(/[^0-9]/g, ''))
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setFormError('Ingresa un monto total en CLP mayor a 0.')
      return
    }
    if (!issueDate || !dueDate || dueDate < issueDate) {
      setFormError(
        'La fecha de vencimiento no puede ser anterior a la fecha de emisión.',
      )
      return
    }
    if (!confirmUnpaid) {
      setFormError(
        'Debes confirmar que el monto ingresado corresponde a una deuda pendiente de pago.',
      )
      return
    }

    if (!operationIdRef.current) {
      operationIdRef.current = crypto.randomUUID()
    }

    const fd = new FormData()
    fd.set('operationId', operationIdRef.current)
    fd.set('confirmUnpaid', 'true')
    fd.set('supplierId', supplierId)
    fd.set('concept', trimmedConcept)
    fd.set('expenseCategory', expenseCategory)
    fd.set('documentType', documentType)
    if (requiresFolio) fd.set('documentFolio', documentFolio.trim())
    fd.set('issueDate', issueDate)
    fd.set('dueDate', dueDate)
    fd.set('totalAmount', String(parsedAmount))
    if (notes.trim()) fd.set('notes', notes.trim())
    if (attachment) fd.set('attachment', attachment)

    inFlightRef.current = true
    setSubmitting(true)
    try {
      const res = await createDirectExpense(fd)
      if (!res.ok) {
        setFormError(res.error)
        return
      }
      toast.success('Gasto incorporado en Por pagar.')
      operationIdRef.current = null
      onCreated()

      if (openPaymentStepAfterSave) {
        setCreatedObligation({
          invoiceId: res.data.invoiceId,
          supplierId,
          totalAmount: res.data.totalAmount,
          concept: trimmedConcept,
        })
      } else {
        resetForm()
        onClose()
      }
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'No se pudo registrar el gasto.',
      )
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-xl border border-theme-border bg-theme-surface p-5 shadow-xl">
        <div className="mb-4 flex items-center justify-between border-b border-theme-border pb-3">
          <div className="flex items-center gap-2">
            <ReceiptText className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            <h2 className="text-sm font-bold text-theme-text">
              {createdObligation
                ? 'Registrar pago del gasto reconocido'
                : 'Nuevo gasto directo'}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            className="rounded p-1 text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
            aria-label="Cerrar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {createdObligation ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-900 dark:text-emerald-200">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <div>
                <p className="font-semibold">
                  Obligación registrada en Por pagar ({formatClp(createdObligation.totalAmount)})
                </p>
                <p className="mt-0.5 text-[11px] opacity-90">
                  {createdObligation.concept}. Puedes registrar el pago ahora o
                  cerrar esta ventana y pagarlo después desde la bandeja.
                </p>
              </div>
            </div>

            <InvoicePaymentForm
              invoiceId={createdObligation.invoiceId}
              supplierId={createdObligation.supplierId}
              currentBalance={createdObligation.totalAmount}
              priorPaymentStatus="NO_PRIOR_PAYMENTS"
              onPaymentRegistered={() => {
                onCreated()
                resetForm()
                onClose()
              }}
            />

            <div className="flex justify-end border-t border-theme-border pt-3">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-md border border-theme-border px-3 py-1.5 text-xs font-medium text-theme-text hover:bg-theme-bg"
              >
                Dejar en Por pagar y cerrar
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-theme-text">
                  Proveedor o beneficiario
                </label>
                <button
                  type="button"
                  onClick={() => setQuickSupplierOpen(true)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-600 hover:text-sky-700 dark:text-sky-400"
                >
                  <Plus className="h-3 w-3" />
                  Nuevo proveedor
                </button>
              </div>
              {loadingSuppliers ? (
                <div className="flex items-center gap-2 rounded-md border border-theme-border px-3 py-2 text-xs text-theme-text-muted">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Cargando proveedores...
                </div>
              ) : (
                <LocalCombobox
                  value={supplierId}
                  onChange={setSupplierId}
                  options={supplierOptions}
                  placeholder="Buscar proveedor por nombre o RUT..."
                />
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="cxp-expense-category"
                  className="mb-1 block text-xs font-medium text-theme-text"
                >
                  Categoría de gasto
                </label>
                <select
                  id="cxp-expense-category"
                  value={expenseCategory}
                  onChange={e =>
                    setExpenseCategory(e.target.value as DirectExpenseCategory)
                  }
                  disabled={submitting}
                  className={erpInputClass}
                >
                  {DIRECT_EXPENSE_CATEGORY_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="cxp-expense-amount"
                  className="mb-1 block text-xs font-medium text-theme-text"
                >
                  Monto total (CLP)
                </label>
                <input
                  id="cxp-expense-amount"
                  type="text"
                  inputMode="numeric"
                  value={totalAmountText}
                  onChange={e =>
                    setTotalAmountText(e.target.value.replace(/[^0-9]/g, ''))
                  }
                  placeholder="Ej. 150000"
                  disabled={submitting}
                  className={erpInputClass}
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="cxp-expense-concept"
                className="mb-1 block text-xs font-medium text-theme-text"
              >
                Concepto o descripción
              </label>
              <input
                id="cxp-expense-concept"
                type="text"
                value={concept}
                onChange={e => setConcept(e.target.value)}
                maxLength={500}
                placeholder="Ej. Arriendo bodega diciembre, patente municipal, flete..."
                disabled={submitting}
                className={erpInputClass}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="cxp-expense-doc-type"
                  className="mb-1 block text-xs font-medium text-theme-text"
                >
                  Documento de respaldo
                </label>
                <select
                  id="cxp-expense-doc-type"
                  value={documentType}
                  onChange={e => {
                    const next = e.target.value as DirectExpenseDocumentType
                    setDocumentType(next)
                    if (next === 'SIN_DOCUMENTO') setDocumentFolio('')
                  }}
                  disabled={submitting}
                  className={erpInputClass}
                >
                  {DIRECT_EXPENSE_DOCUMENT_TYPE_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="cxp-expense-folio"
                  className="mb-1 block text-xs font-medium text-theme-text"
                >
                  Número de documento
                </label>
                <input
                  id="cxp-expense-folio"
                  type="text"
                  inputMode="numeric"
                  value={documentFolio}
                  onChange={e =>
                    setDocumentFolio(e.target.value.replace(/[^0-9]/g, ''))
                  }
                  placeholder={
                    requiresFolio ? 'Ej. 12345' : 'No aplica sin documento'
                  }
                  disabled={!requiresFolio || submitting}
                  className={erpInputClass}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="cxp-expense-issue-date"
                  className="mb-1 block text-xs font-medium text-theme-text"
                >
                  Fecha de emisión
                </label>
                <input
                  id="cxp-expense-issue-date"
                  type="date"
                  value={issueDate}
                  onChange={e => setIssueDate(e.target.value)}
                  disabled={submitting}
                  className={erpInputClass}
                />
              </div>

              <div>
                <label
                  htmlFor="cxp-expense-due-date"
                  className="mb-1 block text-xs font-medium text-theme-text"
                >
                  Fecha de vencimiento
                </label>
                <input
                  id="cxp-expense-due-date"
                  type="date"
                  value={dueDate}
                  onChange={e => setDueDate(e.target.value)}
                  disabled={submitting}
                  className={erpInputClass}
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-theme-text">
                Archivo de respaldo (opcional)
              </label>
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/pdf,image/jpeg,image/png,image/webp"
                  onChange={e => setAttachment(e.target.files?.[0] ?? null)}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={submitting}
                  className="inline-flex items-center gap-1.5 rounded-md border border-theme-border px-2.5 py-1.5 text-xs font-medium text-theme-text hover:bg-theme-bg"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {attachment ? attachment.name : 'Adjuntar PDF o imagen'}
                </button>
                {attachment && (
                  <button
                    type="button"
                    onClick={() => setAttachment(null)}
                    className="text-xs text-theme-text-muted hover:text-theme-text"
                  >
                    Quitar
                  </button>
                )}
              </div>
            </div>

            <div>
              <label
                htmlFor="cxp-expense-notes"
                className="mb-1 block text-xs font-medium text-theme-text"
              >
                Observaciones (opcional)
              </label>
              <textarea
                id="cxp-expense-notes"
                rows={2}
                value={notes}
                onChange={e => setNotes(e.target.value)}
                maxLength={1000}
                placeholder="Detalle adicional para Tesorería o auditoría..."
                disabled={submitting}
                className={erpInputClass}
              />
            </div>

            <label className="flex cursor-pointer items-start gap-2 rounded-md border border-theme-border bg-theme-bg/40 p-2.5 text-xs">
              <input
                type="checkbox"
                checked={confirmUnpaid}
                onChange={e => setConfirmUnpaid(e.target.checked)}
                disabled={submitting}
                className="mt-0.5 h-3.5 w-3.5 rounded border-theme-border"
              />
              <span className="text-[11px] leading-snug text-theme-text">
                Confirmo que el monto ingresado corresponde efectivamente a una
                deuda pendiente de pago (sin pagos previos).
              </span>
            </label>

            {formError && (
              <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {formError}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-theme-border pt-3">
              <button
                type="button"
                onClick={handleClose}
                disabled={submitting}
                className="rounded-md border border-theme-border px-3 py-1.5 text-xs font-medium text-theme-text hover:bg-theme-bg"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => handleSubmit(false)}
                disabled={submitting || !confirmUnpaid}
                className="inline-flex items-center gap-1.5 rounded-md border border-sky-600/40 bg-sky-500/10 px-3 py-1.5 text-xs font-semibold text-sky-700 hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:text-sky-300"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Guardar en Por pagar
              </button>
              <button
                type="button"
                onClick={() => handleSubmit(true)}
                disabled={submitting || !confirmUnpaid}
                className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Guardar y registrar pago
              </button>
            </div>
          </div>
        )}
      </div>

      <QuickSupplierModal
        open={quickSupplierOpen}
        onClose={() => setQuickSupplierOpen(false)}
        onCreated={created => {
          setSuppliers(prev => upsertSupplierOption(prev, created))
          setSupplierId(created.id)
          setQuickSupplierOpen(false)
        }}
      />
    </div>
  )
}
