'use client'

import React, { useState } from 'react'
import * as LucideIcons from 'lucide-react'
import { toast } from 'sonner'
import {
  linkReceiptDocuments,
  searchLinkableGuideCandidates,
  searchLinkableInvoiceCandidates,
  unlinkReceiptDocument,
  type ReceiptInvoiceSummary,
} from '@/app/actions/logistica/recepciones'
import { erpInputClass } from '@/lib/form-styles'
import type {
  LinkableGuideCandidate,
  LinkableInvoiceCandidate,
} from '@/lib/logistica/receipt-document-links'
import { cn } from '@/lib/utils'
import {
  invalidateReceiptDocumentLinkCaches,
  prefetchLinkableGuideCandidatesCached,
  prefetchLinkableInvoiceCandidatesCached,
} from './receipt-cache'
import { ReceiptDocumentLinkPicker } from './receipt-document-link-picker'

interface RegisteredDocumentsPanelProps {
  cacheScope: string
  poId: string
  supplierId?: string | null
  documents: ReceiptInvoiceSummary[]
  selectedDocumentId: string | null
  onToggleFilter: (documentId: string) => void
  onViewDocument: (doc: ReceiptInvoiceSummary) => void
  onDocumentsChanged: () => void
  canViewAmounts: boolean
  isCommercialOrder?: boolean
  canUnlinkDocumentLinks?: boolean
  className?: string
}

export function RegisteredDocumentsPanel({
  cacheScope,
  poId,
  supplierId,
  documents,
  selectedDocumentId,
  onToggleFilter,
  onViewDocument,
  onDocumentsChanged,
  canViewAmounts,
  isCommercialOrder = false,
  canUnlinkDocumentLinks = false,
  className,
}: RegisteredDocumentsPanelProps) {
  const [activeDocId, setActiveDocId] = useState<string | null>(null)
  const [selectedInvoice, setSelectedInvoice] = useState<LinkableInvoiceCandidate | null>(null)
  const [selectedGuides, setSelectedGuides] = useState<LinkableGuideCandidate[]>([])
  const [savingLinks, setSavingLinks] = useState(false)

  const [unlinkTarget, setUnlinkTarget] = useState<{
    docId: string
    linkId: string
    label: string
    affectedPoIds: string[]
  } | null>(null)
  const [unlinkReason, setUnlinkReason] = useState('')
  const [unlinking, setUnlinking] = useState(false)

  if (documents.length === 0) return null

  const activeDoc = activeDocId ? documents.find(d => d.id === activeDocId) ?? null : null

  async function handleSaveLinks(doc: ReceiptInvoiceSummary) {
    if (savingLinks || !doc.receipt_id) return
    const isGd = doc.document_type === 'GD'
    if (isGd && !selectedInvoice) return
    if (!isGd && selectedGuides.length === 0) return

    const links = isGd && selectedInvoice
      ? [{
          guide_receipt_id: doc.receipt_id,
          invoice_receipt_id: selectedInvoice.invoice_receipt_id,
          cxp_invoice_id: selectedInvoice.cxp_invoice_id,
          bsale_third_party_document_id: selectedInvoice.bsale_third_party_document_id,
          invoice_folio: selectedInvoice.invoice_folio,
          invoice_dte_code: selectedInvoice.dte_code,
          link_source: 'POST_RECEIPT' as const,
        }]
      : selectedGuides.map(guide => ({
          guide_receipt_id: guide.guide_receipt_id,
          invoice_receipt_id: doc.receipt_id,
          invoice_folio: doc.document_number ?? '',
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
        poId,
        ...(selectedInvoice?.purchase_order_ids ?? []),
        ...selectedGuides.map(g => g.purchase_order_id),
      ]
      invalidateReceiptDocumentLinkCaches(affectedPoIds, supplierId)
      setActiveDocId(null)
      setSelectedInvoice(null)
      setSelectedGuides([])
      onDocumentsChanged()
      toast.success(
        result.idempotent
          ? 'La vinculación documental ya se encontraba registrada.'
          : 'Vinculación documental registrada correctamente.',
      )
    } catch (error) {
      console.error('Error linking historical receipt document:', error)
      toast.error('No se pudo guardar la vinculación documental.')
    } finally {
      setSavingLinks(false)
    }
  }

  async function handleConfirmUnlink() {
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
      invalidateReceiptDocumentLinkCaches([poId, ...unlinkTarget.affectedPoIds], supplierId)
      setUnlinkTarget(null)
      setUnlinkReason('')
      onDocumentsChanged()
      toast.success('Vinculación desactivada conservando el historial.')
    } catch (error) {
      console.error('Error unlinking historical receipt document:', error)
      toast.error('No se pudo desvincular el documento.')
    } finally {
      setUnlinking(false)
    }
  }

  return (
    <section className={cn('h-fit min-w-0 overflow-hidden rounded-xl border border-theme-border bg-theme-surface/50 px-3 py-2 text-xs', className)}>
      <div className="flex items-center justify-between gap-2 border-b border-theme-border/60 pb-1">
        <h3 className="flex min-w-0 items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-theme-text">
          <LucideIcons.Receipt className="h-3.5 w-3.5 shrink-0 text-theme-accent" />
          <span>Documentos ya registrados</span>
        </h3>
        <span className="shrink-0 text-[10px] font-bold text-theme-text-muted">
          {documents.length}
        </span>
      </div>

      <div className="mt-1.5 overflow-x-auto overscroll-x-contain">
        <div className="flex min-w-max flex-nowrap items-stretch gap-2 py-0.5">
          {documents.map(doc => {
            const isGd = doc.document_type === 'GD'
            const isFiltered = selectedDocumentId === doc.id
            const canLink = Boolean(supplierId && doc.receipt_id && (!isGd || !doc.linked_invoice))
            const isActiveLinkDoc = activeDocId === doc.id

            return (
              <div
                key={doc.id}
                className={cn(
                  'flex w-40 shrink-0 flex-col justify-between gap-1.5 rounded-lg border p-2 transition-colors',
                  isFiltered
                    ? 'border-theme-accent bg-theme-accent/10 shadow-xs'
                    : 'border-theme-border/60 bg-theme-surface/70 hover:border-theme-border',
                )}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <button
                    type="button"
                    disabled={!doc.has_file}
                    onClick={() => onViewDocument(doc)}
                    aria-label={doc.has_file
                      ? `Abrir ${doc.document_type} ${doc.document_number || 'sin número'}`
                      : `${doc.document_type} ${doc.document_number || 'sin número'} sin archivo adjunto`}
                    title={doc.has_file
                      ? `Abrir respaldo de ${doc.document_type} ${doc.document_number || ''}`
                      : 'Sin archivo adjunto'}
                    className={cn(
                      'flex min-w-0 items-center gap-1.5 text-left rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent/70',
                      doc.has_file
                        ? 'cursor-pointer text-theme-accent hover:opacity-80'
                        : 'cursor-not-allowed text-theme-text-muted/60',
                    )}
                  >
                    <LucideIcons.FileText className="h-5 w-5 shrink-0" strokeWidth={1.7} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1">
                        <span className="rounded bg-theme-text/10 px-1 py-0.2 text-[9px] font-bold text-theme-text">
                          {doc.document_type}
                        </span>
                        <span className="truncate font-mono text-[11px] font-bold text-theme-text">
                          {doc.document_number || '—'}
                        </span>
                      </div>
                      {doc.receipt_number && (
                        <div className="truncate font-mono text-[9px] text-theme-text-muted">
                          {doc.receipt_number}
                        </div>
                      )}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => onToggleFilter(doc.id)}
                    aria-label={isFiltered ? `Quitar filtro de ${doc.document_type}` : `Filtrar por ${doc.document_type}`}
                    aria-pressed={isFiltered}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[9px] font-bold transition-colors',
                      isFiltered
                        ? 'bg-theme-accent text-white'
                        : 'bg-theme-text/5 text-theme-text-muted hover:text-theme-text',
                    )}
                  >
                    <LucideIcons.Filter className="h-2.5 w-2.5" />
                    <span>{isFiltered ? 'Filtrada' : 'Filtrar'}</span>
                  </button>
                </div>

                {/* Existing relations */}
                {isGd && doc.linked_invoice && (
                  <div className="flex flex-wrap items-center justify-between gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300">
                    <span className="inline-flex items-center gap-1 truncate">
                      <LucideIcons.Link2 className="h-2.5 w-2.5 shrink-0" />
                      GD {doc.document_number || '—'} → FA {doc.linked_invoice.invoice_folio}
                      {doc.linked_invoice.invoice_dte_code ? ` (${doc.linked_invoice.invoice_dte_code})` : ''}
                    </span>
                    {canUnlinkDocumentLinks && (
                      <button
                        type="button"
                        onClick={() => {
                          setUnlinkTarget({
                            docId: doc.id,
                            linkId: doc.linked_invoice!.id,
                            label: `FA ${doc.linked_invoice!.invoice_folio}`,
                            affectedPoIds: [],
                          })
                          setUnlinkReason('')
                        }}
                        className="shrink-0 font-bold text-red-600 hover:underline dark:text-red-400"
                      >
                        Desvincular
                      </button>
                    )}
                  </div>
                )}

                {!isGd && (doc.linked_guides?.length ?? 0) > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {doc.linked_guides!.map(guide => (
                      <span
                        key={guide.id}
                        className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300"
                      >
                        <LucideIcons.Link2 className="h-2.5 w-2.5 shrink-0" />
                        GD {guide.guide_folio ?? guide.receipt_number}
                        {canUnlinkDocumentLinks && (
                          <button
                            type="button"
                            title="Desvincular guía"
                            onClick={() => {
                              setUnlinkTarget({
                                docId: doc.id,
                                linkId: guide.id,
                                label: `GD ${guide.guide_folio ?? guide.receipt_number}`,
                                affectedPoIds: [guide.purchase_order_id],
                              })
                              setUnlinkReason('')
                            }}
                            className="ml-0.5 rounded px-0.5 font-bold text-red-600 hover:bg-red-500/15 dark:text-red-400"
                          >
                            ×
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                )}

                {canLink && (
                  <button
                    type="button"
                    onMouseEnter={() => {
                      if (!supplierId) return
                      if (isGd) {
                        prefetchLinkableInvoiceCandidatesCached(cacheScope, supplierId, poId, () =>
                          searchLinkableInvoiceCandidates({ supplierId, purchaseOrderId: poId, search: null }),
                        )
                      } else {
                        prefetchLinkableGuideCandidatesCached(cacheScope, supplierId, poId, () =>
                          searchLinkableGuideCandidates({ supplierId, purchaseOrderId: poId, search: null }),
                        )
                      }
                    }}
                    onFocus={() => {
                      if (!supplierId) return
                      if (isGd) {
                        prefetchLinkableInvoiceCandidatesCached(cacheScope, supplierId, poId, () =>
                          searchLinkableInvoiceCandidates({ supplierId, purchaseOrderId: poId, search: null }),
                        )
                      } else {
                        prefetchLinkableGuideCandidatesCached(cacheScope, supplierId, poId, () =>
                          searchLinkableGuideCandidates({ supplierId, purchaseOrderId: poId, search: null }),
                        )
                      }
                    }}
                    onClick={() => {
                      setActiveDocId(isActiveLinkDoc ? null : doc.id)
                      setSelectedInvoice(null)
                      setSelectedGuides([])
                    }}
                    className="inline-flex w-full items-center justify-center gap-1 rounded border border-theme-accent/30 bg-theme-accent/5 px-1.5 py-1 text-[10px] font-semibold text-theme-accent hover:bg-theme-accent/15"
                  >
                    <LucideIcons.Link2 className="h-2.5 w-2.5" />
                    {isActiveLinkDoc ? 'Cerrar' : isGd ? 'Vincular' : 'Vincular guías'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {unlinkTarget && (
        <div className="mt-2 space-y-1.5 rounded-md border border-red-500/30 bg-red-500/5 p-2">
          <div className="text-[10px] font-semibold text-red-700 dark:text-red-300">
            Desvincular {unlinkTarget.label} (se conservará historial)
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={unlinkReason}
              onChange={e => setUnlinkReason(e.target.value)}
              placeholder="Motivo obligatorio de desvinculación..."
              maxLength={500}
              className={cn(erpInputClass, 'h-7 min-w-[220px] flex-1 text-[10px]')}
            />
            <button
              type="button"
              onClick={handleConfirmUnlink}
              disabled={unlinking || unlinkReason.trim().length < 3}
              className="rounded bg-red-600 px-2.5 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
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

      {activeDoc && supplierId && (
        <div className="mt-2 space-y-2 rounded-md border border-theme-accent/30 bg-theme-accent/[0.03] p-2">
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-theme-text">
            <span>
              {activeDoc.document_type === 'GD'
                ? `Vincular factura a GD ${activeDoc.document_number || activeDoc.receipt_number || ''}`
                : `Vincular guías a FA ${activeDoc.document_number || activeDoc.receipt_number || ''}`}
            </span>
          </div>

          {activeDoc.document_type === 'GD' ? (
            <ReceiptDocumentLinkPicker
              mode="SELECT_INVOICE"
              cacheScope={cacheScope}
              supplierId={supplierId}
              purchaseOrderId={poId}
              canViewAmounts={canViewAmounts}
              isCommercialOrder={isCommercialOrder}
              disabled={savingLinks}
              selectedInvoice={selectedInvoice}
              onSelectInvoice={setSelectedInvoice}
            />
          ) : (
            <ReceiptDocumentLinkPicker
              mode="SELECT_GUIDES"
              cacheScope={cacheScope}
              supplierId={supplierId}
              purchaseOrderId={poId}
              canViewAmounts={canViewAmounts}
              isCommercialOrder={isCommercialOrder}
              disabled={savingLinks}
              selectedGuides={selectedGuides}
              onToggleGuide={guide =>
                setSelectedGuides(prev =>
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
              onClick={() => handleSaveLinks(activeDoc)}
              disabled={
                savingLinks ||
                (activeDoc.document_type === 'GD' ? !selectedInvoice : selectedGuides.length === 0)
              }
              className="rounded bg-theme-accent px-2.5 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
            >
              {savingLinks ? 'Vinculando...' : 'Guardar asociación'}
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveDocId(null)
                setSelectedInvoice(null)
                setSelectedGuides([])
              }}
              className="text-[10px] font-semibold text-theme-text-muted hover:text-theme-text"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
