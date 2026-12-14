export interface LinkableInvoiceCandidate {
  candidate_key: string
  invoice_folio: string
  dte_code: '33' | '34' | null
  issue_date: string | null
  supplier_id: string
  supplier_name: string
  supplier_rut: string | null
  invoice_receipt_id: string | null
  invoice_receipt_ids: string[]
  invoice_receipt_numbers: string[]
  cxp_invoice_id: string | null
  cxp_validation_status: string | null
  bsale_third_party_document_id: string | null
  source_kind: 'RECEIPT' | 'CXP' | 'BSALE'
  is_ambiguous: boolean
  purchase_order_ids: string[]
  purchase_order_correlatives: string[]
  is_same_purchase_order: boolean
  total_amount: number | null
  has_attachment: boolean
  linked_guide_count: number
}

export interface LinkableGuideCandidate {
  guide_receipt_id: string
  receipt_number: string
  guide_folio: string | null
  document_date: string | null
  received_at: string | null
  supplier_id: string
  supplier_name: string
  purchase_order_id: string
  purchase_order_correlative: string
  is_same_purchase_order: boolean
  receipt_total_gross: number | null
  has_attachment: boolean
}

export interface ReceiptDocumentLinkInput {
  guide_receipt_id?: string | null
  invoice_receipt_id?: string | null
  cxp_invoice_id?: string | null
  bsale_third_party_document_id?: string | null
  invoice_folio?: string | null
  invoice_dte_code?: '33' | '34' | null
  link_source?: 'DURING_GD_RECEIPT' | 'DURING_FA_RECEIPT' | 'POST_RECEIPT'
  notes?: string | null
}

export interface ReceiptLinkedInvoiceInfo {
  id: string
  invoice_folio: string
  invoice_dte_code: '33' | '34' | null
  invoice_date: string | null
  invoice_receipt_id: string | null
  cxp_invoice_id: string | null
  bsale_third_party_document_id: string | null
  link_source: string
  created_at: string
}

export interface ReceiptLinkedGuideInfo {
  id: string
  guide_receipt_id: string
  receipt_number: string
  guide_folio: string | null
  document_date: string | null
  purchase_order_id: string
  purchase_order_correlative: string | null
  receipt_total_gross?: number | null
  link_source: string
  created_at: string
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim())
}

export function normalizeReceiptDocumentFolio(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^[0-9]+$/.test(trimmed)) return null
  const normalized = trimmed.replace(/^0+([0-9])/, '$1')
  return /^(0|[1-9][0-9]*)$/.test(normalized) ? normalized : null
}

export function normalizeDteCode(raw: string | null | undefined): '33' | '34' | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed === '33' || trimmed === '34' ? trimmed : null
}

export function redactInvoiceCandidateAmounts(
  candidates: LinkableInvoiceCandidate[],
  canViewAmounts: boolean,
): LinkableInvoiceCandidate[] {
  if (canViewAmounts) return candidates
  return candidates.map(c => ({ ...c, total_amount: null }))
}

export function redactGuideCandidateAmounts(
  candidates: LinkableGuideCandidate[],
  canViewAmounts: boolean,
): LinkableGuideCandidate[] {
  if (canViewAmounts) return candidates
  return candidates.map(c => ({ ...c, receipt_total_gross: null }))
}

export function validatePostReceiptLinkInputs(
  links: ReceiptDocumentLinkInput[],
):
  | {
      ok: true
      normalized: Array<{
        guide_receipt_id: string
        invoice_receipt_id: string | null
        cxp_invoice_id: string | null
        bsale_third_party_document_id: string | null
        invoice_folio: string
        invoice_dte_code: '33' | '34' | null
        link_source: 'DURING_GD_RECEIPT' | 'DURING_FA_RECEIPT' | 'POST_RECEIPT'
        notes: string | null
      }>
    }
  | { ok: false; error: string } {
  if (!Array.isArray(links) || links.length === 0) {
    return { ok: false, error: 'Debe seleccionar al menos un documento para vincular.' }
  }
  if (links.length > 50) {
    return { ok: false, error: 'No se pueden vincular más de 50 guías en una sola operación.' }
  }

  const seenGuides = new Set<string>()
  const normalized: Array<{
    guide_receipt_id: string
    invoice_receipt_id: string | null
    cxp_invoice_id: string | null
    bsale_third_party_document_id: string | null
    invoice_folio: string
    invoice_dte_code: '33' | '34' | null
    link_source: 'DURING_GD_RECEIPT' | 'DURING_FA_RECEIPT' | 'POST_RECEIPT'
    notes: string | null
  }> = []

  for (const item of links) {
    if (!isValidUuid(item.guide_receipt_id)) {
      return { ok: false, error: 'Identificador de guía de despacho inválido.' }
    }
    const guideId = item.guide_receipt_id.trim()
    if (seenGuides.has(guideId)) {
      return { ok: false, error: 'La selección contiene guías de despacho duplicadas.' }
    }
    seenGuides.add(guideId)

    const invoiceReceiptId = item.invoice_receipt_id ? item.invoice_receipt_id.trim() : null
    const cxpInvoiceId = item.cxp_invoice_id ? item.cxp_invoice_id.trim() : null
    const bsaleDocId = item.bsale_third_party_document_id
      ? item.bsale_third_party_document_id.trim()
      : null

    if (invoiceReceiptId && !isValidUuid(invoiceReceiptId)) {
      return { ok: false, error: 'Identificador de recepción de factura inválido.' }
    }
    if (cxpInvoiceId && !isValidUuid(cxpInvoiceId)) {
      return { ok: false, error: 'Identificador de factura CxP inválido.' }
    }
    if (bsaleDocId && !isValidUuid(bsaleDocId)) {
      return { ok: false, error: 'Identificador de documento Bsale inválido.' }
    }
    if (!invoiceReceiptId && !cxpInvoiceId && !bsaleDocId) {
      return { ok: false, error: 'Debe seleccionar una factura existente de recepción, CxP o Bsale.' }
    }
    if (invoiceReceiptId && invoiceReceiptId === guideId) {
      return { ok: false, error: 'Una recepción no puede vincularse consigo misma.' }
    }

    const folio = normalizeReceiptDocumentFolio(item.invoice_folio)
    if (!folio) {
      return { ok: false, error: 'El folio de la factura destino debe ser numérico.' }
    }

    if (item.invoice_dte_code != null && normalizeDteCode(item.invoice_dte_code) === null) {
      return { ok: false, error: 'El tipo DTE debe ser 33 o 34.' }
    }

    normalized.push({
      guide_receipt_id: guideId,
      invoice_receipt_id: invoiceReceiptId,
      cxp_invoice_id: cxpInvoiceId,
      bsale_third_party_document_id: bsaleDocId,
      invoice_folio: folio,
      invoice_dte_code: normalizeDteCode(item.invoice_dte_code),
      link_source: item.link_source ?? 'POST_RECEIPT',
      notes: item.notes?.trim() ? item.notes.trim().slice(0, 500) : null,
    })
  }

  return { ok: true, normalized }
}

export function validateUnlinkReason(reason: string | null | undefined): { ok: true; reason: string } | { ok: false; error: string } {
  const trimmed = typeof reason === 'string' ? reason.trim() : ''
  if (trimmed.length < 3) {
    return { ok: false, error: 'Debe ingresar un motivo obligatorio (mínimo 3 caracteres) para desvincular.' }
  }
  return { ok: true, reason: trimmed.slice(0, 500) }
}

export function deduplicateInvoiceCandidates(candidates: LinkableInvoiceCandidate[]): LinkableInvoiceCandidate[] {
  const byKey = new Map<string, LinkableInvoiceCandidate>()
  for (const c of candidates) {
    const key = c.candidate_key || `${c.dte_code ?? 'FA'}:${c.invoice_folio}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, {
        ...c,
        invoice_receipt_ids: Array.from(new Set(c.invoice_receipt_ids ?? [])),
        invoice_receipt_numbers: Array.from(new Set(c.invoice_receipt_numbers ?? [])),
        purchase_order_ids: Array.from(new Set(c.purchase_order_ids ?? [])),
        purchase_order_correlatives: Array.from(new Set(c.purchase_order_correlatives ?? [])),
      })
      continue
    }
    byKey.set(key, {
      ...existing,
      invoice_receipt_id: existing.invoice_receipt_id ?? c.invoice_receipt_id,
      cxp_invoice_id: existing.cxp_invoice_id ?? c.cxp_invoice_id,
      bsale_third_party_document_id: existing.bsale_third_party_document_id ?? c.bsale_third_party_document_id,
      invoice_receipt_ids: Array.from(new Set([...existing.invoice_receipt_ids, ...(c.invoice_receipt_ids ?? [])])),
      invoice_receipt_numbers: Array.from(new Set([...existing.invoice_receipt_numbers, ...(c.invoice_receipt_numbers ?? [])])),
      purchase_order_ids: Array.from(new Set([...existing.purchase_order_ids, ...(c.purchase_order_ids ?? [])])),
      purchase_order_correlatives: Array.from(new Set([...existing.purchase_order_correlatives, ...(c.purchase_order_correlatives ?? [])])),
      is_same_purchase_order: existing.is_same_purchase_order || c.is_same_purchase_order,
      has_attachment: existing.has_attachment || c.has_attachment,
      is_ambiguous: existing.is_ambiguous || c.is_ambiguous,
    })
  }
  return [...byKey.values()]
}

export function filterLinkableInvoiceCandidatesLocal(
  candidates: LinkableInvoiceCandidate[],
  query: string,
): LinkableInvoiceCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return candidates
  return candidates.filter(c =>
    c.invoice_folio.toLowerCase().includes(q)
    || (c.dte_code ?? '').toLowerCase().includes(q)
    || c.purchase_order_correlatives.some(po => po.toLowerCase().includes(q))
    || c.invoice_receipt_numbers.some(rec => rec.toLowerCase().includes(q))
  )
}

export function filterLinkableGuideCandidatesLocal(
  candidates: LinkableGuideCandidate[],
  query: string,
): LinkableGuideCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return candidates
  return candidates.filter(c =>
    (c.guide_folio ?? '').toLowerCase().includes(q)
    || c.receipt_number.toLowerCase().includes(q)
    || c.purchase_order_correlative.toLowerCase().includes(q)
  )
}
