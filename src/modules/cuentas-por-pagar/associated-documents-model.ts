import type { ReconciledInvoiceEntry } from './bsale-bodega-reconciliation'

export interface AssociatedInvoiceDocumentItem {
  id: string
  kind: 'BSALE_PDF' | 'BODEGA_RECEIPT'
  receiptId?: string
  bsaleDocumentId?: number
  documentType: string
  folio: string
  date: string | null
  receiptLabel: string
  purchaseOrderLabel: string | null
  relation: string
  hasAttachment: boolean
}

export function buildAssociatedDocumentsForEntry(
  entry: ReconciledInvoiceEntry,
): AssociatedInvoiceDocumentItem[] {
  const docs: AssociatedInvoiceDocumentItem[] = []

  if (entry.bsaleDocumentId !== null) {
    docs.push({
      id: `bsale:${entry.bsaleDocumentId}`,
      kind: 'BSALE_PDF',
      bsaleDocumentId: entry.bsaleDocumentId,
      documentType: entry.codeSii ? `DTE ${entry.codeSii}` : 'FA',
      folio: entry.documentFolio ?? 'S/F',
      date: entry.dates.siiEmissionDate ?? null,
      receiptLabel: 'SII / Bsale',
      purchaseOrderLabel: null,
      relation: 'Factura principal (Bsale SII)',
      hasAttachment: Boolean(entry.hasBsalePdf),
    })
  }

  for (const rec of entry.receipts) {
    const isGd = rec.documentType === 'GD'
    docs.push({
      id: `receipt:${rec.receiptId}`,
      kind: 'BODEGA_RECEIPT',
      receiptId: rec.receiptId,
      documentType: rec.documentType || 'DOC',
      folio: rec.documentFolio ?? 'S/F',
      date: rec.documentDate ?? rec.receivedDate ?? null,
      receiptLabel: rec.receiptNumber ?? rec.receiptId.slice(0, 8),
      purchaseOrderLabel: rec.purchaseOrderCorrelative ?? null,
      relation: isGd ? 'Guía vinculada (Bodega)' : 'Recepción FA (Bodega)',
      hasAttachment: Boolean(rec.hasAttachmentInBodega),
    })
  }

  return docs
}
