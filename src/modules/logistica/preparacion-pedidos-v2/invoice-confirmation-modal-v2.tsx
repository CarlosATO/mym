'use client'

import { useRef, useState } from 'react'
import { AlertTriangle, FileText, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { InvoiceEmissionUiResult, InvoiceReviewSnapshot } from '@/modules/logistica/preparacion-pedidos/invoice-flow-ui'
import { formatPreparationClp, parseDateOnly } from './preparation-board-utils'

function formatInvoiceSelectionDate(value: string | null | undefined): string {
  if (!value) return 'No disponible'
  const date = parseDateOnly(value)
  if (!date) return value
  return date.toLocaleDateString('es-CL', { day: '2-digit', month: 'short', year: 'numeric' }).replace('.', '')
}

export function InvoiceConfirmationModalV2({
  open,
  snapshot,
  onOpenChange,
  onEmissionBlocked,
  onConfirm,
}: {
  open: boolean
  snapshot: InvoiceReviewSnapshot | null
  onOpenChange: (open: boolean) => void
  onEmissionBlocked: () => void
  onConfirm?: () => Promise<InvoiceEmissionUiResult>
}) {
  const [submitting, setSubmitting] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const submittingRef = useRef(false)

  if (!snapshot) return null
  const totalAmountLabel = snapshot.total_amount == null ? '—' : formatPreparationClp(snapshot.total_amount)

  const handleSubmit = async () => {
    if (submittingRef.current || blocked) return
    submittingRef.current = true
    setSubmitting(true)
    if (!onConfirm) {
      onEmissionBlocked()
      submittingRef.current = false
      setSubmitting(false)
      return
    }
    try {
      const result = await onConfirm()
      if (result.status === 'EMISSION_DISABLED') {
        onEmissionBlocked()
      } else if (result.status === 'CONFIRMED') {
        onOpenChange(false)
      } else {
        setErrorMessage(result.error ?? 'No fue posible emitir la factura en Bsale.')
        if (['UNKNOWN', 'BSALE_REJECTED', 'INVOICE_IN_PROGRESS', 'RECONCILIATION_REQUIRED'].includes(result.status)) {
          setBlocked(true)
        }
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'No fue posible emitir la factura en Bsale.')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const paymentTypeName = snapshot.commercial_selection
    ? snapshot.payment_type_options.find(option => option.bsale_id === snapshot.commercial_selection?.payment_type_id)?.name ?? 'No seleccionada'
    : null
  const saleConditionName = snapshot.commercial_selection
    ? snapshot.sale_condition_options.find(option => option.bsale_id === snapshot.commercial_selection?.sale_condition_id)?.name ?? 'No seleccionada'
    : null

  return (
    <Dialog open={open} onOpenChange={next => { if (!submitting && !blocked) onOpenChange(next) }}>
      <DialogContent className="max-h-[88vh] w-[calc(100vw-2rem)] max-w-lg overflow-y-auto border-[#DDD4CA] bg-[#FCFAF7] text-[#322D29]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-[#72383D]" aria-hidden="true" />
            Confirmar facturación real
          </DialogTitle>
          <DialogDescription>
            Está a punto de emitir una Factura Electrónica real para el cliente {snapshot.client_name} por un monto de {totalAmountLabel} correspondiente a la NV #{snapshot.folio}. Esta acción no se puede deshacer.
          </DialogDescription>
        </DialogHeader>

        <div role="alert" className="flex items-start gap-2 rounded-lg border-2 border-rose-300 bg-rose-50 px-3 py-2.5 text-xs text-rose-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-extrabold uppercase tracking-wide text-rose-900">Esta acción no se puede deshacer</p>
            <p className="leading-snug text-rose-900/90">
              Se emitirá una <strong>Factura Electrónica real ante el SII/Bsale</strong> para el cliente {snapshot.client_name}. Una vez confirmada, la factura queda emitida y no puede anularse ni revertirse desde esta pantalla.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-[#E5DDD5] bg-white px-3 py-2.5 text-xs">
          <div>
            <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">NV</p>
            <p className="font-bold">#{snapshot.folio}</p>
          </div>
          <div>
            <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">Monto</p>
            <p className="font-bold tabular-nums">{totalAmountLabel}</p>
          </div>
          <div className="col-span-2">
            <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">Cliente</p>
            <p className="truncate font-bold" title={snapshot.client_name}>{snapshot.client_name}</p>
          </div>
        </div>

        {snapshot.commercial_selection && (
          <div className="rounded-md border border-[#E5DDD5] bg-white px-3 py-2 text-xs">
            <p><strong>Forma de pago:</strong> {paymentTypeName}</p>
            <p><strong>Condición:</strong> {saleConditionName}</p>
            <p><strong>Vencimiento:</strong> {formatInvoiceSelectionDate(snapshot.commercial_selection.expiration_date)}</p>
          </div>
        )}

        {errorMessage && (
          <div className="flex items-start gap-2 rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <div>
              <p>{errorMessage}</p>
              {blocked && <p className="mt-1 font-semibold">La emisión queda bloqueada hasta reconciliar el intento existente.</p>}
            </div>
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting || blocked} onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button
            type="button"
            disabled={submitting || blocked}
            onClick={() => void handleSubmit()}
            className="bg-[#72383D] text-white hover:bg-[#612F34]"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {submitting ? 'Emitiendo factura…' : blocked ? 'Reconciliación requerida' : 'Emitir factura'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
