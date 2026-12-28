'use client'

/* Existing operational component uses legacy mutable state and Supabase row shapes. */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, react-hooks/set-state-in-effect, react-hooks/refs */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  getPendingReceivablePOs,
  getPurchaseOrderForReceipt,
  getPurchaseOrderReceiptDetails,
  getPurchaseOrderReceiptInvoices,
  getActiveReceiptWarehouses,
  attachReceiptDocument,
  syncPurchaseReceiptBsale,
  reconcilePurchaseReceiptBsale,
  type PurchaseOrderPending,
  type ReceiptDocumentSummary
} from '@/app/actions/logistica/recepciones'
import { getLocations } from '@/app/actions/logistica/locations'
import {
  buildReceiptCacheScope,
  fetchLocationsCached,
  fetchReceiptDetailCached,
  fetchReceiptInvoicesCached,
  fetchTrayPOsCached,
  fetchWarehousesCached,
  fetchWorksheetPoCached,
  getCachedReceiptDetail,
  getCachedTrayPOs,
  getSavedTrayUiState,
  invalidateReceiptPoCache,
  MAX_INITIAL_PREFETCH_POS,
  MAX_PREFETCH_CONCURRENCY,
  runWithConcurrency,
  saveTrayUiState,
  setCachedReceiptDetail,
} from './receipt-cache'
import {
  Search, CheckCircle2, Clock, AlertCircle, Package,
  MapPin, Calendar, FileText, Paperclip, Layers, X,
  Eye, PackageOpen, Loader2, ArrowLeft
} from 'lucide-react'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import { formatCivilDate } from '@/lib/datetime'
import { receiptItemSku } from '@/lib/logistica/receipt-display'
import { formatCommercialPrice, formatReceiptMoney } from '@/lib/logistica/receipt-economics'
import { matchesReceiptSearch } from '@/lib/logistica/receipt-search'
import { toast } from 'sonner'
import { OperationalTableResizeHandle, useOperationalTableWidths, type OperationalTableColumn } from '@/components/ui/operational-table'
import { OperationalPoPdfModal } from './operational-po-pdf-modal'
import { ReceiptDocumentViewerModal } from './receipt-document-viewer-modal'
import { ReceiptConsultationView } from './receipt-consultation-view'

type FilterTab = 'ALL' | 'PENDING' | 'PARTIAL' | 'RECEIVED'
type ReceptionCategory = Exclude<FilterTab, 'ALL'> | null

const ESTADO_QUERY_TO_FILTER: Record<string, FilterTab> = {
  pendientes: 'PENDING',
  parciales: 'PARTIAL',
  recibidos: 'RECEIVED',
}

const FILTER_TO_ESTADO_QUERY: Record<FilterTab, string | null> = {
  ALL: null,
  PENDING: 'pendientes',
  PARTIAL: 'parciales',
  RECEIVED: 'recibidos',
}

const [PENDING_STATUS, PARTIAL_STATUS] = ['CONFIRMADA', 'RECEPCION_PARCIAL'] as const

function classifyReceptionStatus(status: string): ReceptionCategory {
  if (status === PENDING_STATUS) return 'PENDING'
  if (status === PARTIAL_STATUS) return 'PARTIAL'
  if (status === 'RECEPCION_TOTAL') return 'RECEIVED'
  return null
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmt(n: number) {
  return formatReceiptMoney(n)
}

const RECEPCIONES_TABLE_KEY = 'mym:table:logistica:recepciones:compact-v1'
const RECEPCIONES_COLUMNS: OperationalTableColumn[] = [
  { id: 'correlative', defaultWidth: 88, minWidth: 76, maxWidth: 125 },
  { id: 'supplier', defaultWidth: 250, minWidth: 180, maxWidth: 440 },
  { id: 'issueDate', defaultWidth: 92, minWidth: 82, maxWidth: 125 },
  { id: 'warehouse', defaultWidth: 125, minWidth: 95, maxWidth: 220 },
  { id: 'status', defaultWidth: 126, minWidth: 108, maxWidth: 190 },
  { id: 'qtyOrdered', defaultWidth: 86, minWidth: 74, maxWidth: 120 },
  { id: 'qtyReceived', defaultWidth: 86, minWidth: 74, maxWidth: 120 },
  { id: 'qtyPending', defaultWidth: 86, minWidth: 74, maxWidth: 120 },
  { id: 'total', defaultWidth: 120, minWidth: 105, maxWidth: 170 },
  { id: 'amountReceived', defaultWidth: 120, minWidth: 105, maxWidth: 170 },
  { id: 'amountPending', defaultWidth: 125, minWidth: 110, maxWidth: 180 },
  { id: 'latestReceipt', defaultWidth: 112, minWidth: 95, maxWidth: 170 },
  { id: 'documents', defaultWidth: 135, minWidth: 116, maxWidth: 230 },
  { id: 'actions', defaultWidth: 112, minWidth: 100, maxWidth: 155, sticky: 'right', resizable: false },
]

function shortCorrelative(correlative: string) {
  return correlative.match(/\d+$/)?.[0] || correlative
}

function ReceiptDocumentsCell({ documents, menuId, menuOpen, onToggleMenu, onOpen, onOpenOrder }: { documents: ReceiptDocumentSummary[]; menuId: string; menuOpen: boolean; onToggleMenu: () => void; onOpen: (document: ReceiptDocumentSummary) => void; onOpenOrder: () => void }) {
  const count = documents.length
  const visibleDocuments = documents.slice(0, 2)
  const additionalCount = Math.max(0, count - visibleDocuments.length)
  const documentLabel = (document: ReceiptDocumentSummary) =>
    `${document.document_type || 'DOC'} ${document.document_number || 'S/F'}`
  return (
    <div className="flex items-center gap-1 whitespace-nowrap" onClick={event => event.stopPropagation()}>
      <button type="button" onClick={onOpenOrder} className="text-[10px] font-semibold text-theme-accent hover:underline" title="Ver PDF de la orden de compra">OC</button>
      <span className="text-theme-text-muted/50">·</span>
      {count === 0 ? <span className="text-[10px] text-theme-text-muted/60">—</span> : (
        <div className="relative" data-receipt-menu={menuId}>
          <div className="flex items-center gap-1">
            {visibleDocuments.map(document => (
              <button
                key={document.id}
                type="button"
                onClick={() => onOpen(document)}
                className={cn('text-[10px] font-semibold hover:underline', document.has_file ? 'text-theme-accent' : 'text-theme-text-muted')}
                title={`${documentLabel(document)}${document.has_file ? ' · Abrir documento' : ' · Sin archivo adjunto'}${document.receipt_numbers.length > 0 ? ` · Recepción ${document.receipt_numbers.join(', ')}` : ''}`}
              >
                {documentLabel(document)}
              </button>
            ))}
            {additionalCount > 0 && (
              <button type="button" aria-expanded={menuOpen} onClick={onToggleMenu} className="cursor-pointer text-[10px] font-semibold text-theme-accent hover:underline">+{additionalCount}</button>
            )}
          </div>
          {menuOpen && (
          <div className="absolute right-0 z-30 mt-1 w-52 rounded-md border border-theme-border bg-theme-surface p-1 shadow-lg">
            {documents.slice(2).map(document => <button key={document.id} type="button" onClick={() => onOpen(document)} className="block w-full truncate rounded px-2 py-1 text-left text-[10px] text-theme-text hover:bg-theme-text/5" title={document.file_name || undefined}>{documentLabel(document)}</button>)}
          </div>
          )}
        </div>
      )}
    </div>
  )
}

function StatusBadge({ status }: { status: string }) {
  if (status === 'RECEPCION_TOTAL') return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25">
      <CheckCircle2 className="w-2.5 h-2.5" /> Recibida
    </span>
  )
  if (status === 'RECEPCION_PARCIAL') return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/25">
      <Clock className="w-2.5 h-2.5" /> Parcial
    </span>
  )
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/25">
      <AlertCircle className="w-2.5 h-2.5" /> Pendiente
    </span>
  )
}

export function BsaleStatus({ receipt, onRefresh, canViewEconomics }: { receipt: any; onRefresh: () => void; canViewEconomics: boolean }) {
  const [busy, setBusy] = useState(false)
  const status = receipt.bsale?.status ?? 'PENDING'
  const labels: Record<string, string> = { PENDING: 'Pendiente BSale', PREPARED: 'Pendiente BSale', SENDING: 'Enviando', CONFIRMED: 'Sincronizada', FAILED: 'Error', RECONCILIATION_REQUIRED: 'Requiere conciliación' }
  async function run() {
    setBusy(true)
    try {
      if (status === 'RECONCILIATION_REQUIRED' && receipt.bsale?.operationId) await reconcilePurchaseReceiptBsale(receipt.bsale.operationId)
      else await syncPurchaseReceiptBsale(receipt.id)
      onRefresh()
    } finally { setBusy(false) }
  }
  return <div className="flex items-center gap-2 mt-1">
    <span className="text-[10px] font-semibold text-theme-text-muted">{labels[status] ?? status}{status === 'CONFIRMED' && receipt.bsale?.receptionId ? ` · ID ${receipt.bsale.receptionId}` : ''}</span>
    {status !== 'CONFIRMED' && status !== 'SENDING' && <button onClick={run} disabled={busy} className="text-[10px] text-theme-accent font-bold hover:underline">{busy ? 'Procesando...' : status === 'RECONCILIATION_REQUIRED' ? 'Reconciliar' : status === 'FAILED' ? 'Reintentar' : 'Sincronizar'}</button>}
    {canViewEconomics && receipt.bsale?.payload && <details className="text-[10px]"><summary className="cursor-pointer text-theme-accent">Preview</summary><pre className="absolute z-10 mt-1 max-w-[420px] max-h-56 overflow-auto rounded border border-theme-border bg-theme-surface p-2 text-[9px]">{JSON.stringify(receipt.bsale.payload, null, 2)}</pre></details>}
  </div>
}

// ─── Detail Skeleton ──────────────────────────────────────────────────────────

function DetailSkeleton() {
  return (
    <div className="animate-pulse space-y-4 p-6">
      <div className="h-3 bg-theme-text/10 rounded w-1/3" />
      <div className="space-y-2">
        {[1, 2, 3].map(i => <div key={i} className="h-8 bg-theme-text/6 rounded" />)}
      </div>
      <div className="h-3 bg-theme-text/10 rounded w-1/4 mt-4" />
      <div className="space-y-2">
        {[1, 2].map(i => <div key={i} className="h-8 bg-theme-text/6 rounded" />)}
      </div>
    </div>
  )
}

// ─── Detail Panel (right side) ────────────────────────────────────────────────

function DetailPanel({
  summary,
  cachedDetail,
  onClose,
  onDetailLoaded,
  receivingId,
  onReceive,
  onOpenOperationalPdf,
  canViewEconomics,
}: {
  summary: PurchaseOrderPending
  cachedDetail: any | null
  onClose: () => void
  onDetailLoaded: (poId: string, data: any) => void
  receivingId: string | null
  onReceive: (id: string) => void
  onOpenOperationalPdf: (id: string) => void
  canViewEconomics: boolean
}) {
  const [detail, setDetail] = useState<any>(cachedDetail)
  const [loadingDetail, setLoadingDetail] = useState(!cachedDetail)
  const [successReceipt, setSuccessReceipt] = useState<string | null>(null)
  const [documentToView, setDocumentToView] = useState<{ id: string; document_type: string | null; document_number: string | null; file_name: string | null } | null>(null)
  const [documentReceiptId, setDocumentReceiptId] = useState<string | null>(null)
  const [documentFile, setDocumentFile] = useState<File | null>(null)
  const [documentNotes, setDocumentNotes] = useState('')
  const [uploadingDocument, setUploadingDocument] = useState(false)

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const flash = sessionStorage.getItem('mym_receipt_success')
      if (flash) {
        try {
          const data = JSON.parse(flash)
          if (data.poId === summary.id && data.receiptNumber) {
            setSuccessReceipt(data.receiptNumber)
            sessionStorage.removeItem('mym_receipt_success')
          }
        } catch (e) {}
      }
    }
  }, [summary.id])

  useEffect(() => {
    if (cachedDetail) {
      setDetail(cachedDetail)
      setLoadingDetail(false)
      return
    }
    let active = true
    setDetail(null)
    setLoadingDetail(true)
    const perfLabel = `openReceptionDetail:${summary.id}`
    if (process.env.NODE_ENV === 'development') console.time(perfLabel)
    getPurchaseOrderReceiptDetails(summary.id).then(res => {
      if (process.env.NODE_ENV === 'development') console.timeEnd(perfLabel)
      if (active) {
        setDetail(res)
        setLoadingDetail(false)
        if (res) onDetailLoaded(summary.id, res)
      }
    })
    return () => { active = false }
  }, [summary.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const isTotal = summary.status === 'RECEPCION_TOTAL'
  const isPartial = summary.status === 'RECEPCION_PARCIAL'

  async function handleAttachDocument() {
    if (!documentReceiptId || !documentFile || uploadingDocument) return
    const formData = new FormData()
    formData.set('receipt_id', documentReceiptId)
    formData.set('notes', documentNotes)
    formData.set('file', documentFile)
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
            receipts: detail.receipts.map((receipt: any) => receipt.id === documentReceiptId
              ? { ...receipt, receipt_documents: [...(receipt.receipt_documents ?? []), result.document] }
              : receipt),
          }
        : null
      if (nextDetail) {
        invalidateReceiptPoCache(summary.id)
        setDetail(nextDetail)
        onDetailLoaded(summary.id, nextDetail)
      }
      setDocumentReceiptId(null)
      setDocumentFile(null)
      setDocumentNotes('')
      toast.success('Documento adjuntado correctamente.')
    } catch (error) {
      console.error('Error attaching receipt document:', error)
      toast.error('No se pudo adjuntar el documento.')
    } finally {
      setUploadingDocument(false)
    }
  }

  return (
    <div className="h-full flex flex-col bg-theme-surface border-l border-theme-border">

      {/* ── Header (fixed height, no excessive padding) ── */}
      <div className="shrink-0 border-b border-theme-border/70">
        {successReceipt && (
          <div className="bg-emerald-500/10 border-b border-emerald-500/20 px-5 py-2.5 flex items-center justify-between animate-in fade-in slide-in-from-top-2 duration-300">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
              <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                Recepción <span className="font-mono text-emerald-700 dark:text-emerald-300">{successReceipt}</span> registrada correctamente
              </span>
            </div>
            <button onClick={() => setSuccessReceipt(null)} className="text-emerald-600 hover:bg-emerald-500/10 p-1 rounded transition-colors" title="Cerrar aviso">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        {/* Title row */}
        <div className="flex items-center justify-between gap-4 px-5 py-3 bg-theme-text/[0.02]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-theme-accent/10 flex items-center justify-center shrink-0">
              <PackageOpen className="w-4 h-4 text-theme-accent" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm font-bold text-theme-accent">{summary.correlative}</span>
                <StatusBadge status={summary.status} />
                {detail?.po?.is_commercial && (
                  <span className="rounded border border-theme-accent/30 bg-theme-accent/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-accent">
                    Comercial
                  </span>
                )}
              </div>
              <p className="text-xs text-theme-text-muted truncate">{summary.supplier_name}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isTotal ? (
              <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-1 px-2 py-1 rounded bg-emerald-500/10 border border-emerald-500/20">
                <CheckCircle2 className="w-3 h-3" /> Completada
              </span>
            ) : isPartial ? (
              <button
                disabled={!!receivingId}
                onClick={() => onReceive(summary.id)}
                className="px-3 py-1.5 rounded-lg bg-theme-accent hover:bg-theme-accent-hover text-white text-xs font-bold transition-all active:scale-95 flex items-center gap-1.5 disabled:opacity-50"
              >
                {receivingId === summary.id && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {receivingId === summary.id ? 'Cargando...' : 'Recibir saldo'}
              </button>
            ) : (
              <button
                disabled={!!receivingId}
                onClick={() => onReceive(summary.id)}
                className="px-3 py-1.5 rounded-lg bg-theme-accent hover:bg-theme-accent-hover text-white text-xs font-bold transition-all active:scale-95 flex items-center gap-1.5 disabled:opacity-50"
              >
                {receivingId === summary.id && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {receivingId === summary.id ? 'Cargando...' : 'Recibir OC'}
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenOperationalPdf(summary.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-theme-border px-2.5 py-1.5 text-[10px] font-semibold text-theme-text-muted hover:bg-theme-text/10"
            >
              <FileText className="h-3 w-3" /> Ver PDF OC
            </button>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-theme-border px-3 py-2 text-xs font-semibold text-theme-text-muted transition-colors hover:bg-theme-text/10 hover:text-theme-text"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Volver al menú
            </button>
          </div>
        </div>

        {/* KPI row — from summary data, no loading wait */}
        <div className={cn('grid divide-x divide-theme-border/50 border-t border-theme-border/50', canViewEconomics ? 'grid-cols-5' : 'grid-cols-3')}>
           {(canViewEconomics ? [
             { label: 'Total OC c/IVA', value: fmt(summary.grand_total), color: '', tooltip: 'Importe total de la orden de compra, incluidos descuentos e impuestos' },
             { label: 'Recibido c/IVA', value: fmt(summary.amount_received), color: 'text-emerald-600 dark:text-emerald-400', tooltip: 'Importe acumulado de las recepciones registradas, valorado según los precios e impuestos de la OC. No representa pagos ni necesariamente el total facturado' },
           ] : []).concat([
             { label: 'Solicitada', value: String(summary.qty_ordered), color: '', tooltip: '' },
             { label: 'Recibida', value: String(summary.qty_received), color: 'text-emerald-600 dark:text-emerald-400', tooltip: '' },
             { label: 'Pendiente', value: String(summary.qty_pending), color: summary.qty_pending > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-theme-text-muted', tooltip: '' },
           ]).map(({ label, value, color, tooltip }) => (
            <div key={label} className="px-4 py-2">
              <p title={tooltip} className="text-[9px] font-bold uppercase tracking-wider text-theme-text-muted mb-0.5">{label}</p>
              <p className={cn('text-xs font-bold', color || 'text-theme-text')}>{value}</p>
            </div>
          ))}
        </div>

        {/* Secondary info row */}
        <div className="flex items-center gap-4 px-5 py-2 text-[11px] text-theme-text-muted border-t border-theme-border/40">
          <span className="flex items-center gap-1">
            <Calendar className="w-3 h-3" />
            {formatCivilDate(summary.issue_date)}
          </span>
          {summary.warehouse_name && (
            <span className="flex items-center gap-1">
              <MapPin className="w-3 h-3" />
              {summary.warehouse_name}
            </span>
          )}
          {summary.latest_receipt_number && (
            <span className="flex items-center gap-1 text-theme-accent">
              <FileText className="w-3 h-3" />
              {summary.latest_receipt_number}
            </span>
          )}
        </div>
      </div>

      {/* ── Scrollable body ── */}
      <div className="flex-1 overflow-y-auto">
        {loadingDetail ? (
          <DetailSkeleton />
        ) : !detail ? (
          <div className="p-8 text-center text-sm text-theme-text-muted">No se pudo cargar el detalle.</div>
        ) : (
          <div className="p-5 space-y-6">

            {/* Receipts */}
            {detail.receipts?.length > 0 && (
              <section>
                <h3 className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted mb-2 flex items-center gap-1.5">
                  <FileText className="w-3 h-3 text-theme-accent" /> Recepciones Registradas
                </h3>
                  <div className="space-y-1.5">
                   {detail.receipts.map((rec: any) => {
                    const documents = Array.isArray(rec.receipt_documents) ? rec.receipt_documents : []
                    return (
                      <div key={rec.id} className="flex items-center gap-3 px-3 py-2 rounded-lg bg-theme-text/[0.03] border border-theme-border/50">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[11px] font-bold text-theme-accent">{rec.receipt_number}</span>
                            <span className="text-[10px] text-theme-text-muted">
                              {rec.received_at ? new Date(rec.received_at).toLocaleDateString('es-CL') : '—'}
                            </span>
                          </div>
                          <BsaleStatus receipt={rec} canViewEconomics={canViewEconomics} onRefresh={() => getPurchaseOrderReceiptDetails(summary.id).then(res => res && setDetail(res))} />
                          {documents.length > 0 && <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {documents.map((doc: any) => (
                              <div key={doc.id} className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-theme-border/60 px-2 py-1 text-[10px] text-theme-text-muted">
                                <Paperclip className="h-2.5 w-2.5 shrink-0" />
                                <span className="max-w-[180px] truncate" title={doc.file_name || undefined}>{[doc.document_type, doc.document_number].filter(Boolean).join(' ') || 'Documento'}{doc.file_name ? ` · ${doc.file_name}` : ''}</span>
                                {doc.has_file && <button type="button" onClick={() => setDocumentToView({ id: doc.id, document_type: doc.document_type, document_number: doc.document_number, file_name: doc.file_name })} className="shrink-0 font-semibold text-theme-accent hover:underline">Ver documento</button>}
                              </div>
                            ))}
                          </div>}
                          {documentReceiptId === rec.id ? (
                            <div className="mt-2 space-y-1.5 rounded-md border border-theme-accent/30 bg-theme-accent/[0.03] p-2">
                              <input
                                type="file"
                                accept="application/pdf,image/jpeg,image/png,image/webp"
                                onChange={event => setDocumentFile(event.target.files?.[0] ?? null)}
                                className="block w-full text-[10px] text-theme-text-muted file:mr-2 file:rounded file:border-0 file:bg-theme-accent/10 file:px-2 file:py-1 file:text-[10px] file:font-semibold file:text-theme-accent"
                              />
                              <textarea
                                value={documentNotes}
                                onChange={event => setDocumentNotes(event.target.value)}
                                placeholder="Observación opcional"
                                rows={2}
                                maxLength={2000}
                                className={cn(erpInputClass, 'w-full resize-none text-[10px]')}
                              />
                              <div className="flex items-center gap-2">
                                <button type="button" onClick={handleAttachDocument} disabled={!documentFile || uploadingDocument} className="rounded bg-theme-accent px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50">
                                  {uploadingDocument ? 'Guardando...' : 'Guardar documento'}
                                </button>
                                <button type="button" onClick={() => { setDocumentReceiptId(null); setDocumentFile(null); setDocumentNotes('') }} className="text-[10px] font-semibold text-theme-text-muted hover:text-theme-text">Cancelar</button>
                              </div>
                            </div>
                          ) : (
                            <button type="button" onClick={() => setDocumentReceiptId(rec.id)} className="mt-1.5 inline-flex items-center gap-1 text-[10px] font-semibold text-theme-accent hover:underline">
                              <Paperclip className="h-2.5 w-2.5" /> Adjuntar documento
                            </button>
                          )}
                        </div>
                        {canViewEconomics && <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 shrink-0">
                          {fmt(Number(rec.receipt_total_gross || 0))}
                        </span>}
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {/* Lines */}
            <section>
              <h3 className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted mb-2 flex items-center gap-1.5">
                <Layers className="w-3 h-3 text-theme-accent" /> Líneas de la Orden
              </h3>
              <div className="rounded-lg border border-theme-border overflow-hidden">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-theme-text/[0.04] border-b border-theme-border text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                      <th className="text-left px-3 py-2">Producto</th>
                      {canViewEconomics && <th className="text-right px-3 py-2">{detail?.po?.is_commercial ? 'P. Comercial' : 'P.Un.'}</th>}
                      <th className="text-right px-3 py-2">Pedida</th>
                      <th className="text-right px-3 py-2">Recibida</th>
                      <th className="text-right px-3 py-2">Pendiente</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.items?.map((item: any) => {
                      const qOrd = Number(item.quantity || 0)
                      const qRec = Number(item.accounted_quantity_before ?? item.quantity_received ?? 0)
                      const qPen = Math.max(0, qOrd - qRec)
                      const isCommProd = Boolean(detail?.po?.is_commercial && item.item_type === 'PRODUCT' && item.purchase_unit_factor_snapshot != null)
                      const commUnit = item.purchase_unit_snapshot || 'UNIDAD'
                      return (
                        <tr key={item.id} className="border-b border-theme-border/40 hover:bg-theme-text/[0.02]">
                          <td className="px-3 py-2">
                            <p className="font-medium text-theme-text truncate max-w-[200px]" title={item.product_description}>{item.product_description}</p>
                            {item.item_type === 'PRODUCT' && <p className="font-mono text-[10px] text-theme-text-muted">SKU {receiptItemSku(item)}</p>}
                            {isCommProd && (
                              <p className="text-[10px] text-theme-accent font-medium">
                                {item.commercial_quantity} {commUnit} × {item.purchase_unit_factor_snapshot} un.
                              </p>
                            )}
                          </td>
                          {canViewEconomics && (
                            <td className="px-3 py-2 text-right text-theme-text-muted">
                              {isCommProd && item.commercial_unit_price_snapshot != null
                                ? `${formatCommercialPrice(Number(item.commercial_unit_price_snapshot))}/${commUnit}`
                                : detail?.po?.is_commercial && item.item_type === 'SERVICE'
                                  ? `${formatCommercialPrice(Number(item.unit_price || 0))}/serv.`
                                  : fmt(Number(item.unit_price || 0))}
                            </td>
                          )}
                          <td className="px-3 py-2 text-right">{qOrd}</td>
                          <td className="px-3 py-2 text-right text-emerald-600 dark:text-emerald-400 font-semibold">{qRec}</td>
                          <td className={cn('px-3 py-2 text-right font-bold', qPen > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-theme-text-muted/40')}>{qPen}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Lots */}
            {detail.receiptItems?.length > 0 && (
              <section>
                <h3 className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted mb-2 flex items-center gap-1.5">
                  <Package className="w-3 h-3 text-theme-accent" /> Lotes y Ubicaciones
                </h3>
                <div className="rounded-lg border border-theme-border overflow-hidden">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-theme-text/[0.04] border-b border-theme-border text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                        <th className="text-left px-3 py-2">Recepción</th>
                        <th className="text-left px-3 py-2">Cond.</th>
                        <th className="text-left px-3 py-2">Lote</th>
                        <th className="text-left px-3 py-2">Vence</th>
                        <th className="text-left px-3 py-2">Ubicación</th>
                        <th className="text-right px-3 py-2">Cant.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.receiptItems.map((ri: any) => {
                        const rec = detail.receipts?.find((r: any) => r.id === ri.receipt_id)
                        return (
                          <tr key={ri.id} className="border-b border-theme-border/40 hover:bg-theme-text/[0.02]">
                            <td className="px-3 py-1.5 font-mono text-[10px] text-theme-accent">{rec?.receipt_number || '—'}</td>
                            <td className="px-3 py-1.5">
                              <span className={cn('px-1 py-0.5 rounded text-[9px] font-bold border',
                                ri.condition === 'CONFORME'
                                  ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                                  : 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20'
                              )}>
                                {ri.condition}
                              </span>
                            </td>
                            <td className="px-3 py-1.5 text-theme-text">{ri.lot_number || '—'}</td>
                            <td className="px-3 py-1.5 text-theme-text-muted">{formatCivilDate(ri.expiration_date) || '—'}</td>
                            <td className="px-3 py-1.5 text-theme-text-muted">{ri.locations?.name || ri.locations?.code || '—'}</td>
                            <td className="px-3 py-1.5 text-right font-semibold text-emerald-600 dark:text-emerald-400">{ri.quantity_received}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

          </div>
        )}
      </div>
      {documentToView && <ReceiptDocumentViewerModal documentId={documentToView.id} documentType={documentToView.document_type} documentNumber={documentToView.document_number} fileName={documentToView.file_name} onClose={() => setDocumentToView(null)} />}
    </div>
  )
}

// ─── Tray Table (full-width, no detail open) ──────────────────────────────────

function TrayTable({
  pos,
  loading,
  search,
  setSearch,
  filterTab,
  setFilterTab,
  counts,
  filteredPOs,
  onOpenDetail,
  onPrefetch,
  receivingId,
  onReceive,
  onOpenOperationalPdf,
  canViewEconomics,
}: {
  pos: PurchaseOrderPending[]
  loading: boolean
  search: string
  setSearch: (v: string) => void
  filterTab: FilterTab
  setFilterTab: (v: FilterTab) => void
  counts: { all: number; pending: number; partial: number; received: number }
  filteredPOs: PurchaseOrderPending[]
  onOpenDetail: (po: PurchaseOrderPending) => void
  onPrefetch: (poId: string) => void
  receivingId: string | null
  onReceive: (id: string) => void
  onOpenOperationalPdf: (id: string) => void
  canViewEconomics: boolean
}) {
  const [documentToView, setDocumentToView] = useState<ReceiptDocumentSummary | null>(null)
  const [openDocumentMenu, setOpenDocumentMenu] = useState<string | null>(null)
  const { widths, setColumnWidth, persist } = useOperationalTableWidths(RECEPCIONES_TABLE_KEY, RECEPCIONES_COLUMNS)
  const resizeHandle = (id: string) => {
    const column = RECEPCIONES_COLUMNS.find(item => item.id === id)!
    return <OperationalTableResizeHandle column={column} width={widths[id] ?? column.defaultWidth} onResize={width => setColumnWidth(column, width)} onResizeEnd={persist} />
  }
  const cellClass = 'border-r border-theme-border/30 px-2.5 py-1.5'

  useEffect(() => {
    if (!openDocumentMenu) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenDocumentMenu(null)
    }
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element) || !target.closest('[data-receipt-menu]')) setOpenDocumentMenu(null)
    }
    document.addEventListener('keydown', closeOnEscape)
    document.addEventListener('mousedown', closeOnOutsideClick)
    return () => {
      document.removeEventListener('keydown', closeOnEscape)
      document.removeEventListener('mousedown', closeOnOutsideClick)
    }
  }, [openDocumentMenu])

  const tabBtn = (id: FilterTab, label: string, activeColor: string) => (
    <button
      key={id}
      onClick={() => setFilterTab(id)}
      className={cn(
        'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap',
        filterTab === id ? `${activeColor} text-white shadow-sm` : 'text-theme-text-muted hover:text-theme-text hover:bg-theme-text/5'
      )}
    >
      {label}
    </button>
  )

  return (
    <div className="flex flex-col h-full">
      {/* Toolbar */}
      <div className="shrink-0 flex items-center gap-3 px-5 py-3 border-b border-theme-border/60 bg-theme-text/[0.01]">
        <div className="flex gap-1 p-1 rounded-xl bg-theme-text/[0.04] border border-theme-border/40">
          {tabBtn('ALL', `Todos (${counts.all})`, 'bg-theme-accent')}
          {tabBtn('PENDING', `Pendientes (${counts.pending})`, 'bg-blue-500')}
          {tabBtn('PARTIAL', `Parciales (${counts.partial})`, 'bg-amber-500')}
          {tabBtn('RECEIVED', `Recibidas (${counts.received})`, 'bg-emerald-500')}
        </div>
        <div className="relative flex-1 max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-theme-text-muted/50" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Buscar OC, proveedor, documento..."
            className={cn(erpInputClass, 'w-full h-9 pl-9 pr-3 text-xs')}
          />
        </div>
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto">
        {loading ? (
          <div className="p-8 text-center">
            <div className="animate-spin w-6 h-6 border-2 border-theme-accent border-t-transparent rounded-full mx-auto" />
            <p className="text-xs text-theme-text-muted mt-3">Cargando recepciones...</p>
          </div>
        ) : filteredPOs.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 h-full p-12">
            <AlertCircle className="w-10 h-10 text-theme-text-muted/20" />
            <p className="text-sm text-theme-text-muted">{search ? 'Sin resultados para la búsqueda' : 'No hay órdenes en este filtro'}</p>
          </div>
        ) : (
          <table className="w-full min-w-[1360px] table-fixed text-xs border-collapse">
            <colgroup>
              {RECEPCIONES_COLUMNS.filter(column => canViewEconomics || !['total', 'amountReceived', 'amountPending'].includes(column.id)).map(column => <col key={column.id} style={{ width: widths[column.id] ?? column.defaultWidth }} />)}
            </colgroup>
            <thead className="sticky top-0 z-10">
              <tr className="bg-theme-surface border-b border-theme-border text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                <th className={`${cellClass} relative text-left whitespace-nowrap`}>N° OC{resizeHandle('correlative')}</th>
                <th className={`${cellClass} relative text-left whitespace-nowrap`}>Proveedor{resizeHandle('supplier')}</th>
                <th className={`${cellClass} relative text-left whitespace-nowrap`}>Fecha{resizeHandle('issueDate')}</th>
                <th className={`${cellClass} relative text-left whitespace-nowrap`}>Bodega{resizeHandle('warehouse')}</th>
                <th className={`${cellClass} relative text-center whitespace-nowrap`}>Estado{resizeHandle('status')}</th>
                <th className={`${cellClass} relative text-right whitespace-nowrap`}>Solicitada{resizeHandle('qtyOrdered')}</th>
                <th className={`${cellClass} relative text-right whitespace-nowrap`}>Recibida{resizeHandle('qtyReceived')}</th>
                <th className={`${cellClass} relative text-right whitespace-nowrap`}>Pendiente{resizeHandle('qtyPending')}</th>
                {canViewEconomics && <th className={`${cellClass} relative text-right whitespace-nowrap`} title="Importe total de la orden de compra, incluidos descuentos e impuestos">Total OC c/IVA{resizeHandle('total')}</th>}
                {canViewEconomics && <th className={`${cellClass} relative text-right whitespace-nowrap`} title="Importe acumulado de las recepciones registradas, valorado según los precios e impuestos de la OC. No representa pagos ni necesariamente el total facturado">Recibido c/IVA{resizeHandle('amountReceived')}</th>}
                {canViewEconomics && <th className={`${cellClass} relative text-right whitespace-nowrap`} title="Diferencia entre el valor total de la OC y el valor acumulado de las recepciones. Incluye IVA y no representa necesariamente el monto exacto de facturas pendientes">Por recibir c/IVA{resizeHandle('amountPending')}</th>}
                <th className={`${cellClass} relative text-left whitespace-nowrap`}>Últ. recepción{resizeHandle('latestReceipt')}</th>
                <th className={`${cellClass} relative text-left whitespace-nowrap`}>Documentos{resizeHandle('documents')}</th>
                <th className="sticky right-0 z-20 bg-theme-surface px-2.5 py-1.5 text-left whitespace-nowrap">Acción</th>
              </tr>
            </thead>
            <tbody>
              {filteredPOs.map(po => {
                const isTotal = po.status === 'RECEPCION_TOTAL'
                const isPartial = po.status === 'RECEPCION_PARCIAL'
                const hasEconomicData = Number.isFinite(po.grand_total) && Number.isFinite(po.amount_received)
                const amountPending = hasEconomicData ? po.grand_total - po.amount_received : null
                return (
                  <tr
                    key={po.id}
                    onDoubleClick={() => {
                      if (isTotal) onOpenDetail(po)
                      else onReceive(po.id)
                    }}
                    onMouseEnter={() => onPrefetch(po.id)}
                    className="border-b border-theme-border/40 hover:bg-theme-accent/[0.03] transition-colors cursor-pointer group"
                  >
                    <td className={cellClass}>
                      <span className="font-mono font-bold text-theme-accent text-[11px]" title={po.correlative}>{shortCorrelative(po.correlative)}</span>
                    </td>
                    <td className={cellClass}>
                      <p className="truncate font-medium text-theme-text" title={po.supplier_name}>{po.supplier_name}</p>
                    </td>
                    <td className={`${cellClass} text-theme-text-muted whitespace-nowrap`}>
                      {formatCivilDate(po.issue_date)}
                    </td>
                    <td className={`${cellClass} text-theme-text-muted`}>
                      <p className="truncate">{po.warehouse_name || '—'}</p>
                    </td>
                    <td className={`${cellClass} text-center`}>
                      <StatusBadge status={po.status} />
                    </td>
                    <td className={`${cellClass} text-right text-theme-text`}>{po.qty_ordered}</td>
                    <td className={`${cellClass} text-right font-semibold text-emerald-600 dark:text-emerald-400`}>{po.qty_received}</td>
                    <td className={cn(cellClass, 'text-right font-bold', po.qty_pending > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-theme-text-muted/40')}>
                      {po.qty_pending}
                    </td>
                    {canViewEconomics && <td className={`${cellClass} text-right text-theme-text-muted`}>{fmt(po.grand_total)}</td>}
                    {canViewEconomics && <td className={`${cellClass} text-right text-emerald-600 dark:text-emerald-400 font-medium`}>
                      {po.amount_received > 0 ? fmt(po.amount_received) : '—'}
                    </td>}
                    {canViewEconomics && <td className={cn(
                      cellClass,
                      'text-right font-medium',
                      amountPending === null
                        ? 'text-theme-text-muted'
                        : amountPending > 0
                          ? 'text-amber-600 dark:text-amber-400'
                          : amountPending < 0
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-theme-text-muted',
                    )}>
                      {amountPending === null ? '—' : fmt(amountPending)}
                    </td>}
                    <td className={`${cellClass} text-theme-text-muted`}>
                      {po.latest_receipt_number ? (
                        <span className="font-mono text-[10px] text-theme-accent">{po.latest_receipt_number}</span>
                      ) : '—'}
                    </td>
                    <td className={cellClass}>
                      <ReceiptDocumentsCell
                        documents={po.receipt_documents}
                        menuId={po.id}
                        menuOpen={openDocumentMenu === po.id}
                        onToggleMenu={() => setOpenDocumentMenu(current => current === po.id ? null : po.id)}
                        onOpen={document => {
                          setOpenDocumentMenu(null)
                          setDocumentToView(document)
                        }}
                        onOpenOrder={() => onOpenOperationalPdf(po.id)}
                      />
                    </td>
                    <td className="sticky right-0 z-10 bg-theme-surface px-2.5 py-1.5 text-left">
                      <div className="flex items-center justify-end gap-1.5">
                      {isTotal ? (
                        <button
                          onClick={() => onOpenDetail(po)}
                          className="px-2.5 py-1 rounded-lg border border-theme-border hover:bg-theme-text/10 text-theme-text-muted text-[10px] font-semibold transition-all flex items-center gap-1 ml-auto"
                        >
                          <Eye className="w-3 h-3" /> Ver
                        </button>
                      ) : isPartial ? (
                        <button
                          disabled={!!receivingId}
                          onClick={(e) => { e.stopPropagation(); onReceive(po.id) }}
                          className="px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-700 dark:text-amber-400 border border-amber-500/25 text-[10px] font-bold transition-all disabled:opacity-50 flex items-center gap-1"
                        >
                          {receivingId === po.id && <Loader2 className="w-3 h-3 animate-spin" />}
                          {receivingId === po.id ? 'Cargando...' : 'Recibir saldo'}
                        </button>
                      ) : (
                        <button
                          disabled={!!receivingId}
                          onClick={(e) => { e.stopPropagation(); onReceive(po.id) }}
                          className="px-2.5 py-1 rounded-lg bg-theme-accent hover:bg-theme-accent-hover text-white text-[10px] font-bold transition-all active:scale-95 disabled:opacity-50 flex items-center gap-1"
                        >
                          {receivingId === po.id && <Loader2 className="w-3 h-3 animate-spin" />}
                          {receivingId === po.id ? 'Cargando...' : 'Recibir'}
                        </button>
                      )}
                       </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {documentToView && <ReceiptDocumentViewerModal documentId={documentToView.id} documentType={documentToView.document_type} documentNumber={documentToView.document_number} fileName={documentToView.file_name} onClose={() => setDocumentToView(null)} />}
      </div>
    </div>
  )
}

// ─── Compact List (left side when detail is open) ─────────────────────────────

function CompactList({
  filteredPOs,
  selectedId,
  onSelect,
  onPrefetch,
}: {
  filteredPOs: PurchaseOrderPending[]
  selectedId: string
  onSelect: (po: PurchaseOrderPending) => void
  onPrefetch: (poId: string) => void
}) {
  return (
    <div className="flex-1 overflow-y-auto">
      {filteredPOs.map(po => {
        const pct = po.qty_ordered > 0 ? Math.min(100, Math.round((po.qty_received / po.qty_ordered) * 100)) : 0
        return (
          <button
            key={po.id}
            onClick={() => onSelect(po)}
            onMouseEnter={() => onPrefetch(po.id)}
            className={cn(
              'w-full text-left px-3 py-2.5 border-b border-theme-border/40 transition-colors',
              selectedId === po.id
                ? 'bg-theme-accent/8 border-l-2 border-l-theme-accent'
                : 'hover:bg-theme-text/[0.03] border-l-2 border-l-transparent'
            )}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="font-mono text-[10px] font-bold text-theme-accent">{po.correlative}</span>
              <StatusBadge status={po.status} />
            </div>
            <p className="text-[10px] font-medium text-theme-text truncate mb-1.5">{po.supplier_name}</p>
            <div className="flex items-center gap-2">
              <div className="flex-1 h-0.5 rounded-full bg-theme-text/10">
                <div
                  className={cn('h-full rounded-full', pct === 100 ? 'bg-emerald-500' : pct > 0 ? 'bg-amber-500' : 'bg-blue-400')}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <span className="text-[9px] text-theme-text-muted shrink-0">{pct}%</span>
            </div>
          </button>
        )
      })}
    </div>
  )
}

// ─── Main Panel ───────────────────────────────────────────────────────────────

export function RecepcionesPanel({ canViewEconomics, userKey, companyId }: { canViewEconomics: boolean; userKey?: string; companyId?: string | null }) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const estadoQuery = searchParams.get('estado')
  const queryFilterTab: FilterTab | undefined = estadoQuery ? ESTADO_QUERY_TO_FILTER[estadoQuery] : undefined
  const cacheScope = useMemo(
    () => buildReceiptCacheScope({ companyId, userKey, canViewEconomics }),
    [companyId, userKey, canViewEconomics],
  )
  const initialTray = useMemo(() => getCachedTrayPOs(cacheScope), [cacheScope])
  const initialUi = useMemo(() => getSavedTrayUiState(cacheScope), [cacheScope])

  const [pos, setPos] = useState<PurchaseOrderPending[]>(() => initialTray ?? [])
  const [loading, setLoading] = useState(() => initialTray == null)
  const [search, setSearch] = useState(() => initialUi?.search ?? '')
  const [filterTab, setFilterTab] = useState<FilterTab>(() => queryFilterTab ?? initialUi?.filterTab ?? 'ALL')
  const prefetchedScopeRef = useRef<string | null>(null)

  const [receivingId, setReceivingId] = useState<string | null>(null)
  const handleReceive = (id: string) => {
    if (receivingId) return
    saveTrayUiState(cacheScope, {
      search,
      filterTab,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    })
    setReceivingId(id)
    router.push(`/dashboard/logistica/recepciones/${id}`)
  }

  // null = tray view (no detail). string = detail open for this poId.
  const [detailPoId, setDetailPoId] = useState<string | null>(null)
  const [operationalPdfPoId, setOperationalPdfPoId] = useState<string | null>(null)

  // Cache: poId → full detail data. Persists between opens.
  const detailCache = useRef<Record<string, any>>({})
  // Track pending prefetch requests to avoid duplicates
  const pendingRequestsRef = useRef<Record<string, boolean>>({})

  const [initialPoIdSet, setInitialPoIdSet] = useState(false)
  
  useEffect(() => {
    if (pos.length > 0 && !initialPoIdSet && typeof window !== 'undefined') {
      let activePoId = null
      
      const flash = sessionStorage.getItem('mym_receipt_success')
      if (flash) {
        try {
          const data = JSON.parse(flash)
          if (data.poId) activePoId = data.poId
        } catch (e) {}
      }
      
      if (!activePoId) {
        const params = new URLSearchParams(window.location.search)
        activePoId = params.get('poId')
      }
      
      if (activePoId) {
        setDetailPoId(activePoId)
      }
      setInitialPoIdSet(true)
    }
  }, [pos, initialPoIdSet])

  const loadPOs = useCallback(async () => {
    const start = performance.now()
    const hasWarmTray = getCachedTrayPOs(cacheScope) != null
    if (!hasWarmTray) setLoading(true)
    try {
      const list = await fetchTrayPOsCached(cacheScope, getPendingReceivablePOs, hasWarmTray)
      setPos(list)
    } finally {
      setLoading(false)
    }
    if (process.env.NODE_ENV === 'development') {
      console.log('loadRecepciones', Math.round(performance.now() - start), 'ms', { warm: hasWarmTray })
    }
    // NO auto-select
  }, [cacheScope])

  useEffect(() => { loadPOs() }, [loadPOs])

  // Persist tray search & filter state across navigation
  useEffect(() => {
    saveTrayUiState(cacheScope, {
      search,
      filterTab,
      scrollY: typeof window !== 'undefined' ? window.scrollY : (initialUi?.scrollY ?? 0),
    })
  }, [cacheScope, search, filterTab, initialUi?.scrollY])

  useEffect(() => {
    const nextFilter = estadoQuery ? ESTADO_QUERY_TO_FILTER[estadoQuery] : undefined
    if (!nextFilter) return
    setFilterTab(current => current === nextFilter ? current : nextFilter)
  }, [estadoQuery])

  const handleFilterTabChange = useCallback((next: FilterTab) => {
    setFilterTab(next)
    const nextEstado = FILTER_TO_ESTADO_QUERY[next]
    if (searchParams.get('estado') === nextEstado) return
    const params = new URLSearchParams(searchParams.toString())
    if (nextEstado) params.set('estado', nextEstado)
    else params.delete('estado')
    const qs = params.toString()
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }, [pathname, router, searchParams])

  // Restore scroll position when returning to tray
  useEffect(() => {
    if (!loading && !detailPoId && initialUi?.scrollY && typeof window !== 'undefined') {
      window.scrollTo({ top: initialUi.scrollY, behavior: 'auto' })
    }
  }, [loading, detailPoId, initialUi?.scrollY])

  // Warm static catalogs + selective prefetch of top visible POs (bounded concurrency, no PDFs/attachments)
  useEffect(() => {
    if (loading || pos.length === 0) return
    if (prefetchedScopeRef.current === cacheScope) return
    prefetchedScopeRef.current = cacheScope

    void fetchLocationsCached(cacheScope, async () => {
      const res = await getLocations({ pageSize: 10000 })
      return res.data.filter(l => l.is_active)
    })
    void fetchWarehousesCached(cacheScope, getActiveReceiptWarehouses)

    const topVisible = pos.slice(0, MAX_INITIAL_PREFETCH_POS)
    void runWithConcurrency(topVisible, MAX_PREFETCH_CONCURRENCY, async (po) => {
      if (po.status === 'RECEPCION_TOTAL') {
        await Promise.all([
          fetchReceiptDetailCached(cacheScope, po.id, () => getPurchaseOrderReceiptDetails(po.id)),
          fetchReceiptInvoicesCached(cacheScope, po.id, () => getPurchaseOrderReceiptInvoices(po.id)),
        ])
      } else {
        await Promise.all([
          fetchWorksheetPoCached(cacheScope, po.id, () => getPurchaseOrderForReceipt(po.id)),
          fetchReceiptInvoicesCached(cacheScope, po.id, () => getPurchaseOrderReceiptInvoices(po.id)),
        ])
      }
    })
  }, [loading, pos, cacheScope])

  const filteredPOs = pos.filter(po => {
    if (filterTab !== 'ALL' && classifyReceptionStatus(po.status) !== filterTab) return false
    return matchesReceiptSearch(po, search)
  })

  // If detail is open and the PO is no longer in filteredPOs → close detail
  useEffect(() => {
    if (detailPoId && !filteredPOs.find(p => p.id === detailPoId)) {
      setDetailPoId(null)
    }
  }, [filteredPOs, detailPoId])

  const counts = {
    all: pos.length,
    pending: pos.filter(p => classifyReceptionStatus(p.status) === 'PENDING').length,
    partial: pos.filter(p => classifyReceptionStatus(p.status) === 'PARTIAL').length,
    received: pos.filter(p => classifyReceptionStatus(p.status) === 'RECEIVED').length,
  }

  const detailSummary = detailPoId ? (filteredPOs.find(p => p.id === detailPoId) ?? null) : null

  const openDetail = (po: PurchaseOrderPending) => setDetailPoId(po.id)
  const closeDetail = () => {
    setDetailPoId(null)
    router.replace('/dashboard/logistica?tab=movimientos&action=recepciones')
  }
  const openOperationalPdf = (poId: string) => setOperationalPdfPoId(poId)

  const prefetchDetail = (poId: string) => {
    const po = pos.find(p => p.id === poId)
    if (po && po.status !== 'RECEPCION_TOTAL') {
      void fetchWorksheetPoCached(cacheScope, poId, () => getPurchaseOrderForReceipt(poId))
    }
    void fetchReceiptInvoicesCached(cacheScope, poId, () => getPurchaseOrderReceiptInvoices(poId))
    if (detailCache.current[poId] || getCachedReceiptDetail(cacheScope, poId) || pendingRequestsRef.current[poId]) return
    pendingRequestsRef.current[poId] = true
    fetchReceiptDetailCached(cacheScope, poId, () => getPurchaseOrderReceiptDetails(poId)).then(data => {
      if (data) {
        detailCache.current[poId] = data
      }
      delete pendingRequestsRef.current[poId]
    }).catch(() => {
      delete pendingRequestsRef.current[poId]
    })
  }

  // Tray mode: no detail open
  if (!detailSummary) {
    return (
      <div className="flex flex-col h-full overflow-hidden bg-theme-surface">
        <TrayTable
          pos={pos}
          loading={loading}
          search={search}
          setSearch={setSearch}
          filterTab={filterTab}
          setFilterTab={handleFilterTabChange}
          counts={counts}
          filteredPOs={filteredPOs}
          onOpenDetail={openDetail}
          onPrefetch={prefetchDetail}
           receivingId={receivingId}
           onReceive={handleReceive}
           onOpenOperationalPdf={openOperationalPdf}
           canViewEconomics={canViewEconomics}
         />
         {operationalPdfPoId && <OperationalPoPdfModal poId={operationalPdfPoId} onClose={() => setOperationalPdfPoId(null)} />}
       </div>
    )
  }

  // Full-width read-only consultation view for completely received POs (REC-UI-02)
  if (detailSummary.status === 'RECEPCION_TOTAL') {
    return (
      <div className="w-full bg-theme-bg">
        <ReceiptConsultationView
          key={detailSummary.id}
          summary={detailSummary}
          cacheScope={cacheScope}
          cachedDetail={detailCache.current[detailSummary.id] ?? getCachedReceiptDetail(cacheScope, detailSummary.id) ?? null}
          onClose={closeDetail}
          onDetailLoaded={(poId, data) => {
            detailCache.current[poId] = data
            setCachedReceiptDetail(cacheScope, poId, data)
          }}
          onOpenOperationalPdf={openOperationalPdf}
          canViewEconomics={canViewEconomics}
        />
        {operationalPdfPoId && <OperationalPoPdfModal poId={operationalPdfPoId} onClose={() => setOperationalPdfPoId(null)} />}
      </div>
    )
  }

  // Master-detail mode: detail open for pending / partial POs
  return (
    <div className="flex h-full overflow-hidden bg-theme-surface">

      {/* ─── LEFT: Compact list ───────────────────────────────────────── */}
      <div className="w-[320px] shrink-0 flex flex-col bg-theme-text/[0.01] border-r border-theme-border">
        {/* List header */}
        <div className="shrink-0 px-3 py-2.5 border-b border-theme-border/60 bg-theme-text/[0.02]">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3 h-3 text-theme-text-muted/50" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Buscar..."
              className={cn(erpInputClass, 'w-full h-7 pl-7 pr-2 rounded-md text-[11px]')}
            />
          </div>
        </div>
        <CompactList
          filteredPOs={filteredPOs}
          selectedId={detailPoId!}
          onSelect={(po) => setDetailPoId(po.id)}
          onPrefetch={prefetchDetail}
        />
      </div>

      {/* ─── RIGHT: Detail ────────────────────────────────────────────── */}
      <div className="flex-1 min-w-0 overflow-hidden">
        <DetailPanel
          key={detailSummary.id}
          summary={detailSummary}
          cachedDetail={detailCache.current[detailSummary.id] ?? getCachedReceiptDetail(cacheScope, detailSummary.id) ?? null}
          onClose={closeDetail}
          onDetailLoaded={(poId, data) => {
            detailCache.current[poId] = data
            setCachedReceiptDetail(cacheScope, poId, data)
          }}
           receivingId={receivingId}
           onReceive={handleReceive}
           onOpenOperationalPdf={openOperationalPdf}
           canViewEconomics={canViewEconomics}
         />
       </div>
       {operationalPdfPoId && <OperationalPoPdfModal poId={operationalPdfPoId} onClose={() => setOperationalPdfPoId(null)} />}

     </div>
  )
}
