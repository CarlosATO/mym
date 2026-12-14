'use client'

import { useEffect, useState } from 'react'
import { Loader2, X } from 'lucide-react'
import { getPurchaseCommercialForManualOrder, saveUnitConfiguration } from '@/app/actions/adquisiciones/purchase-units'

const units = ['UNIDAD', 'BOLSA', 'DISPLAY', 'CAJA', 'PACK', 'SACHET']
const control = 'h-9 w-full rounded-md border border-[#D1C7BD] bg-white px-2 text-xs text-[#322D29]'

export function PurchaseOrderUnitDialog({ productId, supplierId, sku, description, persisted, lineUnit, lineFactor, canApply, pendingProduct = false, onClose, onSaved }: {
  productId: string; supplierId: string; sku: string; description: string; persisted: boolean
  lineUnit?: string | null; lineFactor?: number; canApply: boolean; pendingProduct?: boolean
  onClose: () => void; onSaved: (value: { unit: string; factor: number; mappingId: string }) => void
}) {
  const [mappingId, setMappingId] = useState<string | null>(null)
  const [unit, setUnit] = useState('')
  const [factor, setFactor] = useState('1')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    getPurchaseCommercialForManualOrder(productId, supplierId).then(result => {
      if (!active) return
      if (!result.success) setError(result.message || 'No se pudo consultar la configuración comercial.')
      else if (!result.mapping_id) setError('El producto no tiene un vínculo producto–proveedor. La configuración requiere un vínculo existente.')
      else {
        setMappingId(result.mapping_id)
        setUnit(result.purchase_unit ?? '')
        setFactor(String(result.purchase_unit_factor))
      }
    }).catch(() => { if (active) setError('No se pudo consultar la configuración comercial.') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [productId, supplierId])

  async function save() {
    const number = Number(factor)
    if (!unit || !factor.trim() || !Number.isSafeInteger(number) || number < 1) {
      setError('Seleccione una presentación y un factor entero mayor o igual a 1.')
      return
    }
    if (!mappingId) return
    if (!persisted && !canApply) { setError('Corrija el precio comercial de la línea antes de aplicar la configuración.'); return }
    const confirmation = pendingProduct
      ? `Aplicar al producto seleccionado: 1 ${unit} = ${number} unidades internas. Se conservan la cantidad y el precio unitario internos; se recalcularán la cantidad y el precio comercial. ¿Continuar?`
      : `Aplicar a esta línea: 1 ${unit} = ${number} unidades internas. Se conservan la cantidad interna y el precio comercial; cambiarán la cantidad comercial, el precio unitario derivado y los totales. ¿Continuar?`
    if (!persisted && (unit !== lineUnit || number !== lineFactor) && !window.confirm(confirmation)) return
    setSaving(true)
    setError('')
    try {
      const result = await saveUnitConfiguration({ productIds: [productId], mappingId, purchaseUnit: unit, purchaseFactor: number })
      if ('error' in result) { setError(result.error || 'No se pudo guardar la configuración.'); return }
      onSaved({ unit, factor: number, mappingId })
    } catch {
      setError('No se pudo confirmar el guardado. Revise la conexión.')
    } finally { setSaving(false) }
  }

  return <div role="dialog" aria-modal="true" aria-labelledby="purchase-unit-dialog-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3">
    <div className="w-full max-w-md rounded-lg border border-[#D1C7BD] bg-[#EFE9E1] p-4 text-[#322D29] shadow-xl">
      <div className="flex items-center justify-between border-b border-[#D1C7BD] pb-3"><h2 id="purchase-unit-dialog-title" className="text-sm font-bold">Configurar unidad de compra</h2><button type="button" disabled={saving} onClick={onClose} aria-label="Cerrar" className="rounded p-1 hover:bg-[#D1C7BD]/50"><X className="h-4 w-4" /></button></div>
      <p className="mt-3 text-xs font-semibold">{description}</p><p className="mt-1 font-mono text-xs text-[#6D625B]">SKU {sku || '—'}</p>
      {loading ? <p className="mt-4 flex items-center gap-2 text-xs"><Loader2 className="h-4 w-4 animate-spin" /> Consultando configuración...</p> : <>
        {persisted && <p className="mt-3 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">Se actualizará el maestro. Esta línea ya guardada conservará su equivalencia original: {lineUnit || 'unidad'} de {lineFactor ?? 1} unidades internas.</p>}
        {!persisted && <p className="mt-3 text-xs text-[#6D625B]">El cambio se aplica solo {pendingProduct ? 'al producto seleccionado' : 'a esta línea'}; otras líneas conservan su equivalencia. Las líneas nuevas del mismo producto pueden requerir actualización antes de guardar la OC.</p>}
        <div className="mt-3 grid grid-cols-2 gap-3"><label className="text-xs font-semibold">Presentación<select value={unit} onChange={event => setUnit(event.target.value)} disabled={!mappingId || saving} className={`${control} mt-1`}><option value="">Seleccionar</option>{units.map(value => <option key={value}>{value}</option>)}</select></label><label className="text-xs font-semibold">Unidades por compra<input type="number" min="1" step="1" value={factor} onChange={event => setFactor(event.target.value)} disabled={!mappingId || saving} className={`${control} mt-1`} /></label></div>
        {unit && <p className="mt-3 text-xs font-semibold">1 {unit} = {factor || '—'} unidades internas</p>}
      </>}
      {error && <p role="alert" className="mt-3 text-xs font-semibold text-red-700">{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><button type="button" disabled={saving} onClick={onClose} className="rounded border border-[#D1C7BD] px-3 py-2 text-xs font-semibold">Cancelar</button><button type="button" disabled={loading || saving || !mappingId} onClick={() => void save()} className="rounded bg-[#72383D] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{saving ? 'Guardando...' : 'Guardar configuración'}</button></div>
    </div>
  </div>
}
