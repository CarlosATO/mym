'use client'

import React, { useEffect, useMemo, useState } from 'react'
import * as LucideIcons from 'lucide-react'
import {
  searchLinkableGuideCandidates,
  searchLinkableInvoiceCandidates,
} from '@/app/actions/logistica/recepciones'
import {
  deduplicateInvoiceCandidates,
  filterLinkableGuideCandidatesLocal,
  filterLinkableInvoiceCandidatesLocal,
  type LinkableGuideCandidate,
  type LinkableInvoiceCandidate,
} from '@/lib/logistica/receipt-document-links'
import { formatReceiptMoney } from '@/lib/logistica/receipt-economics'
import { cn } from '@/lib/utils'
import {
  fetchLinkableGuideCandidatesCached,
  fetchLinkableInvoiceCandidatesCached,
  getCachedLinkableGuideCandidates,
  getCachedLinkableInvoiceCandidates,
} from './receipt-cache'

interface BasePickerProps {
  cacheScope: string
  supplierId: string
  purchaseOrderId?: string | null
  canViewAmounts: boolean
  isCommercialOrder?: boolean
  disabled?: boolean
  className?: string
}

interface InvoicePickerProps extends BasePickerProps {
  mode: 'SELECT_INVOICE'
  selectedInvoice: LinkableInvoiceCandidate | null
  onSelectInvoice: (candidate: LinkableInvoiceCandidate | null) => void
}

interface GuidePickerProps extends BasePickerProps {
  mode: 'SELECT_GUIDES'
  selectedGuides: LinkableGuideCandidate[]
  onToggleGuide: (candidate: LinkableGuideCandidate) => void
}

export type ReceiptDocumentLinkPickerProps = InvoicePickerProps | GuidePickerProps

export function ReceiptDocumentLinkPicker(props: ReceiptDocumentLinkPickerProps) {
  const {
    mode,
    cacheScope,
    supplierId,
    purchaseOrderId,
    canViewAmounts,
    isCommercialOrder = false,
    disabled = false,
    className,
  } = props

  const [search, setSearch] = useState('')

  const warmInvoices = useMemo(
    () => (mode === 'SELECT_INVOICE' && supplierId
      ? getCachedLinkableInvoiceCandidates(cacheScope, supplierId, purchaseOrderId)
      : null),
    [mode, cacheScope, supplierId, purchaseOrderId],
  )
  const warmGuides = useMemo(
    () => (mode === 'SELECT_GUIDES' && supplierId
      ? getCachedLinkableGuideCandidates(cacheScope, supplierId, purchaseOrderId)
      : null),
    [mode, cacheScope, supplierId, purchaseOrderId],
  )

  const [baseInvoices, setBaseInvoices] = useState<LinkableInvoiceCandidate[]>(() =>
    deduplicateInvoiceCandidates(warmInvoices?.candidates ?? []),
  )
  const [baseGuides, setBaseGuides] = useState<LinkableGuideCandidate[]>(() =>
    warmGuides?.candidates ?? [],
  )
  const [remoteInvoices, setRemoteInvoices] = useState<LinkableInvoiceCandidate[] | null>(null)
  const [remoteGuides, setRemoteGuides] = useState<LinkableGuideCandidate[] | null>(null)

  const [loadingBase, setLoadingBase] = useState(() =>
    mode === 'SELECT_INVOICE' ? !warmInvoices : !warmGuides,
  )
  const [loadingRemote, setLoadingRemote] = useState(false)
  const [migrationPending, setMigrationPending] = useState(() =>
    Boolean(warmInvoices?.migrationPending || warmGuides?.migrationPending),
  )
  const [error, setError] = useState<string | null>(() =>
    warmInvoices?.error ?? warmGuides?.error ?? null,
  )

  // Initial cached load (deduplicated, 60s TTL)
  useEffect(() => {
    let cancelled = false
    if (!supplierId) return

    if (mode === 'SELECT_INVOICE') {
      const cached = getCachedLinkableInvoiceCandidates(cacheScope, supplierId, purchaseOrderId)
      if (cached) {
        setBaseInvoices(deduplicateInvoiceCandidates(cached.candidates ?? []))
        setMigrationPending(Boolean(cached.migrationPending))
        setError(cached.error ?? null)
        setLoadingBase(false)
        return
      }
      setLoadingBase(true)
      fetchLinkableInvoiceCandidatesCached(
        cacheScope,
        supplierId,
        purchaseOrderId,
        () => searchLinkableInvoiceCandidates({ supplierId, purchaseOrderId, search: null }),
      )
        .then(res => {
          if (cancelled) return
          setBaseInvoices(deduplicateInvoiceCandidates(res.candidates ?? []))
          setMigrationPending(Boolean(res.migrationPending))
          setError(res.error ?? null)
        })
        .catch(() => {
          if (!cancelled) setError('No se pudieron consultar facturas candidatas.')
        })
        .finally(() => {
          if (!cancelled) setLoadingBase(false)
        })
    } else {
      const cached = getCachedLinkableGuideCandidates(cacheScope, supplierId, purchaseOrderId)
      if (cached) {
        setBaseGuides(cached.candidates ?? [])
        setMigrationPending(Boolean(cached.migrationPending))
        setError(cached.error ?? null)
        setLoadingBase(false)
        return
      }
      setLoadingBase(true)
      fetchLinkableGuideCandidatesCached(
        cacheScope,
        supplierId,
        purchaseOrderId,
        () => searchLinkableGuideCandidates({ supplierId, purchaseOrderId, search: null }),
      )
        .then(res => {
          if (cancelled) return
          setBaseGuides(res.candidates ?? [])
          setMigrationPending(Boolean(res.migrationPending))
          setError(res.error ?? null)
        })
        .catch(() => {
          if (!cancelled) setError('No se pudieron consultar guías candidatas.')
        })
        .finally(() => {
          if (!cancelled) setLoadingBase(false)
        })
    }

    return () => {
      cancelled = true
    }
  }, [mode, cacheScope, supplierId, purchaseOrderId])

  const localInvoices = useMemo(
    () => filterLinkableInvoiceCandidatesLocal(baseInvoices, search),
    [baseInvoices, search],
  )
  const localGuides = useMemo(
    () => filterLinkableGuideCandidatesLocal(baseGuides, search),
    [baseGuides, search],
  )

  // Remote fallback ONLY when user typed a query and local cache has 0 matches
  useEffect(() => {
    const trimmed = search.trim()
    if (!trimmed || !supplierId || loadingBase) {
      setRemoteInvoices(null)
      setRemoteGuides(null)
      setLoadingRemote(false)
      return
    }

    const hasLocalMatches = mode === 'SELECT_INVOICE' ? localInvoices.length > 0 : localGuides.length > 0
    if (hasLocalMatches) {
      setRemoteInvoices(null)
      setRemoteGuides(null)
      setLoadingRemote(false)
      return
    }

    let cancelled = false
    setLoadingRemote(true)
    const timer = setTimeout(async () => {
      try {
        if (mode === 'SELECT_INVOICE') {
          const res = await searchLinkableInvoiceCandidates({
            supplierId,
            purchaseOrderId,
            search: trimmed,
          })
          if (cancelled) return
          setRemoteInvoices(deduplicateInvoiceCandidates(res.candidates ?? []))
          if (res.error) setError(res.error)
        } else {
          const res = await searchLinkableGuideCandidates({
            supplierId,
            purchaseOrderId,
            search: trimmed,
          })
          if (cancelled) return
          setRemoteGuides(res.candidates ?? [])
          if (res.error) setError(res.error)
        }
      } catch {
        if (!cancelled) setError('No se pudo completar la búsqueda remota.')
      } finally {
        if (!cancelled) setLoadingRemote(false)
      }
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [mode, supplierId, purchaseOrderId, search, loadingBase, localInvoices.length, localGuides.length])

  const displayedInvoices = remoteInvoices ?? localInvoices
  const displayedGuides = remoteGuides ?? localGuides
  const loading = loadingBase || loadingRemote

  const formatDate = (value: string | null) => {
    if (!value) return '—'
    const parsed = new Date(`${value.slice(0, 10)}T00:00:00`)
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString('es-CL')
  }

  return (
    <div className={cn('space-y-2 rounded-lg border border-theme-border/70 bg-theme-surface p-2.5 text-xs', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-theme-text">
          <LucideIcons.Link2 className="h-3.5 w-3.5 text-theme-accent" />
          {mode === 'SELECT_INVOICE'
            ? 'Seleccionar factura del proveedor'
            : 'Seleccionar guías de despacho del proveedor'}
        </div>
        {mode === 'SELECT_INVOICE' && props.selectedInvoice && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => props.onSelectInvoice(null)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-red-600 hover:bg-red-500/10 disabled:opacity-50"
          >
            <LucideIcons.X className="h-3 w-3" />
            Quitar FA {props.selectedInvoice.invoice_folio}
          </button>
        )}
      </div>

      <div className="relative">
        <LucideIcons.Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-theme-text-muted" />
        <input
          type="text"
          value={search}
          disabled={disabled}
          onChange={e => setSearch(e.target.value)}
          placeholder={
            mode === 'SELECT_INVOICE'
              ? 'Buscar por folio, OC o recepción...'
              : 'Buscar guía por folio, REC o OC...'
          }
          className="h-8 w-full rounded-lg border border-theme-border bg-theme-bg pl-8 pr-3 text-xs text-theme-text placeholder:text-theme-text-muted/60 focus:border-theme-accent focus:outline-none"
        />
      </div>

      {migrationPending && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
          La vinculación documental requiere aplicar la migración pendiente en base de datos.
        </div>
      )}

      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-600 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-theme-text-muted">
          <LucideIcons.Loader2 className="h-3.5 w-3.5 animate-spin text-theme-accent" />
          Buscando documentos candidatos...
        </div>
      ) : mode === 'SELECT_INVOICE' ? (
        displayedInvoices.length === 0 ? (
          <p className="py-1 text-[11px] text-theme-text-muted">
            No se encontraron facturas del proveedor para el criterio ingresado.
          </p>
        ) : (
          <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
            {displayedInvoices.map(candidate => {
              const selected = props.selectedInvoice?.candidate_key === candidate.candidate_key
              return (
                <button
                  key={candidate.candidate_key}
                  type="button"
                  disabled={disabled || candidate.is_ambiguous}
                  onClick={() => props.onSelectInvoice(selected ? null : candidate)}
                  className={cn(
                    'flex w-full items-start justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors disabled:opacity-50',
                    selected
                      ? 'border-theme-accent bg-theme-accent/10'
                      : 'border-theme-border/60 bg-theme-bg/40 hover:bg-theme-text/5',
                  )}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] font-bold text-theme-text">
                        FA {candidate.invoice_folio}
                      </span>
                      {candidate.dte_code && (
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[9px] font-bold text-indigo-700 dark:text-indigo-300">
                          DTE {candidate.dte_code}
                        </span>
                      )}
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[9px] font-bold uppercase',
                          candidate.is_same_purchase_order
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-500/15 text-theme-text-muted',
                        )}
                      >
                        {candidate.is_same_purchase_order ? 'Misma OC' : 'Otra OC'}
                      </span>
                      {candidate.cxp_invoice_id && (
                        <span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-blue-700 dark:text-blue-300">
                          CxP {candidate.cxp_validation_status === 'VALIDATED' ? 'Validada' : 'Registrada'}
                        </span>
                      )}
                      {!candidate.cxp_invoice_id && !candidate.invoice_receipt_id && candidate.bsale_third_party_document_id && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-700 dark:text-amber-300">
                          Bsale
                        </span>
                      )}
                      {candidate.is_ambiguous && (
                        <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-red-700 dark:text-red-300">
                          Coincidencia ambigua
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[10px] text-theme-text-muted">
                      Fecha: {formatDate(candidate.issue_date)}
                      {candidate.purchase_order_correlatives.length > 0
                        ? ` · OC: ${candidate.purchase_order_correlatives.join(', ')}`
                        : ''}
                      {candidate.invoice_receipt_numbers.length > 0
                        ? ` · Rec: ${candidate.invoice_receipt_numbers.join(', ')}`
                        : ''}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    {canViewAmounts && candidate.total_amount != null && (
                      <div className="font-mono text-[11px] font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
                        {formatReceiptMoney(Number(candidate.total_amount), { alwaysShowCents: isCommercialOrder })}
                      </div>
                    )}
                    <div className="text-[10px] text-theme-accent font-semibold">
                      {candidate.is_ambiguous ? 'Bloqueado' : selected ? 'Seleccionada' : 'Seleccionar'}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        )
      ) : displayedGuides.length === 0 ? (
        <p className="py-1 text-[11px] text-theme-text-muted">
          No hay guías de despacho pendientes de vinculación para este proveedor.
        </p>
      ) : (
        <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
          {displayedGuides.map(candidate => {
            const selected = props.selectedGuides.some(
              g => g.guide_receipt_id === candidate.guide_receipt_id,
            )
            return (
              <button
                key={candidate.guide_receipt_id}
                type="button"
                disabled={disabled}
                onClick={() => props.onToggleGuide(candidate)}
                className={cn(
                  'flex w-full items-start justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors disabled:opacity-50',
                  selected
                    ? 'border-theme-accent bg-theme-accent/10'
                    : 'border-theme-border/60 bg-theme-bg/40 hover:bg-theme-text/5',
                )}
              >
                <div className="flex min-w-0 items-start gap-2">
                  <span
                    className={cn(
                      'mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border',
                      selected
                        ? 'border-theme-accent bg-theme-accent text-white'
                        : 'border-theme-border bg-theme-bg',
                    )}
                  >
                    {selected && <LucideIcons.Check className="h-2.5 w-2.5" />}
                  </span>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] font-bold text-theme-text">
                        GD {candidate.guide_folio ?? 'S/F'}
                      </span>
                      <span className="font-mono text-[10px] text-theme-text-muted">
                        ({candidate.receipt_number})
                      </span>
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[9px] font-bold uppercase',
                          candidate.is_same_purchase_order
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-500/15 text-theme-text-muted',
                        )}
                      >
                        {candidate.is_same_purchase_order ? 'Misma OC' : 'Otra OC'}
                      </span>
                    </div>
                    <div className="truncate text-[10px] text-theme-text-muted">
                      Fecha: {formatDate(candidate.document_date)} · OC: {candidate.purchase_order_correlative}
                    </div>
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  {canViewAmounts && candidate.receipt_total_gross != null && (
                    <div className="font-mono text-[11px] font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
                      {formatReceiptMoney(Number(candidate.receipt_total_gross), { alwaysShowCents: isCommercialOrder })}
                    </div>
                  )}
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
