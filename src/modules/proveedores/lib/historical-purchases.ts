export type PurchaseDocument = {
  code_sii: string
  document_folio: string
  net_amount: number | string
  exempt_amount: number | string
  canceled: number
  sii_status: string[] | null
}

/** Promedio por meses calendario tocados, como en el estudio original. */
export function purchasePeriodMonths(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number)
  const [ty, tm] = to.split('-').map(Number)
  return (ty - fy) * 12 + tm - fm + 1
}

export function aggregatePurchaseDocuments(documents: PurchaseDocument[], from: string, to: string) {
  const blocked = new Set(['RCD', 'RFP', 'RFT', 'ANU', 'REC', 'RECHAZADO', 'ANULADO'])
  const unique = new Map<string, { cents: number; sign: number }>()
  for (const doc of documents) {
    const code = String(doc.code_sii).trim()
    if (!['33', '34', '61'].includes(code) || Number(doc.canceled) !== 0 || (doc.sii_status ?? []).some(status => blocked.has(status.trim().toUpperCase()))) continue
    const net = Number(doc.net_amount)
    const exempt = Number(doc.exempt_amount)
    if (!Number.isFinite(net) || !Number.isFinite(exempt) || net < 0 || exempt < 0 || !/^\d+$/.test(doc.document_folio)) throw new Error('Documento tributario con importe o folio inválido.')
    const key = `${code}:${doc.document_folio.replace(/^0+(?=\d)/, '')}`
    const value = { cents: Math.round(net * 100) + Math.round(exempt * 100), sign: code === '61' ? -1 : 1 }
    const previous = unique.get(key)
    if (previous && (previous.cents !== value.cents || previous.sign !== value.sign)) throw new Error('Documentos tributarios duplicados con importes inconsistentes.')
    unique.set(key, value)
  }
  const net = [...unique.values()].reduce((sum, doc) => sum + doc.sign * doc.cents, 0) / 100
  const months = purchasePeriodMonths(from, to)
  return { net, monthlyAverage: net / months, months, documentCount: unique.size }
}

export type HistoricalPurchases = ReturnType<typeof aggregatePurchaseDocuments>

export function canViewHistoricalPurchases(permissionCodes: Iterable<string>): boolean {
  const codes = new Set(permissionCodes)
  const isAdmin = codes.has('system.admin')
  return (isAdmin || codes.has('adquisiciones.suppliers.view')) &&
    (isAdmin || codes.has('module.analisis-comercial.view') || codes.has('module.comercial.view'))
}
