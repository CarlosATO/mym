'use client'

import { useRef, useState } from 'react'
import { AlertTriangle, History, Loader2, RotateCcw, X } from 'lucide-react'
import type {
  RevertAuditedSalesOrderInput,
  RevertAuditedSalesOrderResult,
} from '@/lib/logistica/sales-order-audit-reversion'
import {
  formatRevertAuditedErrorMessage,
  shouldPreserveOperationIdOnError,
} from '@/modules/logistica/preparacion-pedidos/audit-reversion-ui'

interface RevertAuditedNvDialogProps {
  open: boolean
  cardId: string
  nvFolio: string
  onClose: () => void
  onSubmitRevert: (input: RevertAuditedSalesOrderInput) => Promise<RevertAuditedSalesOrderResult>
  onSuccess: (result: Extract<RevertAuditedSalesOrderResult, { ok: true }>) => void
}

function createOperationUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export function RevertAuditedNvDialog({
  open,
  cardId,
  nvFolio,
  onClose,
  onSubmitRevert,
  onSuccess,
}: RevertAuditedNvDialogProps) {
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const operationIdRef = useRef<string | null>(null)
  const submittingRef = useRef(false)

  if (!open) return null

  const handleClose = () => {
    if (submittingRef.current) return
    onClose()
  }

  const handleConfirm = async () => {
    const trimmed = reason.trim()
    if (submittingRef.current) return
    if (!trimmed) {
      setErrorMessage('Debes ingresar un motivo obligatorio para devolver la Nota de Venta a Pendientes.')
      return
    }

    if (!operationIdRef.current) {
      operationIdRef.current = createOperationUuid()
    }

    submittingRef.current = true
    setSubmitting(true)
    setErrorMessage(null)

    try {
      const result = await onSubmitRevert({
        cardId,
        reason: trimmed,
        operationId: operationIdRef.current,
      })

      if (result.ok) {
        operationIdRef.current = null
        onSuccess(result)
        return
      }

      if (!shouldPreserveOperationIdOnError(result)) {
        operationIdRef.current = createOperationUuid()
      }
      setErrorMessage(formatRevertAuditedErrorMessage(result))
    } catch {
      // Conservar el mismo operationId ante error incierto/red para reintento idempotente
      setErrorMessage('Ocurrió un error inesperado al intentar revertir la Nota de Venta. Puedes reintentar de forma segura.')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="revert-audited-nv-title"
    >
      <div className="w-full max-w-md rounded-xl border border-[#D1C7BD] bg-white p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#72383D]">
              Reversión administrativa · Super Usuario
            </p>
            <h3 id="revert-audited-nv-title" className="text-base font-bold text-[#322D29]">
              Volver a Pendientes · NV #{nvFolio}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={handleClose}
            aria-label="Cerrar confirmación de reversión"
            className="rounded-full p-1 text-[#6B625C] hover:bg-[#F5F0EA] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 space-y-2">
          <div className="flex items-start gap-2 rounded-lg border border-amber-300/80 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <p>
              La <strong>NV #{nvFolio}</strong> volverá a la columna <strong>Pendientes</strong> y deberá prepararse y auditarse nuevamente antes de facturar.
            </p>
          </div>
          <div className="flex items-start gap-2 rounded-lg border border-[#E8DFD5] bg-[#FCFBF9] px-3 py-2 text-xs text-[#322D29]">
            <History className="mt-0.5 h-4 w-4 shrink-0 text-[#72383D]" />
            <p>
              Se conservará íntegramente el historial anterior (ciclos de auditoría completados, versiones comerciales y trazabilidad de movimientos).
            </p>
          </div>
        </div>

        <div className="mt-3">
          <label
            htmlFor="revert-audited-nv-reason"
            className="text-[10px] font-bold uppercase tracking-wider text-[#6B625C]"
          >
            Motivo de la reversión (obligatorio)
          </label>
          <textarea
            id="revert-audited-nv-reason"
            rows={3}
            value={reason}
            disabled={submitting}
            onChange={event => {
              setReason(event.target.value)
              if (errorMessage) setErrorMessage(null)
            }}
            placeholder="Ej.: Error en armado físico o ajuste comercial solicitado antes de emitir factura."
            className="mt-1 w-full resize-none rounded-lg border border-[#D1C7BD] bg-white p-2.5 text-xs text-[#322D29] focus:border-[#72383D] focus:outline-none focus:ring-1 focus:ring-[#72383D]/25 disabled:opacity-60"
          />
        </div>

        {errorMessage && (
          <p
            role="alert"
            className="mt-2.5 rounded-lg border border-[#8A4B4B]/35 bg-[#8A4B4B]/10 px-3 py-2 text-xs font-medium text-[#8A4B4B]"
          >
            {errorMessage}
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={handleClose}
            className="rounded-lg border border-[#DDD4CA] bg-white px-3.5 py-2 text-xs font-semibold text-[#322D29]/80 hover:bg-[#F5F0EA] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={submitting || reason.trim().length === 0}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#72383D] px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-[#612F34] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
            {submitting ? 'Revirtiendo…' : 'Confirmar reversión'}
          </button>
        </div>
      </div>
    </div>
  )
}
