'use client'

import { useRef, useState } from 'react'
import { AlertTriangle, FileText, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { formatPreparationClp } from './preparation-board-utils'

export type CreditNoteConfirmationLine = {
  sku: string | null
  quantity: number
}

export type CreditNoteConfirmationInput = {
  motive: string
  returnStock: boolean
}

export function CreditNoteConfirmationModalV2({
  open,
  nvFolio,
  invoiceFolio,
  clientName,
  totalAmount,
  lines,
  onOpenChange,
  onConfirm,
  onPdfPopupBlocked,
}: {
  open: boolean
  nvFolio: string
  invoiceFolio: string
  clientName: string
  totalAmount: number | null
  lines: CreditNoteConfirmationLine[]
  onOpenChange: (open: boolean) => void
  onConfirm: (input: CreditNoteConfirmationInput) => Promise<{ ok: boolean; error: string | null; pdfUrl?: string | null }>
  onPdfPopupBlocked?: () => void
}) {
  const [motive, setMotive] = useState('')
  const [returnStock, setReturnStock] = useState<boolean | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submittingRef = useRef(false)

  const canSubmit = !submitting && motive.trim().length > 0 && returnStock !== null

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && submittingRef.current) return
    onOpenChange(nextOpen)
  }

  const handleSubmit = async () => {
    if (submittingRef.current || !canSubmit) return
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    // Se abre la ventana dentro del gesto del usuario para evitar bloqueo de popup tras la red.
    const pdfWindow = window.open('', '_blank')
    try {
      const result = await onConfirm({
        motive: motive.trim(),
        returnStock: returnStock === true,
      })
      if (!result.ok) {
        pdfWindow?.close()
        setError(result.error ?? 'No se pudo emitir la Nota de Crédito.')
        return
      }
      if (result.pdfUrl) {
        let opened = false
        if (pdfWindow) {
          pdfWindow.location.href = result.pdfUrl
          opened = true
        } else {
          const fallbackWindow = window.open(result.pdfUrl, '_blank', 'noopener,noreferrer')
          opened = Boolean(fallbackWindow)
        }
        if (!opened) onPdfPopupBlocked?.()
      } else {
        pdfWindow?.close()
      }
    } catch (submitError) {
      pdfWindow?.close()
      setError(submitError instanceof Error ? submitError.message : 'No se pudo emitir la Nota de Crédito.')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[88vh] w-[calc(100vw-2rem)] max-w-lg overflow-y-auto border-[#DDD4CA] bg-[#FCFAF7] text-[#322D29]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-[#72383D]" aria-hidden="true" />
            Emitir Nota de Crédito
          </DialogTitle>
          <DialogDescription>
            Esta acción emitirá una Nota de Crédito Electrónica real en Bsale para anular la Factura N° {invoiceFolio}. No se puede deshacer.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div role="alert" className="flex items-start gap-2 rounded-lg border-2 border-rose-300 bg-rose-50 px-3 py-2.5 text-xs text-rose-950">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-extrabold uppercase tracking-wide text-rose-900">Esta acción no se puede deshacer</p>
              <p className="leading-snug text-rose-900/90">
                La Factura N° {invoiceFolio} quedará <strong>anulada definitivamente</strong> y la Nota de Venta #{nvFolio} se cerrará de forma definitiva, desapareciendo del tablero operativo. No podrá volver a Pendientes de facturación ni a ningún estado activo.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-[#E5DDD5] bg-white px-3 py-2.5 text-xs">
            <div>
              <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">NV origen</p>
              <p className="font-bold">#{nvFolio}</p>
            </div>
            <div>
              <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">Factura</p>
              <p className="font-bold">N° {invoiceFolio}</p>
            </div>
            <div className="col-span-2">
              <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">Cliente</p>
              <p className="truncate font-bold" title={clientName}>{clientName || '—'}</p>
            </div>
            <div>
              <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">Monto total</p>
              <p className="font-bold tabular-nums">{totalAmount != null ? formatPreparationClp(totalAmount) : '—'}</p>
            </div>
            <div>
              <p className="text-[9px] font-bold uppercase tracking-wider text-[#6B625C]">Línea</p>
              <p className="truncate font-bold">
                {lines.length > 0
                  ? lines.map(line => `${line.sku ?? 'Sin SKU'} × ${line.quantity}`).join(' · ')
                  : '—'}
              </p>
            </div>
          </div>

          <label className="block text-xs">
            <span className="mb-1 block font-semibold text-[#4F4842]">Motivo de anulación *</span>
            <input
              type="text"
              value={motive}
              maxLength={200}
              disabled={submitting}
              onChange={event => {
                setMotive(event.target.value)
                if (error) setError(null)
              }}
              placeholder="Ej: Error de emisión de la factura"
              className="h-9 w-full rounded-md border border-[#D1C7BD] bg-white px-2.5 text-xs text-[#322D29] outline-none focus:border-[#72383D] focus:ring-1 focus:ring-[#72383D]/20 disabled:bg-[#F0ECE8]"
            />
            <span className="mt-1 block text-[10px] text-[#6B625C]">Texto corto obligatorio (máx. 200 caracteres).</span>
          </label>

          <fieldset className="space-y-2" disabled={submitting}>
            <legend className="mb-1 text-xs font-semibold text-[#4F4842]">Tratamiento del stock *</legend>
            <label className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-xs transition-colors ${
              returnStock === true ? 'border-[#72383D] bg-[#F5EDE9]' : 'border-[#D8CFC5] bg-white hover:border-[#72383D]/50'
            }`}>
              <input
                type="radio"
                name="credit-note-stock-return-v2"
                checked={returnStock === true}
                onChange={() => setReturnStock(true)}
                disabled={submitting}
                className="mt-0.5 accent-[#72383D]"
              />
              <span>
                <span className="block font-bold text-[#322D29]">Devolver stock físico al inventario</span>
                <span className="mt-0.5 block text-[10px] leading-snug text-[#6B625C]">Bsale reingresará las unidades indicadas al inventario de la oficina.</span>
              </span>
            </label>
            <label className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-xs transition-colors ${
              returnStock === false ? 'border-[#72383D] bg-[#F5EDE9]' : 'border-[#D8CFC5] bg-white hover:border-[#72383D]/50'
            }`}>
              <input
                type="radio"
                name="credit-note-stock-return-v2"
                checked={returnStock === false}
                onChange={() => setReturnStock(false)}
                disabled={submitting}
                className="mt-0.5 accent-[#72383D]"
              />
              <span>
                <span className="block font-bold text-[#322D29]">Anular sin devolución de stock</span>
                <span className="mt-0.5 block text-[10px] leading-snug text-[#6B625C]">Solo anula la factura en Bsale; no reingresa unidades al inventario.</span>
              </span>
            </label>
          </fieldset>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-red-300/70 bg-red-50 px-3 py-2 text-[11px] leading-snug text-red-900">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-700" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => handleOpenChange(false)}
          >
            Cancelar
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="bg-[#72383D] text-white hover:bg-[#612F34]"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {submitting ? 'Emitiendo Nota de Crédito…' : 'Emitir Nota de Crédito'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
