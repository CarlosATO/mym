export type ReceiptSearchDocument = {
  document_type: string | null
  document_number: string | null
  receipt_numbers: string[]
}

export type ReceiptSearchFields = {
  correlative: string | null
  supplier_name: string | null
  supplier_rut: string | null
  warehouse_name: string | null
  receipt_numbers: string[]
  latest_receipt_number: string | null
  receipt_documents: ReceiptSearchDocument[]
}

export function normalizeReceiptSearchValue(value: unknown) {
  return String(value ?? '').toLocaleLowerCase('es-CL').replace(/[^\p{L}\p{N}]/gu, '')
}

export function matchesReceiptSearch(fields: ReceiptSearchFields, rawQuery: string) {
  const query = rawQuery.trim()
  if (!query) return true

  const prefix = query.match(/^(fa|gd)\s+(.+)$/i)
  if (prefix) {
    const documentType = prefix[1].toUpperCase()
    const documentQuery = normalizeReceiptSearchValue(prefix[2])
    return fields.receipt_documents.some(document =>
      String(document.document_type ?? '').trim().toUpperCase() === documentType
      && normalizeReceiptSearchValue(document.document_number).includes(documentQuery),
    )
  }

  const normalizedQuery = normalizeReceiptSearchValue(query)
  if (!normalizedQuery) return false
  const values = [
    fields.correlative,
    fields.supplier_name,
    fields.supplier_rut,
    fields.warehouse_name,
    ...fields.receipt_numbers,
    fields.latest_receipt_number,
    ...fields.receipt_documents.flatMap(document => [
      document.document_number,
      ...document.receipt_numbers,
    ]),
  ]
  return values.some(value => normalizeReceiptSearchValue(value).includes(normalizedQuery))
}
