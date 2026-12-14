'use client'

import React, { Fragment, useEffect, useMemo, useState } from 'react'
import {
  attachReceiptDocument,
  getPurchaseOrderReceiptDetails,
  getPurchaseOrderReceiptInvoices,
  linkReceiptDocuments,
  unlinkReceiptDocument,
  type PurchaseOrderPending,
  type ReceiptInvoiceSummary,
} from '@/app/actions/logistica/recepciones'
import { formatCivilDate } from '@/lib/datetime'
import { erpInputClass } from '@/lib/form-styles'
import { receiptItemSku } from '@/lib/logistica/receipt-display'
import { formatCommercialPrice, formatReceiptMoney } from '@/lib/logistica/receipt-economics'
import type {
  LinkableGuideCandidate,
  LinkableInvoiceCandidate,
  ReceiptLinkedGuideInfo,
  ReceiptLinkedInvoiceInfo,
} from '@/lib/logistica/receipt-document-links'
import { cn } from '@/lib/utils'
import * as LucideIcons from 'lucide-react'
import { toast } from 'sonner'
import { ReceiptDocumentViewerModal } from './receipt-document-viewer-modal'
import { ReceiptDocumentLinkPicker } from './receipt-document-link-picker'
import { RegisteredDocumentsPanel } from './registered-documents-panel'
import { BsaleStatus } from './recepciones-panel'
import {
  fetchReceiptDetailCached,
  fetchReceiptInvoicesCached,
  getCachedReceiptInvoices,
  invalidateReceiptDocumentLinkCaches,
  invalidateReceiptPoCache,
} from './receipt-cache'

interface ReceiptDocumentRecord {
  id: string
  document_type?: string | null
  document_number?: string | null
  file_name?: string | null
  has_file?: boolean
}

interface ReceiptRecord {
  id: string
  receipt_number?: string | null
  document_type?: string | null
  document_number?: string | null
  received_at?: string | null
  notes?: string | null
  receiving_type?: string | null
  receipt_total_net?: number | null
  receipt_total_tax?: number | null
  receipt_total_gross?: number | null
  receipt_documents?: ReceiptDocumentRecord[]
  linked_invoice?: ReceiptLinkedInvoiceInfo | null
  linked_guides?: ReceiptLinkedGuideInfo[]
  bsale?: unknown
}

interface ReceiptItemRecord {
  id: string
  receipt_id: string
  purchase_order_item_id: string
  condition?: string | null
  quantity_received?: number | null
  lot_number?: string | null
  expiration_date?: string | null
  notes?: string | null
  unit_cost?: number | null
  net_amount?: number | null
  gross_amount?: number | null
  locations?: { name?: string | null; code?: string | null } | null
}

interface PoLineItem {
  id: string
  sku?: string | null
  product_sku?: string | null
  product_description?: string | null
  item_type?: string | null
  quantity?: number | null
  quantity_received?: number | null
  accounted_quantity_before?: number | null
  unit_price?: number | null
  commercial_unit_price_snapshot?: number | null
  purchase_unit_snapshot?: string | null
  purchase_unit_factor_snapshot?: number | null
  commercial_quantity?: number | null
}

interface ReceiptDetailData {
  po: {
    id?: string
    supplier_id?: string | null
    correlative?: string
    supplier_name?: string
    supplier_rut?: string | null
    supplier_address?: string | null
    supplier_contact?: string | null
    supplier_phone?: string | null
    warehouse_name?: string | null
    is_commercial?: boolean | null
    po_type?: string | null
  }
  items?: PoLineItem[]
  receipts?: ReceiptRecord[]
  receiptItems?: ReceiptItemRecord[]
  canUnlinkDocumentLinks?: boolean
}

interface ReceiptConsultationViewProps {
  summary: PurchaseOrderPending
  cacheScope: string
  cachedDetail: ReceiptDetailData | null
  onClose: () => void
  onDetailLoaded: (poId: string, data: ReceiptDetailData) => void
  onOpenOperationalPdf: (poId: string) => void
  canViewEconomics: boolean
}

function fmtQuantity(value: number | null | undefined) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('es-CL', { minimumFractionDigits: 0, maximumFractionDigits: 4 })
}

function conditionLabel(condition: string | null | undefined) {
  switch (condition) {
    case 'CONFORME':
      return { text: 'Conforme', cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' }
    case 'DANADO':
      return { text: 'Dañado', cls: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400' }
    case 'RECHAZADO':
      return { text: 'Rechazado', cls: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400' }
    case 'FALTANTE':
      return { text: 'Faltante', cls: 'border-slate-500/30 bg-slate-500/10 text-slate-600 dark:text-slate-300' }
    default:
      return { text: condition || '—', cls: 'border-theme-border bg-theme-text/[0.04] text-theme-text-muted' }
  }
}

export function ReceiptConsultationView({
  summary,
  cacheScope,
  cachedDetail,
  onClose,
  onDetailLoaded,
  onOpenOperationalPdf,
  canViewEconomics,
}: ReceiptConsultationViewProps) {
  const [detail, setDetail] = useState<ReceiptDetailData | null>(cachedDetail)
  const [loading, setLoading] = useState(!cachedDetail)
  const [registeredInvoices, setRegisteredInvoices] = useState<ReceiptInvoiceSummary[]>(
    () => getCachedReceiptInvoices(cacheScope, summary.id) ?? [],
  )
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null)
  const [selectedReceiptId, setSelectedReceiptId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [openNotesKey, setOpenNotesKey] = useState<string | null>(null)
  const [documentToView, setDocumentToView] = useState<{
    id: string
    document_type?: string | null
    document_number?: string | null
    file_name?: string | null
  } | null>(null)

  // Authorized administrative attachment state (no physical receipt modification)
  const [attachReceiptId, setAttachReceiptId] = useState<string | null>(null)
  const [attachFile, setAttachFile] = useState<File | null>(null)
  const [attachNotes, setAttachNotes] = useState('')
  const [uploadingDocument, setUploadingDocument] = useState(false)

  // Post-receipt documental linking state (no physical receipt reopening)
  const [linkReceiptId, setLinkReceiptId] = useState<string | null>(null)
  const [selectedPostInvoice, setSelectedPostInvoice] = useState<LinkableInvoiceCandidate | null>(null)
  const [selectedPostGuides, setSelectedPostGuides] = useState<LinkableGuideCandidate[]>([])
  const [savingLinks, setSavingLinks] = useState(false)
  const [unlinkTarget, setUnlinkTarget] = useState<{ linkId: string; label: string; affectedPoIds: string[] } | null>(null)
  const [unlinkReason, setUnlinkReason] = useState('')
  const [unlinking, setUnlinking] = useState(false)

  useEffect(() => {
    let active = true
    const hasWarmDetail = Boolean(cachedDetail)
    fetchReceiptDetailCached(
      cacheScope,
      summary.id,
      () => getPurchaseOrderReceiptDetails(summary.id) as Promise<ReceiptDetailData | null>,
      hasWarmDetail,
    ).then(res => {
      if (!active) return
      if (res) {
        setDetail(res)
        onDetailLoaded(summary.id, res)
      }
      setLoading(false)
    })

    const hasWarmInvoices = getCachedReceiptInvoices(cacheScope, summary.id) != null
    fetchReceiptInvoicesCached(
      cacheScope,
      summary.id,
      () => getPurchaseOrderReceiptInvoices(summary.id),
      hasWarmInvoices,
    )
      .then(invoices => {
        if (active) setRegisteredInvoices(invoices)
      })
      .catch(() => {
        if (active && !hasWarmInvoices) setRegisteredInvoices([])
      })

    return () => {
      active = false
    }
  }, [summary.id, cacheScope]) // eslint-disable-line react-hooks/exhaustive-deps

  const receipts = useMemo<ReceiptRecord[]>(() => detail?.receipts ?? [], [detail])
  const allReceiptItems = useMemo<ReceiptItemRecord[]>(() => detail?.receiptItems ?? [], [detail])
  const isMultipleReceipts = receipts.length > 1

  const selectedReceipt = useMemo(
    () => (selectedReceiptId ? receipts.find(r => r.id === selectedReceiptId) ?? null : null),
    [receipts, selectedReceiptId],
  )

  const selectedInvoice = useMemo(
    () => (selectedInvoiceId ? registeredInvoices.find(inv => inv.id === selectedInvoiceId) ?? null : null),
    [registeredInvoices, selectedInvoiceId],
  )

  const receiptNumberById = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of receipts) {
      if (r.id && r.receipt_number) map.set(r.id, r.receipt_number)
    }
    return map
  }, [receipts])

  const invoiceNumbersByItemId = useMemo(() => {
    const numbers = new Map<string, string[]>()
    for (const invoice of registeredInvoices) {
      if (!invoice.document_number) continue
      const label = `${invoice.document_type} ${invoice.document_number}`
      for (const itemId of invoice.purchase_order_item_ids) {
        const current = numbers.get(itemId) ?? []
        if (!current.includes(label)) numbers.set(itemId, [...current, label])
      }
    }
    return numbers
  }, [registeredInvoices])

  const receiptItemsByPoItemId = useMemo(() => {
    const map = new Map<string, ReceiptItemRecord[]>()
    for (const ri of allReceiptItems) {
      if (selectedReceipt && ri.receipt_id !== selectedReceipt.id) continue
      const key = ri.purchase_order_item_id
      if (!key) continue
      const list = map.get(key) ?? []
      list.push(ri)
      map.set(key, list)
    }
    return map
  }, [allReceiptItems, selectedReceipt])

  const visibleItems = useMemo(() => {
    const items: PoLineItem[] = detail?.items ?? []
    const indexed = items.map((item, originalIndex) => ({ item, originalIndex }))
    const receiptFiltered = selectedReceipt
      ? indexed.filter(({ item }) => (receiptItemsByPoItemId.get(item.id)?.length ?? 0) > 0)
      : indexed
    const invoiceFiltered = selectedInvoice
      ? receiptFiltered.filter(({ item }) => selectedInvoice.purchase_order_item_ids.includes(item.id))
      : receiptFiltered
    const query = searchQuery.trim().toLocaleLowerCase('es-CL')
    if (!query) return invoiceFiltered
    return invoiceFiltered.filter(({ item }) =>
      [receiptItemSku(item), item.product_description].some(v => (v ?? '').toLocaleLowerCase('es-CL').includes(query)),
    )
  }, [detail, selectedReceipt, receiptItemsByPoItemId, selectedInvoice, searchQuery])

  const historicalSummary = useMemo(() => {
    const scopeReceipts = selectedReceipt ? [selectedReceipt] : receipts
    let net: number | null = null
    let tax: number | null = null
    let gross: number | null = null

    for (const r of scopeReceipts) {
      if (r.receipt_total_net != null && Number.isFinite(Number(r.receipt_total_net))) {
        net = (net ?? 0) + Number(r.receipt_total_net)
      }
      if (r.receipt_total_tax != null && Number.isFinite(Number(r.receipt_total_tax))) {
        tax = (tax ?? 0) + Number(r.receipt_total_tax)
      }
      if (r.receipt_total_gross != null && Number.isFinite(Number(r.receipt_total_gross))) {
        gross = (gross ?? 0) + Number(r.receipt_total_gross)
      }
    }
    return { net, tax, gross, count: scopeReceipts.length }
  }, [receipts, selectedReceipt])

  async function handleAttachDocument() {
    if (!attachReceiptId || !attachFile || uploadingDocument) return
    const formData = new FormData()
    formData.set('receipt_id', attachReceiptId)
    formData.set('notes', attachNotes)
    formData.set('file', attachFile)
    setUploadingDocument(true)
    try {
      const result = await attachReceiptDocument(formData)
      if ('error' in result) {
        toast.error(result.error)
        return
      }
      const nextDetail = detail
        ? {
            ...detail,
            receipts: (detail.receipts ?? []).map(receipt =>
              receipt.id === attachReceiptId
                ? { ...receipt, receipt_documents: [...(receipt.receipt_documents ?? []), result.document] }
                : receipt,
            ),
          }
        : null
      if (nextDetail) {
        invalidateReceiptPoCache(summary.id)
        setDetail(nextDetail)
        onDetailLoaded(summary.id, nextDetail)
      }
      setAttachReceiptId(null)
      setAttachFile(null)
      setAttachNotes('')
      toast.success('Documento adjuntado correctamente.')
    } catch (error) {
      console.error('Error attaching receipt document:', error)
      toast.error('No se pudo adjuntar el documento.')
    } finally {
      setUploadingDocument(false)
    }
  }

  function refreshDetails() {
    invalidateReceiptPoCache(summary.id)
    fetchReceiptDetailCached(
      cacheScope,
      summary.id,
      () => getPurchaseOrderReceiptDetails(summary.id) as Promise<ReceiptDetailData | null>,
      true,
    ).then(typed => {
      if (typed) {
        setDetail(typed)
        onDetailLoaded(summary.id, typed)
      }
    })
    fetchReceiptInvoicesCached(
      cacheScope,
      summary.id,
      () => getPurchaseOrderReceiptInvoices(summary.id),
      true,
    ).then(invoices => {
      setRegisteredInvoices(invoices)
    }).catch(() => {})
  }

  async function handleSavePostLinks(rec: ReceiptRecord) {
    if (savingLinks) return
    const isGd = rec.document_type === 'GD'
    const isFa = rec.document_type === 'FA'
    if (isGd && !selectedPostInvoice) return
    if (isFa && selectedPostGuides.length === 0) return

    const links = isGd && selectedPostInvoice
      ? [{
          guide_receipt_id: rec.id,
          invoice_receipt_id: selectedPostInvoice.invoice_receipt_id,
          cxp_invoice_id: selectedPostInvoice.cxp_invoice_id,
          bsale_third_party_document_id: selectedPostInvoice.bsale_third_party_document_id,
          invoice_folio: selectedPostInvoice.invoice_folio,
          invoice_dte_code: selectedPostInvoice.dte_code,
          link_source: 'POST_RECEIPT' as const,
        }]
      : selectedPostGuides.map(guide => ({
          guide_receipt_id: guide.guide_receipt_id,
          invoice_receipt_id: rec.id,
          invoice_folio: rec.document_number ?? '',
          link_source: 'POST_RECEIPT' as const,
        }))

    setSavingLinks(true)
    try {
      const result = await linkReceiptDocuments({
        links,
        idempotencyKey: crypto.randomUUID(),
      })
      if (!result.success) {
        toast.error(result.error || 'No se pudo registrar la vinculación documental.')
        return
      }

      const affectedPoIds = [
        summary.id,
        ...(selectedPostInvoice?.purchase_order_ids ?? []),
        ...selectedPostGuides.map(g => g.purchase_order_id),
      ]
      invalidateReceiptDocumentLinkCaches(affectedPoIds)
      setLinkReceiptId(null)
      setSelectedPostInvoice(null)
      setSelectedPostGuides([])
      refreshDetails()
      toast.success(
        result.idempotent
          ? 'La vinculación documental ya se encontraba registrada.'
          : 'Vinculación documental registrada correctamente.',
      )
    } catch (error) {
      console.error('Error linking receipt documents:', error)
      toast.error('No se pudo guardar la vinculación documental.')
    } finally {
      setSavingLinks(false)
    }
  }

  async function handleUnlinkDocument() {
    if (!unlinkTarget || unlinking) return
    setUnlinking(true)
    try {
      const result = await unlinkReceiptDocument({
        linkId: unlinkTarget.linkId,
        reason: unlinkReason,
      })
      if (!result.success) {
        toast.error(result.error || 'No se pudo desvincular el documento.')
        return
      }
      invalidateReceiptDocumentLinkCaches([summary.id, ...unlinkTarget.affectedPoIds])
      setUnlinkTarget(null)
      setUnlinkReason('')
      refreshDetails()
      toast.success('Vinculación desactivada conservando el historial.')
    } catch (error) {
      console.error('Error unlinking receipt document:', error)
      toast.error('No se pudo desvincular el documento.')
    } finally {
      setUnlinking(false)
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[400px] flex-col items-center justify-center space-y-3 bg-theme-bg">
        <LucideIcons.Loader2 className="h-8 w-8 animate-spin text-theme-accent" />
        <p className="text-xs text-theme-text-muted">Cargando detalle histórico de la recepción...</p>
      </div>
    )
  }

  if (!detail) {
    return (
      <div className="flex min-h-[300px] flex-col items-center justify-center gap-3 bg-theme-bg p-6">
        <p className="text-sm text-theme-text-muted">No se pudo cargar el detalle de la recepción.</p>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex items-center gap-1.5 rounded-lg border border-theme-border bg-theme-surface px-3 py-1.5 text-xs font-semibold text-theme-text hover:bg-theme-text/5"
        >
          <LucideIcons.ArrowLeft className="h-3.5 w-3.5 text-theme-accent" />
          Volver a Recepciones
        </button>
      </div>
    )
  }

  const po = detail.po
  const isCommercialOrder = Boolean(po?.is_commercial)
  const isServiceOnly = po?.po_type === 'SERVICIOS'
  const receivingType = receipts[0]?.receiving_type ?? (isServiceOnly ? 'OFFICE' : 'WAREHOUSE')
  const colCount = canViewEconomics ? 14 : 11

  return (
    <div className="w-full space-y-1.5 px-3 pb-3 md:px-4 animate-in fade-in duration-200">
      {/* Top sticky action bar (matching Registrar Recepción) */}
      <div className="sticky top-12 z-30 flex flex-col justify-between gap-2 border-b border-theme-border bg-theme-bg py-1.5 md:h-12 md:flex-row md:items-center">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => onOpenOperationalPdf(summary.id)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-theme-border bg-theme-surface px-2.5 py-1.5 text-[11px] font-semibold text-theme-text transition-all hover:bg-theme-text/5 shrink-0"
          >
            <LucideIcons.FileText className="h-3.5 w-3.5 text-theme-accent" /> Ver PDF OC
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg border border-theme-border bg-theme-surface hover:bg-theme-text/5 text-theme-text transition-colors shrink-0"
            title="Volver a Recepciones"
            aria-label="Volver a Recepciones"
          >
            <LucideIcons.ArrowLeft className="w-4 h-4 text-theme-accent" />
          </button>
          <div className="min-w-0">
            <h1 className="text-base font-bold text-theme-text flex flex-wrap items-center gap-2 leading-tight">
              <span>Consultar recepción</span>
              <span className="text-theme-accent font-mono">{po.correlative}</span>
              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                <LucideIcons.CheckCircle2 className="h-3 w-3" /> Recibida
              </span>
              {isCommercialOrder && (
                <span className="rounded border border-theme-accent/30 bg-theme-accent/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-accent">
                  OC Comercial
                </span>
              )}
              <span className="rounded border border-theme-border bg-theme-text/[0.04] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-theme-text-muted">
                Solo lectura
              </span>
            </h1>
            <p className="text-[11px] text-theme-text-muted leading-tight truncate">
              Fecha OC: {formatCivilDate(summary.issue_date)} · {receipts.length} {receipts.length === 1 ? 'recepción registrada' : 'recepciones registradas'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-theme-border bg-theme-surface hover:bg-theme-text/5 text-[11px] font-semibold text-theme-text transition-all"
          >
            <LucideIcons.ArrowLeft className="w-3.5 h-3.5 text-theme-accent" />
            Volver a Recepciones
          </button>
        </div>
      </div>

      {/* Metadata layout grid: Supplier and Registered Receipts / Documents (scrolls out of view) */}
      <div className="grid grid-cols-1 items-start gap-2 lg:items-stretch lg:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        {/* Left: Supplier Info */}
        <div className="rounded-xl border border-theme-border bg-theme-surface/50 p-2.5 text-xs">
          <h3 className="font-bold text-theme-text uppercase tracking-wider text-[10px] border-b border-theme-border/60 pb-1 flex items-center gap-1.5">
            <LucideIcons.FileText className="w-3.5 h-3.5 text-theme-accent" />
            Información del Proveedor
          </h3>
          <div className="grid grid-cols-2 items-start gap-x-3 gap-y-1.5 pt-1.5 xl:grid-cols-3">
            <div>
              <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Proveedor</span>
              <p className="mt-0.5 break-words text-sm font-bold text-theme-text" title={po.supplier_name}>{po.supplier_name}</p>
              {po.supplier_rut && <p className="mt-0.5 text-[10px] text-theme-text-muted">RUT {po.supplier_rut}</p>}
            </div>
            {po.supplier_address && !isServiceOnly && (
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Dirección</span>
                <p className="mt-0.5 break-words font-medium text-theme-text" title={po.supplier_address}>{po.supplier_address}</p>
              </div>
            )}
            <div className="grid grid-cols-2 gap-x-3 gap-y-1">
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Contacto</span>
                <p className="mt-0.5 break-words font-medium text-theme-text">{po.supplier_contact || 'No registra'}</p>
              </div>
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Teléfono</span>
                <p className="mt-0.5 break-words font-medium text-theme-text">{po.supplier_phone || 'No registra'}</p>
              </div>
            </div>
            {!isServiceOnly && (
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Bodega Ingreso</span>
                <p className="mt-0.5 break-words font-semibold text-theme-text">{po.warehouse_name || summary.warehouse_name || 'Sin bodega'}</p>
              </div>
            )}
            <div>
              <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Tipo Recepción</span>
              <p className="mt-0.5 font-semibold text-theme-text">
                {receivingType === 'WAREHOUSE' ? 'Física (Bodega)' : 'Administrativa (Oficina)'}
              </p>
            </div>
          </div>
        </div>

        {/* Right: Registered Receipts, Attachments & Invoices */}
        <div className="min-w-0 space-y-2">
          <div className="rounded-xl border border-theme-border bg-theme-surface/50 p-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border/60 pb-1">
              <h3 className="font-bold text-theme-text uppercase tracking-wider text-[10px] flex items-center gap-1.5">
                <LucideIcons.ClipboardCheck className="w-3.5 h-3.5 text-theme-accent" />
                Recepciones Registradas y Documentos Asociados
              </h3>
              {isMultipleReceipts && (
                <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filtrar por recepción">
                  <button
                    type="button"
                    onClick={() => setSelectedReceiptId(null)}
                    className={cn(
                      'rounded px-2 py-0.5 text-[10px] font-semibold transition-colors',
                      !selectedReceiptId ? 'bg-theme-accent text-white' : 'bg-theme-text/5 text-theme-text-muted hover:text-theme-text',
                    )}
                  >
                    Todas ({receipts.length})
                  </button>
                  {receipts.map(rec => (
                    <button
                      key={rec.id}
                      type="button"
                      onClick={() => setSelectedReceiptId(prev => (prev === rec.id ? null : rec.id))}
                      className={cn(
                        'rounded px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors',
                        selectedReceiptId === rec.id ? 'bg-theme-accent text-white' : 'bg-theme-text/5 text-theme-text-muted hover:text-theme-text',
                      )}
                    >
                      {rec.receipt_number}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="mt-1.5 space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
              {receipts.map(rec => {
                const documents = Array.isArray(rec.receipt_documents) ? rec.receipt_documents : []
                return (
                  <div
                    key={rec.id}
                    className={cn(
                      'rounded-lg border px-2.5 py-1.5 transition-colors',
                      selectedReceiptId === rec.id
                        ? 'border-theme-accent/50 bg-theme-accent/[0.04]'
                        : 'border-theme-border/60 bg-theme-surface',
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] font-bold text-theme-accent">{rec.receipt_number}</span>
                        <span className="text-[10px] text-theme-text-muted">
                          {rec.received_at ? new Date(rec.received_at).toLocaleDateString('es-CL') : '—'}
                        </span>
                      </div>
                      {canViewEconomics && rec.receipt_total_gross != null && (
                        <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
                          {formatReceiptMoney(Number(rec.receipt_total_gross), { alwaysShowCents: isCommercialOrder })}
                        </span>
                      )}
                    </div>

                    <BsaleStatus receipt={rec} canViewEconomics={canViewEconomics} onRefresh={refreshDetails} />

                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {documents.map(doc => (
                        <div key={doc.id} className="inline-flex max-w-full items-center gap-1.5 rounded border border-theme-border/60 bg-theme-text/[0.02] px-1.5 py-0.5 text-[10px] text-theme-text-muted">
                          <LucideIcons.Paperclip className="h-2.5 w-2.5 shrink-0" />
                          <span className="max-w-[180px] truncate" title={doc.file_name || undefined}>
                            {[doc.document_type, doc.document_number].filter(Boolean).join(' ') || 'Documento'}
                            {doc.file_name ? ` · ${doc.file_name}` : ''}
                          </span>
                          {doc.has_file && (
                            <button
                              type="button"
                              onClick={() => setDocumentToView({
                                id: doc.id,
                                document_type: doc.document_type,
                                document_number: doc.document_number,
                                file_name: doc.file_name,
                              })}
                              className="shrink-0 font-semibold text-theme-accent hover:underline"
                            >
                              Ver documento
                            </button>
                          )}
                        </div>
                      ))}

                      {attachReceiptId === rec.id ? (
                        <div className="mt-1 w-full space-y-1.5 rounded-md border border-theme-accent/30 bg-theme-accent/[0.03] p-2">
                          <input
                            type="file"
                            accept="application/pdf,image/jpeg,image/png,image/webp"
                            onChange={e => setAttachFile(e.target.files?.[0] ?? null)}
                            className="block w-full text-[10px] text-theme-text-muted file:mr-2 file:rounded file:border-0 file:bg-theme-accent/10 file:px-2 file:py-1 file:text-[10px] file:font-semibold file:text-theme-accent"
                          />
                          <input
                            type="text"
                            value={attachNotes}
                            onChange={e => setAttachNotes(e.target.value)}
                            placeholder="Observación opcional del adjunto..."
                            maxLength={2000}
                            className={cn(erpInputClass, 'h-7 w-full text-[10px]')}
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={handleAttachDocument}
                              disabled={!attachFile || uploadingDocument}
                              className="rounded bg-theme-accent px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                            >
                              {uploadingDocument ? 'Guardando...' : 'Guardar documento'}
                            </button>
                            <button
                              type="button"
                              onClick={() => { setAttachReceiptId(null); setAttachFile(null); setAttachNotes('') }}
                              className="text-[10px] font-semibold text-theme-text-muted hover:text-theme-text"
                            >
                              Cancelar
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setAttachReceiptId(rec.id)}
                          className="inline-flex items-center gap-1 text-[10px] font-semibold text-theme-accent hover:underline"
                        >
                          <LucideIcons.Paperclip className="h-2.5 w-2.5" /> Adjuntar documento
                        </button>
                      )}
                    </div>

                    {(rec.document_type === 'GD' || rec.document_type === 'FA') && (
                      <div className="mt-1.5 border-t border-theme-border/40 pt-1.5 space-y-1.5">
                        {rec.document_type === 'GD' && rec.linked_invoice && (
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="inline-flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                              <LucideIcons.Link2 className="h-2.5 w-2.5 shrink-0" />
                              <span>
                                GD {rec.document_number || '—'} → FA {rec.linked_invoice.invoice_folio}
                                {rec.linked_invoice.invoice_dte_code ? ` (DTE ${rec.linked_invoice.invoice_dte_code})` : ''}
                              </span>
                            </div>
                            {detail?.canUnlinkDocumentLinks && (
                              <button
                                type="button"
                                onClick={() => {
                                  setUnlinkTarget({
                                    linkId: rec.linked_invoice!.id,
                                    label: `FA ${rec.linked_invoice!.invoice_folio}`,
                                    affectedPoIds: [],
                                  })
                                  setUnlinkReason('')
                                }}
                                className="text-[10px] font-semibold text-red-600 hover:underline dark:text-red-400"
                              >
                                Desvincular
                              </button>
                            )}
                          </div>
                        )}

                        {rec.document_type === 'FA' && (rec.linked_guides?.length ?? 0) > 0 && (
                          <div className="flex flex-wrap items-center gap-1">
                            {rec.linked_guides!.map(guide => (
                              <span
                                key={guide.id}
                                className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
                              >
                                <LucideIcons.Link2 className="h-2.5 w-2.5 shrink-0" />
                                GD {guide.guide_folio ?? 'S/F'} ({guide.receipt_number})
                                {guide.purchase_order_correlative ? ` · ${guide.purchase_order_correlative}` : ''}
                                {detail?.canUnlinkDocumentLinks && (
                                  <button
                                    type="button"
                                    title="Desvincular guía"
                                    onClick={() => {
                                      setUnlinkTarget({
                                        linkId: guide.id,
                                        label: `GD ${guide.guide_folio ?? guide.receipt_number}`,
                                        affectedPoIds: [guide.purchase_order_id],
                                      })
                                      setUnlinkReason('')
                                    }}
                                    className="ml-0.5 rounded px-1 text-red-600 hover:bg-red-500/15 dark:text-red-400"
                                  >
                                    ×
                                  </button>
                                )}
                              </span>
                            ))}
                          </div>
                        )}

                        {unlinkTarget && (
                          (rec.linked_invoice?.id === unlinkTarget.linkId) ||
                          (rec.linked_guides?.some(g => g.id === unlinkTarget.linkId))
                        ) && (
                          <div className="space-y-1.5 rounded-md border border-red-500/30 bg-red-500/5 p-2">
                            <div className="text-[10px] font-semibold text-red-700 dark:text-red-300">
                              Desvincular {unlinkTarget.label} (se conservará historial)
                            </div>
                            <input
                              type="text"
                              value={unlinkReason}
                              onChange={e => setUnlinkReason(e.target.value)}
                              placeholder="Motivo obligatorio de desvinculación..."
                              maxLength={500}
                              className={cn(erpInputClass, 'h-7 w-full text-[10px]')}
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={handleUnlinkDocument}
                                disabled={unlinking || unlinkReason.trim().length < 3}
                                className="rounded bg-red-600 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                              >
                                {unlinking ? 'Desvinculando...' : 'Confirmar desvinculación'}
                              </button>
                              <button
                                type="button"
                                onClick={() => { setUnlinkTarget(null); setUnlinkReason('') }}
                                className="text-[10px] font-semibold text-theme-text-muted hover:text-theme-text"
                              >
                                Cancelar
                              </button>
                            </div>
                          </div>
                        )}

                        {detail?.po?.supplier_id && (
                          rec.document_type === 'FA' || (rec.document_type === 'GD' && !rec.linked_invoice)
                        ) && (
                          linkReceiptId === rec.id ? (
                            <div className="space-y-2 rounded-md border border-theme-accent/30 bg-theme-accent/[0.03] p-2">
                              {rec.document_type === 'GD' ? (
                                <ReceiptDocumentLinkPicker
                                  mode="SELECT_INVOICE"
                                  cacheScope={cacheScope}
                                  supplierId={detail.po.supplier_id}
                                  purchaseOrderId={summary.id}
                                  canViewAmounts={canViewEconomics}
                                  isCommercialOrder={isCommercialOrder}
                                  disabled={savingLinks}
                                  selectedInvoice={selectedPostInvoice}
                                  onSelectInvoice={setSelectedPostInvoice}
                                />
                              ) : (
                                <ReceiptDocumentLinkPicker
                                  mode="SELECT_GUIDES"
                                  cacheScope={cacheScope}
                                  supplierId={detail.po.supplier_id}
                                  purchaseOrderId={summary.id}
                                  canViewAmounts={canViewEconomics}
                                  isCommercialOrder={isCommercialOrder}
                                  disabled={savingLinks}
                                  selectedGuides={selectedPostGuides}
                                  onToggleGuide={guide =>
                                    setSelectedPostGuides(prev =>
                                      prev.some(g => g.guide_receipt_id === guide.guide_receipt_id)
                                        ? prev.filter(g => g.guide_receipt_id !== guide.guide_receipt_id)
                                        : [...prev, guide],
                                    )
                                  }
                                />
                              )}
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleSavePostLinks(rec)}
                                  disabled={
                                    savingLinks ||
                                    (rec.document_type === 'GD' ? !selectedPostInvoice : selectedPostGuides.length === 0)
                                  }
                                  className="rounded bg-theme-accent px-2.5 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                                >
                                  {savingLinks ? 'Vinculando...' : 'Guardar asociación'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setLinkReceiptId(null)
                                    setSelectedPostInvoice(null)
                                    setSelectedPostGuides([])
                                  }}
                                  className="text-[10px] font-semibold text-theme-text-muted hover:text-theme-text"
                                >
                                  Cancelar
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setLinkReceiptId(rec.id)
                                setSelectedPostInvoice(null)
                                setSelectedPostGuides([])
                              }}
                              className="inline-flex items-center gap-1 text-[10px] font-semibold text-theme-accent hover:underline"
                            >
                              <LucideIcons.Link2 className="h-2.5 w-2.5" />
                              {rec.document_type === 'GD' ? 'Asociar Factura' : 'Asociar Guías'}
                            </button>
                          )
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>

          <RegisteredDocumentsPanel
            cacheScope={cacheScope}
            poId={summary.id}
            supplierId={detail?.po?.supplier_id}
            documents={registeredInvoices}
            selectedDocumentId={selectedInvoiceId}
            onToggleFilter={id => setSelectedInvoiceId(prev => (prev === id ? null : id))}
            onViewDocument={doc => setDocumentToView({
              id: doc.id,
              document_type: doc.document_type,
              document_number: doc.document_number,
              file_name: doc.file_name,
            })}
            onDocumentsChanged={refreshDetails}
            canViewAmounts={canViewEconomics}
            isCommercialOrder={isCommercialOrder}
            canUnlinkDocumentLinks={Boolean(detail?.canUnlinkDocumentLinks)}
          />
        </div>
      </div>

      {/* Sticky Search & Filter Bar */}
      <div className="z-20 flex flex-wrap items-center gap-2 border-b border-theme-border/60 bg-theme-bg py-1.5 md:sticky md:top-24 md:h-11">
        <div className="relative w-full max-w-xs">
          <LucideIcons.Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-theme-text-muted pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="Buscar por SKU o producto..."
            aria-label="Buscar por SKU o producto"
            className={cn(erpInputClass, 'w-full h-8 rounded-lg pl-8 pr-8 text-xs')}
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-theme-text-muted hover:text-theme-text"
              title="Limpiar búsqueda"
            >
              <LucideIcons.X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {selectedReceipt && (
          <div className="flex items-center gap-1.5 rounded-lg border border-theme-accent/40 bg-theme-accent/10 px-2 py-1 text-[10px] font-semibold text-theme-accent">
            <LucideIcons.FileText className="h-3 w-3" />
            <span>Recepción {selectedReceipt.receipt_number}</span>
            <button type="button" onClick={() => setSelectedReceiptId(null)} className="rounded p-0.5 hover:bg-theme-accent/20" aria-label="Ver todas las recepciones">
              <LucideIcons.X className="h-3 w-3" />
            </button>
          </div>
        )}

        {selectedInvoice && (
          <div className="flex items-center gap-1.5 rounded-lg border border-theme-accent/40 bg-theme-accent/10 px-2 py-1 text-[10px] font-semibold text-theme-accent">
            <LucideIcons.Filter className="h-3 w-3" />
            <span>Factura {selectedInvoice.document_number || '—'}</span>
            <button type="button" onClick={() => setSelectedInvoiceId(null)} className="rounded p-0.5 hover:bg-theme-accent/20" aria-label="Quitar filtro de factura">
              <LucideIcons.X className="h-3 w-3" />
            </button>
          </div>
        )}

        <span className="text-[10px] text-theme-text-muted font-semibold">
          Mostrando {visibleItems.length} de {detail.items?.length ?? 0}
        </span>
      </div>

      {/* Read-Only 14-Column Table matching Registrar Recepción */}
      <div className="rounded-xl border border-theme-border bg-theme-surface shadow-sm">
        <table className="w-full text-xs text-left border-collapse">
          <thead>
            <tr className="border-b border-theme-border bg-theme-surface text-theme-text-muted font-bold text-[10px] uppercase tracking-wider whitespace-nowrap">
              <th className="py-2 px-2.5 w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">SKU</th>
              <th className="py-2 px-2.5 min-w-[210px] bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Descripción</th>
              <th className="py-2 px-2 text-right w-20 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Solicitado</th>
              <th className="py-2 px-2 text-right w-20 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Rec. acum.</th>
              <th className="py-2 px-2 text-right w-24 text-theme-accent bg-theme-surface border-b-2 border-b-theme-accent md:sticky md:top-[140px] md:z-10">
                {selectedReceipt ? 'Rec. en doc.' : 'Rec. histórica'}
              </th>
              <th className="py-2 px-2 w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Condición</th>
              <th className="py-2 px-2 w-28 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Ubicación</th>
              <th className="py-2 px-2 w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Lote</th>
              <th className="py-2 px-2 w-28 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Vencimiento</th>
              {canViewEconomics && (
                <th className="py-2 px-2 text-right w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">
                  {isCommercialOrder ? 'P. Comercial' : 'P. Unitario'}
                </th>
              )}
              {canViewEconomics && (
                <th className="py-2 px-2 text-right w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Monto Rec. Neto</th>
              )}
              {canViewEconomics && (
                <th className="py-2 px-2 text-right w-28 font-bold text-theme-text bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">
                  Total Rec. c/IVA
                </th>
              )}
              <th className="py-2 px-2 text-right w-28 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">
                Documentos asociados
              </th>
              <th className="py-2 px-2 text-center w-12 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Obs.</th>
            </tr>
          </thead>
          <tbody>
            {visibleItems.map(({ item, originalIndex }) => {
              const riList = receiptItemsByPoItemId.get(item.id) ?? []
              const primaryRi = riList[0] ?? null
              const totalScopeQty = riList.reduce((acc, ri) => acc + Number(ri.quantity_received || 0), 0)
              const totalScopeNet = riList.some(ri => ri.net_amount != null)
                ? riList.reduce((acc, ri) => acc + Number(ri.net_amount || 0), 0)
                : null
              const totalScopeGross = riList.some(ri => ri.gross_amount != null)
                ? riList.reduce((acc, ri) => acc + Number(ri.gross_amount || 0), 0)
                : null

              const qOrd = Number(item.quantity || 0)
              const qRec = Number(item.accounted_quantity_before ?? item.quantity_received ?? 0)
              const qPen = Math.max(0, qOrd - qRec)
              const isCommercialProduct = isCommercialOrder && item.item_type === 'PRODUCT' && item.purchase_unit_factor_snapshot != null
              const commercialUnitLabel = item.purchase_unit_snapshot || 'UNIDAD'
              const commercialFactor = item.purchase_unit_factor_snapshot != null ? Number(item.purchase_unit_factor_snapshot) : null
              const confirmedCommercialQty = item.commercial_quantity != null
                ? Number(item.commercial_quantity)
                : (commercialFactor && commercialFactor > 0 ? qOrd / commercialFactor : null)
              const commercialUnitPrice = canViewEconomics && item.commercial_unit_price_snapshot != null
                ? Number(item.commercial_unit_price_snapshot)
                : null
              const invoiceNumbers = invoiceNumbersByItemId.get(item.id) ?? []
              const primaryCond = primaryRi ? conditionLabel(primaryRi.condition) : null
              const primaryNoteKey = primaryRi ? `ri-${primaryRi.id}` : null
              const primaryNoteOpen = Boolean(primaryNoteKey && openNotesKey === primaryNoteKey)

              return (
                <Fragment key={item.id}>
                  <tr className="border-b border-theme-border bg-emerald-500/[0.04] align-middle">
                    <td className="py-1.5 px-2.5 font-mono text-[11px] font-bold text-theme-text whitespace-nowrap">
                      <span className="text-[9px] font-normal text-theme-text-muted/60 mr-1">#{originalIndex + 1}</span>
                      {item.item_type === 'SERVICE' ? '—' : receiptItemSku(item)}
                    </td>
                    <td className="py-1.5 px-2.5 min-w-[210px]">
                      <div className="flex items-start justify-between gap-1.5">
                        <p className="font-semibold text-theme-text text-xs leading-snug">{item.product_description}</p>
                        <div className="flex shrink-0 items-center gap-1">
                          {item.item_type === 'SERVICE' && (
                            <span className="rounded border border-theme-border bg-theme-text/[0.04] px-1.5 py-0.5 text-[9px] font-semibold text-theme-text-muted">Servicio</span>
                          )}
                          <span className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700 dark:text-emerald-400">
                            Recibida
                          </span>
                        </div>
                      </div>
                      {isCommercialProduct && (
                        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px]">
                          <span className="rounded border border-theme-accent/25 bg-theme-accent/[0.07] px-1 py-0.25 font-semibold text-theme-accent">
                            Presentación: {commercialUnitLabel}
                          </span>
                          <span className="rounded border border-theme-border bg-theme-text/[0.03] px-1 py-0.25 font-medium text-theme-text">
                            Factor: {fmtQuantity(commercialFactor)} un./{commercialUnitLabel}
                          </span>
                          <span className="rounded border border-theme-border bg-theme-text/[0.03] px-1 py-0.25 font-medium text-theme-text-muted">
                            Confirmado: {fmtQuantity(confirmedCommercialQty)} {commercialUnitLabel}
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="py-1.5 px-2 text-right tabular-nums whitespace-nowrap">
                      <div className="font-semibold text-theme-text">{qOrd}</div>
                      <div className="text-[10px] text-theme-text-muted">Pend: {qPen}</div>
                    </td>
                    <td className="py-1.5 px-2 text-right font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums whitespace-nowrap">
                      {qRec}
                    </td>
                    <td className="py-1.5 px-2 text-right bg-theme-accent/[0.06] tabular-nums whitespace-nowrap">
                      {primaryRi ? (
                        <div className="inline-flex flex-col items-end">
                          <span className="font-bold text-theme-accent">{fmtQuantity(primaryRi.quantity_received)}</span>
                          {riList.length > 1 && (
                            <span className="text-[10px] font-semibold text-theme-text-muted">Total: {fmtQuantity(totalScopeQty)}</span>
                          )}
                        </div>
                      ) : (
                        <span className="text-theme-text-muted">—</span>
                      )}
                    </td>
                    <td className="py-1.5 px-2 whitespace-nowrap">
                      {primaryCond ? (
                        <span className={cn('inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold', primaryCond.cls)}>
                          {primaryCond.text}
                        </span>
                      ) : (
                        <span className="text-theme-text-muted">—</span>
                      )}
                    </td>
                    <td className="py-1.5 px-2 text-theme-text whitespace-nowrap">
                      {primaryRi?.locations?.code || primaryRi?.locations?.name || '—'}
                    </td>
                    <td className="py-1.5 px-2 font-mono text-[11px] text-theme-text whitespace-nowrap">
                      {primaryRi?.lot_number || '—'}
                    </td>
                    <td className="py-1.5 px-2 text-theme-text-muted whitespace-nowrap">
                      {primaryRi?.expiration_date ? formatCivilDate(primaryRi.expiration_date) : '—'}
                    </td>
                    {canViewEconomics && (
                      <td className="py-1.5 px-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                        {isCommercialProduct && commercialUnitPrice != null ? (
                          <div>
                            <div>{formatCommercialPrice(commercialUnitPrice)}</div>
                            <div className="text-[9px] font-normal text-theme-text-muted">por {commercialUnitLabel}</div>
                          </div>
                        ) : isCommercialOrder ? (
                          formatCommercialPrice(Number(item.unit_price || 0))
                        ) : (
                          formatReceiptMoney(Number(primaryRi?.unit_cost ?? item.unit_price ?? 0))
                        )}
                      </td>
                    )}
                    {canViewEconomics && (
                      <td className="py-1.5 px-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                        {totalScopeNet != null
                          ? formatReceiptMoney(totalScopeNet, { alwaysShowCents: isCommercialOrder })
                          : '—'}
                      </td>
                    )}
                    {canViewEconomics && (
                      <td className="py-1.5 px-2 text-right font-bold text-theme-text bg-theme-text/[0.02] tabular-nums whitespace-nowrap">
                        {totalScopeGross != null
                          ? formatReceiptMoney(totalScopeGross, { alwaysShowCents: isCommercialOrder })
                          : '—'}
                      </td>
                    )}
                    <td className="py-1.5 px-2 text-right whitespace-nowrap">
                      <div className="flex flex-wrap justify-end gap-1">
                        {invoiceNumbers.map(num => (
                          <span key={num} className="rounded border border-theme-accent/25 bg-theme-accent/10 px-1 py-0.5 font-mono text-[10px] font-semibold text-theme-accent">
                            {num}
                          </span>
                        ))}
                        {primaryRi && receiptNumberById.get(primaryRi.receipt_id) && (
                          <span className="rounded border border-theme-border bg-theme-text/[0.03] px-1 py-0.5 font-mono text-[10px] text-theme-text-muted">
                            {receiptNumberById.get(primaryRi.receipt_id)}
                          </span>
                        )}
                        {invoiceNumbers.length === 0 && !primaryRi && <span className="text-theme-text-muted">—</span>}
                      </div>
                    </td>
                    <td className="py-1.5 px-2 text-center">
                      {primaryRi?.notes?.trim() ? (
                        <button
                          type="button"
                          onClick={() => setOpenNotesKey(prev => (prev === primaryNoteKey ? null : primaryNoteKey))}
                          title={primaryRi.notes}
                          aria-label={`Ver observación ${item.product_description}`}
                          className={cn(
                            'inline-flex h-7 w-7 items-center justify-center rounded border transition-colors',
                            primaryNoteOpen
                              ? 'border-theme-accent bg-theme-accent/15 text-theme-accent'
                              : 'border-theme-accent/40 bg-theme-accent/10 text-theme-accent',
                          )}
                        >
                          <LucideIcons.MessageSquare className="h-3.5 w-3.5" />
                        </button>
                      ) : (
                        <span className="text-theme-text-muted">—</span>
                      )}
                    </td>
                  </tr>

                  {primaryRi?.notes?.trim() && primaryNoteOpen && (
                    <tr className="border-b border-theme-border/60 bg-theme-accent/[0.03]">
                      <td colSpan={colCount} className="px-3 py-1.5 text-xs text-theme-text">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted mr-2">Observación:</span>
                        <span>{primaryRi.notes}</span>
                      </td>
                    </tr>
                  )}

                  {riList.slice(1).map((ri, idx) => {
                    const sIdx = idx + 1
                    const cond = conditionLabel(ri.condition)
                    const noteKey = `ri-${ri.id}`
                    const noteOpen = openNotesKey === noteKey
                    return (
                      <Fragment key={ri.id}>
                        <tr className="border-b border-theme-border/60 bg-theme-accent/[0.03] align-middle">
                          <td colSpan={4} className="py-1.5 pl-6 pr-2.5">
                            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-theme-accent">
                              <span aria-hidden="true">↳</span>
                              <span>Partida {sIdx + 1}</span>
                              {receiptNumberById.get(ri.receipt_id) && (
                                <span className="font-mono text-[10px] text-theme-text-muted">({receiptNumberById.get(ri.receipt_id)})</span>
                              )}
                            </div>
                          </td>
                          <td className="py-1.5 px-2 text-right bg-theme-accent/[0.06] font-bold text-theme-accent tabular-nums whitespace-nowrap">
                            {fmtQuantity(ri.quantity_received)}
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            <span className={cn('inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold', cond.cls)}>
                              {cond.text}
                            </span>
                          </td>
                          <td className="py-1.5 px-2 text-theme-text whitespace-nowrap">
                            {ri.locations?.code || ri.locations?.name || '—'}
                          </td>
                          <td className="py-1.5 px-2 font-mono text-[11px] text-theme-text whitespace-nowrap">
                            {ri.lot_number || '—'}
                          </td>
                          <td className="py-1.5 px-2 text-theme-text-muted whitespace-nowrap">
                            {ri.expiration_date ? formatCivilDate(ri.expiration_date) : '—'}
                          </td>
                          {canViewEconomics && <td className="py-1.5 px-2 text-right text-theme-text-muted">—</td>}
                          {canViewEconomics && (
                            <td className="py-1.5 px-2 text-right text-[11px] text-theme-text-muted tabular-nums whitespace-nowrap">
                              {ri.net_amount != null ? formatReceiptMoney(Number(ri.net_amount), { alwaysShowCents: isCommercialOrder }) : '—'}
                            </td>
                          )}
                          {canViewEconomics && (
                            <td className="py-1.5 px-2 text-right text-[11px] font-semibold text-theme-text tabular-nums whitespace-nowrap">
                              {ri.gross_amount != null ? formatReceiptMoney(Number(ri.gross_amount), { alwaysShowCents: isCommercialOrder }) : '—'}
                            </td>
                          )}
                          <td className="py-1.5 px-2 text-right font-mono text-[10px] text-theme-text-muted whitespace-nowrap">
                            {receiptNumberById.get(ri.receipt_id) || '—'}
                          </td>
                          <td className="py-1.5 px-2 text-center">
                            {ri.notes?.trim() ? (
                              <button
                                type="button"
                                onClick={() => setOpenNotesKey(prev => (prev === noteKey ? null : noteKey))}
                                title={ri.notes}
                                className="inline-flex h-7 w-7 items-center justify-center rounded border border-theme-accent/40 bg-theme-accent/10 text-theme-accent"
                              >
                                <LucideIcons.MessageSquare className="h-3.5 w-3.5" />
                              </button>
                            ) : (
                              <span className="text-theme-text-muted">—</span>
                            )}
                          </td>
                        </tr>
                        {ri.notes?.trim() && noteOpen && (
                          <tr className="border-b border-theme-border/60 bg-theme-accent/[0.04]">
                            <td colSpan={colCount} className="pl-6 pr-3 py-1.5 text-xs text-theme-text">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted mr-2">Obs. partida {sIdx + 1}:</span>
                              <span>{ri.notes}</span>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </Fragment>
              )
            })}
            {visibleItems.length === 0 && (
              <tr>
                <td colSpan={colCount} className="px-4 py-8 text-center text-xs text-theme-text-muted">
                  No hay líneas que coincidan con los filtros seleccionados.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Bottom sticky area: General Notes & Historical Economic Summary */}
      <div className="sticky bottom-0 z-20 grid grid-cols-1 gap-2 border-t border-theme-border bg-theme-bg py-1.5 shadow-[0_-6px_16px_-12px_rgba(0,0,0,0.5)] md:grid-cols-[minmax(0,1fr)_minmax(300px,0.75fr)]">
        <div className="min-w-0 rounded-xl border border-theme-border bg-theme-surface px-2.5 py-1.5">
          <p className="flex items-center gap-1.5 text-[11px] font-bold text-theme-text">
            <LucideIcons.AlignLeft className="h-3.5 w-3.5 text-theme-accent" />
            Observaciones de la Recepción
          </p>
          <div className="mt-1 space-y-0.5 text-xs text-theme-text-muted">
            {(selectedReceipt ? [selectedReceipt] : receipts).some(r => r.notes?.trim()) ? (
              (selectedReceipt ? [selectedReceipt] : receipts)
                .filter(r => r.notes?.trim())
                .map(r => (
                  <p key={r.id} className="text-theme-text leading-snug">
                    {isMultipleReceipts && !selectedReceipt && (
                      <span className="font-mono text-[10px] font-bold text-theme-accent mr-1.5">{r.receipt_number}:</span>
                    )}
                    {r.notes}
                  </p>
                ))
            ) : (
              <p className="italic">Sin observaciones registradas.</p>
            )}
          </div>
        </div>

        {canViewEconomics && (
          <div className="flex min-w-0 flex-col gap-1 rounded-xl border border-theme-border bg-theme-surface/50 px-2.5 py-1.5 text-[11px] shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-bold text-theme-text text-xs">Resumen Económico Histórico</h4>
              <span className="text-[10px] font-semibold text-theme-accent">
                {selectedReceipt
                  ? `Recepción ${selectedReceipt.receipt_number}`
                  : isMultipleReceipts
                    ? `Acumulado OC (${historicalSummary.count} recepciones)`
                    : receipts[0]?.receipt_number || 'Recepción única'}
              </span>
            </div>
            <div className="flex w-full flex-col justify-center gap-0.5">
              <div className="flex justify-between items-center text-theme-text-muted">
                <span>Subtotal neto:</span>
                <span className="font-semibold text-theme-text tabular-nums">
                  {historicalSummary.net != null
                    ? formatReceiptMoney(historicalSummary.net, { alwaysShowCents: isCommercialOrder })
                    : '—'}
                </span>
              </div>
              <div className="flex justify-between items-center text-theme-text-muted">
                <span>IVA:</span>
                <span className="font-semibold text-theme-text tabular-nums">
                  {historicalSummary.tax != null
                    ? formatReceiptMoney(historicalSummary.tax, { alwaysShowCents: isCommercialOrder })
                    : '—'}
                </span>
              </div>
              <div className="flex items-center justify-between rounded bg-theme-accent/10 px-2 py-0.5 text-xs font-bold text-theme-text">
                <span>Total Recibido:</span>
                <span className="text-theme-accent tabular-nums">
                  {historicalSummary.gross != null
                    ? formatReceiptMoney(historicalSummary.gross, { alwaysShowCents: isCommercialOrder })
                    : '—'}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {documentToView && (
        <ReceiptDocumentViewerModal
          documentId={documentToView.id}
          documentType={documentToView.document_type}
          documentNumber={documentToView.document_number}
          fileName={documentToView.file_name}
          onClose={() => setDocumentToView(null)}
        />
      )}
    </div>
  )
}
