'use client'

import { useCallback, useMemo, useState } from 'react'
import { Download, Eye, FolderOpen, Loader2, X } from 'lucide-react'
import {
  getCxpBsaleDocumentSignedUrl,
  getCxpWarehouseReceiptDocuments,
  getCxpWarehouseReceiptDocumentSignedUrl,
} from '@/app/actions/cuentas-por-pagar'
import type { PurchaseOrderInvoiceDocument } from '@/app/actions/adquisiciones/purchase-orders'
import { formatCivilDate } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import { PurchaseOrderInvoiceViewerModal } from '@/modules/adquisiciones/ordenes-compra/purchase-order-invoice-viewer-modal'
import { buildCxpCacheScope, fetchWarehouseDocsCached } from './cxp-cache'
import {
  buildAssociatedDocumentsForEntry,
  type AssociatedInvoiceDocumentItem,
} from './associated-documents-model'
import type { ReconciledInvoiceEntry } from './bsale-bodega-reconciliation'

type ViewerState =
  | {
      kind: 'BSALE_PDF'
      bsaleDocumentId: number
      correlative: string
      supplierName: string
      documents: PurchaseOrderInvoiceDocument[]
      initialDocumentId: string
    }
  | {
      kind: 'BODEGA_RECEIPTS'
      receiptIds: string[]
      correlative: string
      supplierName: string
      documents: PurchaseOrderInvoiceDocument[]
      initialDocumentId?: string
    }

export function AssociatedDocumentsModal({
  entry,
  cacheScope,
  onClose,
}: {
  entry: ReconciledInvoiceEntry
  cacheScope?: string
  onClose: () => void
}) {
  const effectiveScope = useMemo(
    () => cacheScope || buildCxpCacheScope({ companyId: entry.companyId }),
    [cacheScope, entry.companyId],
  )
  const [viewer, setViewer] = useState<ViewerState | null>(null)
  const [loadingDocId, setLoadingDocId] = useState<string | null>(null)
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const documents = useMemo(() => buildAssociatedDocumentsForEntry(entry), [entry])
  const folioTitle = entry.documentFolio
    ? `${entry.codeSii === '34' ? 'FE' : 'FA'} ${entry.documentFolio}`
    : 'FA S/F'
  const supplierName = entry.bodegaSupplierName ?? entry.bsaleSupplierName ?? 'Proveedor sin nombre'

  const handleViewDocument = useCallback(
    async (doc: AssociatedInvoiceDocumentItem) => {
      if (!doc.hasAttachment || loadingDocId) return
      setError(null)
      if (doc.kind === 'BSALE_PDF' && doc.bsaleDocumentId) {
        const docId = `bsale:${doc.bsaleDocumentId}`
        setViewer({
          kind: 'BSALE_PDF',
          bsaleDocumentId: doc.bsaleDocumentId,
          correlative: folioTitle,
          supplierName,
          documents: [
            {
              id: docId,
              document_number: `SII ${entry.codeSii ?? 'DTE'} · ${entry.documentFolio ?? ''}`,
              file_name: `Bsale-DTE-${entry.codeSii ?? '33'}-${entry.documentFolio ?? doc.bsaleDocumentId}.pdf`,
              mime_type: 'application/pdf',
              has_file: true,
            },
          ],
          initialDocumentId: docId,
        })
        return
      }

      if (doc.kind === 'BODEGA_RECEIPT' && doc.receiptId) {
        const receiptId = doc.receiptId
        setLoadingDocId(doc.id)
        try {
          const res = await fetchWarehouseDocsCached(
            effectiveScope,
            [receiptId],
            () => getCxpWarehouseReceiptDocuments([receiptId]),
          )
          if ('error' in res) {
            setError(res.error)
            return
          }
          const available = res.documents.filter(d => d.has_file)
          if (available.length === 0) {
            setError('Este documento no tiene archivo adjunto disponible en Bodega.')
            return
          }
          setViewer({
            kind: 'BODEGA_RECEIPTS',
            receiptIds: [doc.receiptId],
            correlative: folioTitle,
            supplierName,
            documents: available,
            initialDocumentId: available[0]?.id,
          })
        } catch {
          setError('No se pudo cargar el comprobante de Bodega.')
        } finally {
          setLoadingDocId(null)
        }
      }
    },
    [effectiveScope, entry.codeSii, entry.documentFolio, folioTitle, loadingDocId, supplierName],
  )

  const handleDownloadDocument = useCallback(
    async (doc: AssociatedInvoiceDocumentItem) => {
      if (!doc.hasAttachment || downloadingDocId) return
      setDownloadingDocId(doc.id)
      setError(null)
      try {
        let signedResult: { signedUrl: string; downloadUrl: string; fileName: string } | { error: string }
        if (doc.kind === 'BSALE_PDF' && doc.bsaleDocumentId) {
          signedResult = await getCxpBsaleDocumentSignedUrl(doc.bsaleDocumentId)
        } else if (doc.kind === 'BODEGA_RECEIPT' && doc.receiptId) {
          const receiptId = doc.receiptId
          const docsRes = await fetchWarehouseDocsCached(
            effectiveScope,
            [receiptId],
            () => getCxpWarehouseReceiptDocuments([receiptId]),
          )
          if ('error' in docsRes) {
            setError(docsRes.error)
            return
          }
          const firstAvailable = docsRes.documents.find(d => d.has_file)
          if (!firstAvailable) {
            setError('Este documento no tiene archivo adjunto disponible.')
            return
          }
          signedResult = await getCxpWarehouseReceiptDocumentSignedUrl(
            [doc.receiptId],
            firstAvailable.id,
          )
        } else {
          return
        }

        if ('error' in signedResult) {
          setError(signedResult.error)
          return
        }
        const anchor = document.createElement('a')
        anchor.href = signedResult.downloadUrl
        anchor.download = signedResult.fileName
        anchor.target = '_blank'
        anchor.rel = 'noopener noreferrer'
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
      } catch {
        setError('No se pudo descargar el comprobante.')
      } finally {
        setDownloadingDocId(null)
      }
    },
    [downloadingDocId, effectiveScope],
  )

  const loadViewerSignedUrl = useCallback(
    async (documentId: string) => {
      if (!viewer) return { error: 'Visor no inicializado.' }
      if (viewer.kind === 'BSALE_PDF') {
        return getCxpBsaleDocumentSignedUrl(viewer.bsaleDocumentId)
      }
      return getCxpWarehouseReceiptDocumentSignedUrl(viewer.receiptIds, documentId)
    },
    [viewer],
  )

  return (
    <>
      <div
        className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]"
        role="dialog"
        aria-modal="true"
        aria-label="Documentos asociados a la factura"
      >
        <div className="w-full max-w-2xl overflow-hidden rounded-xl border border-theme-border bg-theme-bg shadow-2xl">
          <div className="flex items-center justify-between border-b border-theme-border bg-theme-surface px-4 py-2.5">
            <div className="flex items-center gap-2">
              <FolderOpen className="h-4 w-4 text-theme-accent" />
              <h3 className="text-xs font-bold text-theme-text">
                Documentos asociados · {folioTitle}
              </h3>
              <span className="rounded bg-theme-text/10 px-1.5 py-0.5 text-[10px] font-semibold text-theme-text-muted">
                {documents.length}
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar documentos asociados"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-theme-border text-theme-text-muted hover:text-theme-text"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {error && (
            <div className="mx-3 mt-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[11px] text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <div className="max-h-[65vh] overflow-y-auto p-3">
            {documents.length === 0 ? (
              <p className="py-4 text-center text-xs text-theme-text-muted">
                No hay documentos asociados para esta factura.
              </p>
            ) : (
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-theme-border text-[10px] font-semibold uppercase tracking-wider text-theme-text-muted">
                    <th className="px-2 py-1.5">Documento</th>
                    <th className="px-2 py-1.5">Fecha</th>
                    <th className="px-2 py-1.5">Recepción / OC</th>
                    <th className="px-2 py-1.5">Relación</th>
                    <th className="px-2 py-1.5 text-right">Acciones</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-theme-border/60">
                  {documents.map(doc => (
                    <tr key={doc.id} className="hover:bg-theme-surface/60">
                      <td className="px-2 py-2">
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-theme-text/10 px-1.5 py-0.5 font-mono text-[10px] font-bold text-theme-text">
                            {doc.documentType}
                          </span>
                          <span className="font-mono text-[11px] font-semibold text-theme-text">
                            {doc.folio}
                          </span>
                        </div>
                      </td>
                      <td className="px-2 py-2 tabular-nums text-[11px] text-theme-text-muted">
                        {formatCivilDate(doc.date)}
                      </td>
                      <td className="px-2 py-2">
                        <div className="font-mono text-[11px] text-theme-text">
                          {doc.receiptLabel}
                        </div>
                        {doc.purchaseOrderLabel && (
                          <div className="font-mono text-[10px] text-theme-text-muted">
                            {doc.purchaseOrderLabel}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <div className="text-[11px] text-theme-text">{doc.relation}</div>
                        <span
                          className={cn(
                            'mt-0.5 inline-block rounded px-1.5 py-0.5 text-[9px] font-semibold',
                            doc.hasAttachment
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-500/15 text-theme-text-muted',
                          )}
                        >
                          {doc.hasAttachment ? 'Adjunto disponible' : 'Sin adjunto'}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={!doc.hasAttachment || loadingDocId === doc.id}
                            onClick={() => void handleViewDocument(doc)}
                            className="inline-flex items-center gap-1 rounded border border-theme-border bg-theme-surface px-2 py-1 text-[10px] font-semibold text-theme-accent hover:bg-theme-accent/10 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {loadingDocId === doc.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Eye className="h-3 w-3" />
                            )}
                            Visualizar
                          </button>
                          <button
                            type="button"
                            disabled={!doc.hasAttachment || downloadingDocId === doc.id}
                            onClick={() => void handleDownloadDocument(doc)}
                            className="inline-flex items-center gap-1 rounded border border-theme-border bg-theme-surface px-2 py-1 text-[10px] font-semibold text-theme-text hover:bg-theme-text/5 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {downloadingDocId === doc.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Download className="h-3 w-3" />
                            )}
                            Descargar
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {viewer && (
        <PurchaseOrderInvoiceViewerModal
          key={`${viewer.kind}:${viewer.initialDocumentId ?? viewer.documents[0]?.id ?? 'doc'}`}
          correlative={viewer.correlative}
          supplierName={viewer.supplierName}
          documents={viewer.documents}
          initialDocumentId={viewer.initialDocumentId}
          loadSignedUrl={loadViewerSignedUrl}
          onClose={() => setViewer(null)}
        />
      )}
    </>
  )
}
