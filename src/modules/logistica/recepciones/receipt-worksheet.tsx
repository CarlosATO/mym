'use client'

/* Existing operational component uses legacy mutable state and Supabase row shapes. */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, react-hooks/purity */

import React, { useState, useEffect, useMemo, useRef, Fragment } from 'react'
import { useRouter } from 'next/navigation'
import { getActiveReceiptWarehouses, getPurchaseOrderForReceipt, getPurchaseOrderReceiptInvoices, createPurchaseReceipt, type ReceiptInvoiceSummary, type ReceiptWarehouseOption } from '@/app/actions/logistica/recepciones'
import { getLocations, type Location } from '@/app/actions/logistica/locations'
import { createClient } from '@/lib/supabase/client'
import { toast } from 'sonner'
import * as LucideIcons from 'lucide-react'
import { erpInputClass, erpSelectClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import { receiptItemSku } from '@/lib/logistica/receipt-display'
import {
  calculateReceiptEconomics,
  calculateWorksheetLinePreview,
  findWorksheetOverflowItems,
  formatCommercialPrice,
  formatReceiptMoney,
  isCommercialPurchaseOrder,
  roundCurrencyCents,
} from '@/lib/logistica/receipt-economics'
import { OperationalPoPdfModal } from './operational-po-pdf-modal'
import { ReceiptDocumentViewerModal } from './receipt-document-viewer-modal'
import { ReceiptDocumentLinkPicker } from './receipt-document-link-picker'
import { RegisteredDocumentsPanel } from './registered-documents-panel'
import { parseReceiptQuantityDraft } from './receipt-quantity-input'
import type {
  LinkableGuideCandidate,
  LinkableInvoiceCandidate,
  ReceiptDocumentLinkInput,
} from '@/lib/logistica/receipt-document-links'
import {
  buildReceiptCacheScope,
  fetchLocationsCached,
  invalidateReceiptDocumentLinkCaches,
  fetchReceiptInvoicesCached,
  fetchWarehousesCached,
  fetchWorksheetPoCached,
  getCachedLocations,
  getCachedReceiptInvoices,
  getCachedWarehouses,
  getCachedWorksheetPo,
  invalidateReceiptPoCache,
} from './receipt-cache'

interface ReceiptWorksheetProps {
  poId: string
  companyId?: string | null
  profile: { nombre: string; apellido: string; email: string; roles: { name: string } }
  canViewEconomics: boolean
  canViewReceiptAmounts: boolean
}

interface ItemSplit {
  id: string
  quantity: number
  condition: 'CONFORME' | 'DANADO' | 'RECHAZADO' | 'FALTANTE'
  location_id: string
  lot_number: string
  expiration_date: string
  notes: string
}

const acceptedConditions = new Set(['CONFORME', 'DANADO'])

function countsAsReceived(condition: ItemSplit['condition']) {
  return acceptedConditions.has(condition)
}

function fmtCurrency(value: number) {
  return formatReceiptMoney(value)
}

function fmtQuantity(value: number | null | undefined) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('es-CL', { minimumFractionDigits: 0, maximumFractionDigits: 4 })
}

function ReceiptQuantityInput({ value, onChange, label }: { value: number; onChange: (value: number) => void; label: string }) {
  const [draft, setDraft] = useState<string | null>(null)
  return <input
    type="text"
    inputMode="decimal"
    aria-label={label}
    value={draft ?? String(value)}
    onFocus={event => { setDraft(String(value)); if (value === 0) event.currentTarget.select() }}
    onClick={event => { if (value === 0 && (draft === null || draft === '0')) event.currentTarget.select() }}
    onBlur={() => setDraft(null)}
    onWheel={event => event.currentTarget.blur()}
    onKeyDown={event => { if (event.key === 'ArrowUp' || event.key === 'ArrowDown') event.preventDefault() }}
    onChange={event => {
      const parsed = parseReceiptQuantityDraft(event.target.value)
      if (!parsed) return
      setDraft(parsed.draft)
      onChange(parsed.quantity)
    }}
    className={cn(
      erpInputClass,
      'h-7 w-20 rounded-md border-theme-accent/55 bg-theme-surface px-2 text-right text-xs font-bold tabular-nums ring-1 ring-theme-accent/20 focus:border-theme-accent focus:ring-2 focus:ring-theme-accent/30',
    )}
  />
}

export function ReceiptWorksheet({ poId, companyId, profile, canViewEconomics, canViewReceiptAmounts }: ReceiptWorksheetProps) {
  const router = useRouter()
  const cacheScope = useMemo(
    () => buildReceiptCacheScope({ companyId, userKey: profile.email, canViewEconomics, canViewReceiptAmounts }),
    [companyId, profile.email, canViewEconomics, canViewReceiptAmounts],
  )
  const warmPoDetail = useMemo(() => getCachedWorksheetPo<any>(cacheScope, poId), [cacheScope, poId])
  const warmLocations = useMemo(() => getCachedLocations(cacheScope), [cacheScope])
  const warmWarehouses = useMemo(() => getCachedWarehouses(cacheScope), [cacheScope])
  const warmInvoices = useMemo(() => getCachedReceiptInvoices(cacheScope, poId), [cacheScope, poId])
  const hasAllWarm = Boolean(warmPoDetail && warmLocations && warmWarehouses)

  const [poDetail, setPoDetail] = useState<any | null>(() => warmPoDetail)
  const [loading, setLoading] = useState(() => !hasAllWarm)
  const [locations, setLocations] = useState<Location[]>(() => warmLocations ?? [])
  const [warehouses, setWarehouses] = useState<ReceiptWarehouseOption[]>(() => warmWarehouses ?? [])
  const [receivingType, setReceivingType] = useState<'WAREHOUSE' | 'OFFICE'>(() =>
    warmPoDetail?.po?.po_type === 'SERVICIOS' ? 'OFFICE' : 'WAREHOUSE',
  )
  const [mainWarehouseId, setMainWarehouseId] = useState(() => warmPoDetail?.po?.warehouse_id || '')
  const [generalNotes, setGeneralNotes] = useState('')

  // Document metadata state
  const [documentType, setDocumentType] = useState<string>('GD')
  const [documentNumber, setDocumentNumber] = useState<string>('')
  const [documentDate, setDocumentDate] = useState<string>(new Date().toISOString().substring(0, 10))
  const [documentNotes, setDocumentNotes] = useState<string>('')
  const [idempotencyKey] = useState(() => crypto.randomUUID())

  // Attachment state
  const [uploadingFile, setUploadingFile] = useState(false)
  const [attachment, setAttachment] = useState<{
    file_url?: string | null
    storage_bucket: string
    storage_path: string
    file_name: string
    file_size: number
    mime_type: string
    notes?: string
  } | null>(null)

  const [saving, setSaving] = useState(false)
  const [showOperationalPdf, setShowOperationalPdf] = useState(false)
  const [registeredInvoices, setRegisteredInvoices] = useState<ReceiptInvoiceSummary[]>(() => warmInvoices ?? [])
  const [registeredInvoicesLoading, setRegisteredInvoicesLoading] = useState(() => warmInvoices == null)
  const [registeredInvoicesError, setRegisteredInvoicesError] = useState<string | null>(null)
  const [invoiceToView, setInvoiceToView] = useState<ReceiptInvoiceSummary | null>(null)
  const [showLinkPicker, setShowLinkPicker] = useState(false)
  const [selectedInvoiceToLink, setSelectedInvoiceToLink] = useState<LinkableInvoiceCandidate | null>(null)
  const [selectedGuidesToLink, setSelectedGuidesToLink] = useState<LinkableGuideCandidate[]>([])
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null)

  // itemInputs state maps itemId -> Array of ItemSplit
  const [itemInputs, setItemInputs] = useState<Record<string, ItemSplit[]>>({})
  const initializedPoRef = useRef<string | null>(null)
  const [openNotesSplitId, setOpenNotesSplitId] = useState<string | null>(null)
  const [receiptSearchQuery, setReceiptSearchQuery] = useState('')
  const [receiptLineFilter, setReceiptLineFilter] = useState<'ALL' | 'PENDING'>('ALL')

  const selectedInvoice = useMemo(
    () => registeredInvoices.find(invoice => invoice.id === selectedInvoiceId) ?? null,
    [registeredInvoices, selectedInvoiceId],
  )

  // Client-side line filters never mutate canonical state or itemInputs.
  const visibleReceiptItems = useMemo(() => {
    const items: any[] = poDetail?.items ?? []
    const query = receiptSearchQuery.trim().toLocaleLowerCase('es-CL')
    const indexed = items.map((item, originalIndex) => ({ item, originalIndex }))
    const invoiceFiltered = selectedInvoice
      ? indexed.filter(({ item }) => selectedInvoice.purchase_order_item_ids.includes(item.id))
      : indexed
    const statusFiltered = receiptLineFilter === 'PENDING'
      ? invoiceFiltered.filter(({ item }) => Number(item.quantity_pending || 0) > 0)
      : invoiceFiltered
    if (!query) return statusFiltered
    return statusFiltered.filter(({ item }) =>
      [receiptItemSku(item), item.product_description].some(value => (value ?? '').toLocaleLowerCase('es-CL').includes(query))
    )
  }, [poDetail, receiptSearchQuery, receiptLineFilter, selectedInvoice])

  const hiddenItemsWithQuantities = useMemo(() => {
    if (!poDetail?.items) return []
    const visibleIds = new Set(visibleReceiptItems.map(({ item }) => item.id))
    return poDetail.items.filter((item: any) => {
      if (visibleIds.has(item.id)) return false
      const splits = itemInputs[item.id] || []
      return splits.some((s: ItemSplit) => Number(s.quantity || 0) > 0)
    })
  }, [poDetail, visibleReceiptItems, itemInputs])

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

  const auditAmountsAvailable = Boolean(
    selectedInvoice
    && canViewReceiptAmounts
    && Number.isFinite(selectedInvoice.receipt_total_net)
    && Number.isFinite(selectedInvoice.receipt_total_tax)
    && Number.isFinite(selectedInvoice.receipt_total_gross),
  )

  function formatHistoricalAmount(value: number | null | undefined, alwaysShowCents = false) {
    if (value == null || !Number.isFinite(value)) return '—'
    const rounded = roundCurrencyCents(value)
    const hasCents = Math.abs(rounded - Math.round(rounded)) > 1e-6
    const digits = alwaysShowCents || hasCents ? 2 : 0
    return rounded.toLocaleString('es-CL', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  }

  useEffect(() => {
    let active = true
    if (hasAllWarm && warmPoDetail && initializedPoRef.current !== poId) {
      initializedPoRef.current = poId
      const poWarehouse = warmPoDetail.po.warehouse_id || ''
      const initialInputs: Record<string, ItemSplit[]> = {}
      warmPoDetail.items.forEach((item: any) => {
        const itemWh = item.warehouse_id || poWarehouse
        const whLocs = (warmLocations ?? []).filter(l => l.warehouse_id === itemWh)
        const defaultLocId = whLocs.length > 0 ? whLocs[0].id : ''
        initialInputs[item.id] = [
          {
            id: `split-${Date.now()}-${Math.random()}`,
            quantity: 0,
            condition: 'CONFORME',
            location_id: defaultLocId,
            lot_number: '',
            expiration_date: '',
            notes: '',
          },
        ]
      })
      setItemInputs(initialInputs)
    }
    async function loadData() {
      const start = performance.now()
      try {
        if (!hasAllWarm) setLoading(true)
        const [detail, activeLocations, warehouseOptions] = await Promise.all([
          fetchWorksheetPoCached(cacheScope, poId, () => getPurchaseOrderForReceipt(poId), hasAllWarm),
          fetchLocationsCached(cacheScope, async () => {
            const locsRes = await getLocations({ pageSize: 10000 })
            return locsRes.data.filter(l => l.is_active)
          }),
          fetchWarehousesCached(cacheScope, getActiveReceiptWarehouses),
        ])

        if (!active) return
        if (!detail) {
          toast.error('No se pudo cargar la información de la Orden de Compra.')
          router.push('/dashboard/logistica?tab=movimientos&action=recepciones')
          return
        }

        // Background refresh updates canonical PO balances without overwriting user-entered inputs
        setPoDetail(detail)
        setLocations(activeLocations)
        setWarehouses(warehouseOptions)

        if (initializedPoRef.current !== poId) {
          initializedPoRef.current = poId
          const poWarehouse = detail.po.warehouse_id || ''
          setMainWarehouseId(poWarehouse)
          const initialInputs: Record<string, ItemSplit[]> = {}
          detail.items.forEach((item: any) => {
            const itemWh = item.warehouse_id || poWarehouse
            const whLocs = activeLocations.filter(l => l.warehouse_id === itemWh)
            const defaultLocId = whLocs.length > 0 ? whLocs[0].id : ''

            initialInputs[item.id] = [
              {
                id: `split-${Date.now()}-${Math.random()}`,
                quantity: 0,
                condition: 'CONFORME',
                location_id: defaultLocId,
                lot_number: '',
                expiration_date: '',
                notes: ''
              }
            ]
          })
          setItemInputs(initialInputs)
          setReceivingType(detail.po.po_type === 'SERVICIOS' ? 'OFFICE' : 'WAREHOUSE')
        }
        if (process.env.NODE_ENV === 'development') {
          console.log(`openReceiptWorksheet:${poId}`, Math.round(performance.now() - start), 'ms', { warm: hasAllWarm })
        }
      } catch (err) {
        console.error('Error loading PO for receipt:', err)
        if (!hasAllWarm) toast.error('Ocurrió un error al cargar los datos.')
      } finally {
        if (active) setLoading(false)
      }
    }
    loadData()
    return () => { active = false }
  }, [poId, router, cacheScope, hasAllWarm, warmPoDetail, warmLocations])

  useEffect(() => {
    let active = true
    const hasWarm = warmInvoices != null
    if (!hasWarm) {
      setRegisteredInvoices([])
      setRegisteredInvoicesError(null)
      setRegisteredInvoicesLoading(true)
      setSelectedInvoiceId(null)
    }
    void fetchReceiptInvoicesCached(cacheScope, poId, () => getPurchaseOrderReceiptInvoices(poId), hasWarm).then(invoices => {
      if (!active) return
      setRegisteredInvoices(invoices)
      setRegisteredInvoicesLoading(false)
    }).catch(error => {
      if (!active) return
      if (!hasWarm) {
        setRegisteredInvoicesError(error instanceof Error ? error.message : 'No se pudieron cargar las facturas anteriores.')
      }
      setRegisteredInvoicesLoading(false)
    })
    return () => { active = false }
  }, [poId, cacheScope, warmInvoices])

  function toggleInvoiceFilter(invoiceId: string) {
    setSelectedInvoiceId(current => current === invoiceId ? null : invoiceId)
  }

  function handleShowAllLines() {
    setReceiptSearchQuery('')
    setSelectedInvoiceId(null)
    setReceiptLineFilter('ALL')
  }

  function handleMainWarehouseChange(warehouseId: string) {
    setMainWarehouseId(warehouseId)
    setItemInputs(current => {
      const next = { ...current }
      for (const item of poDetail?.items ?? []) {
        if (item.warehouse_id) continue
        const defaultLocationId = locations.find(location => location.warehouse_id === warehouseId)?.id || ''
        next[item.id] = (next[item.id] || []).map(split => split.location_id ? split : { ...split, location_id: defaultLocationId })
      }
      return next
    })
  }

  // Split control handlers
  function addSplit(itemId: string) {
    const item = poDetail?.items.find((it: any) => it.id === itemId)
    if (Number(item?.quantity_pending || 0) <= 0) return
    const poWarehouse = poDetail?.po.warehouse_id || ''
    const itemWh = item?.warehouse_id || poWarehouse
    const whLocs = locations.filter(l => l.warehouse_id === itemWh)
    const defaultLocId = whLocs.length > 0 ? whLocs[0].id : ''

    const newSplit: ItemSplit = {
      id: `split-${Date.now()}-${Math.random()}`,
      quantity: 0,
      condition: 'CONFORME',
      location_id: defaultLocId,
      lot_number: '',
      expiration_date: '',
      notes: ''
    }

    setItemInputs(prev => ({
      ...prev,
      [itemId]: [...(prev[itemId] || []), newSplit]
    }))
  }

  function removeSplit(itemId: string, splitId: string) {
    const item = poDetail?.items.find((it: any) => it.id === itemId)
    if (Number(item?.quantity_pending || 0) <= 0) return
    setItemInputs(prev => {
      const current = prev[itemId] || []
      if (current.length <= 1) return prev // Keep at least one
      return {
        ...prev,
        [itemId]: current.filter(s => s.id !== splitId)
      }
    })
  }

  function updateSplitField(itemId: string, splitId: string, field: keyof ItemSplit, value: any) {
    const item = poDetail?.items.find((it: any) => it.id === itemId)
    if (Number(item?.quantity_pending || 0) <= 0) return
    setItemInputs(prev => {
      const current = prev[itemId] || []
      const updated = current.map(s => {
        if (s.id === splitId) {
          return { ...s, [field]: value }
        }
        return s
      })
      return {
        ...prev,
        [itemId]: updated
      }
    })
  }

  // Handle document file upload to Supabase Storage
  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return

    const companyId = poDetail?.po.company_id
    if (!companyId) {
      toast.error('No se ha encontrado el ID de la empresa activa.')
      return
    }

    // Enforce 20MB limit
    if (file.size > 20971520) {
      toast.error('El archivo supera el límite permitido de 20 MB.')
      return
    }

    // Validate MIME types
    const allowedMimes = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
    if (!allowedMimes.includes(file.type)) {
      toast.error('Tipo de archivo no permitido. Solo se aceptan PDFs, PNG, JPEG y WebP.')
      return
    }

    try {
      setUploadingFile(true)
      const supabase = createClient()

      const safeName = file.name
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-zA-Z0-9.-]/g, "_")

      const filePath = `${companyId}/purchase-receipts/${poId}/${Date.now()}-${safeName}`

      const { error } = await supabase.storage
        .from('recepciones')
        .upload(filePath, file, {
          cacheControl: '3600',
          upsert: false
        })

      if (error) throw error

      // Get public URL just as fallback or metadata reference
      const { data: { publicUrl } } = supabase.storage
        .from('recepciones')
        .getPublicUrl(filePath)

      setAttachment({
        file_url: null, // Don't expose public URL as it's a private bucket
        storage_bucket: 'recepciones',
        storage_path: filePath,
        file_name: file.name,
        file_size: file.size,
        mime_type: file.type,
        notes: documentNotes
      })
      toast.success('Documento subido correctamente.')
    } catch (err: any) {
      console.error('Error uploading file:', err)
      toast.error(`Error al subir archivo: ${err.message || err}`)
    } finally {
      setUploadingFile(false)
    }
  }

  const isCommercialOrder = Boolean(poDetail && isCommercialPurchaseOrder(poDetail.po, poDetail.items))
  const confirmedSnapshotMissing = Boolean(isCommercialOrder && poDetail?.po?.confirmed_snapshot_available === false)
  const overflowItems = useMemo(
    () => findWorksheetOverflowItems(poDetail?.items, itemInputs),
    [poDetail, itemInputs],
  )
  const hasPendingOverflow = overflowItems.length > 0

  // Financial calculations are only available to users authorized for purchase-order economics.
  let grossTotalBeforeDiscount = 0
  let discountTotal = 0
  let netTotal = 0
  let taxTotal = 0
  let grossTotal = 0
  if (canViewReceiptAmounts && poDetail) {
    Object.entries(itemInputs).forEach(([itemId, splits]) => {
      const poItem = poDetail.items.find((it: any) => it.id === itemId)
      if (!poItem) return
      if (Number(poItem.quantity_pending || 0) <= 0) return
      if (isCommercialOrder && poItem.confirmed_commercial_economics) {
        const preview = calculateWorksheetLinePreview(poItem, splits, true)
        grossTotalBeforeDiscount = roundCurrencyCents(grossTotalBeforeDiscount + preview.grossBeforeDiscount)
        discountTotal = roundCurrencyCents(discountTotal + preview.discountAmount)
        netTotal = roundCurrencyCents(netTotal + preview.netAmount)
        taxTotal = roundCurrencyCents(taxTotal + preview.taxAmount)
        return
      }
      const quantity = Number(poItem.quantity || 0)
      const price = Number(poItem.unit_price || 0)
      splits.forEach(split => {
        if (countsAsReceived(split.condition)) {
          const lineEconomics = calculateReceiptEconomics({
            quantity,
            unitPrice: price,
            discountPercent: poItem.discount_percent,
            discountUnitAmount: poItem.discount_unit_amount,
            discountAmount: poItem.discount_amount,
            taxRate: poItem.tax_rate,
          }, Number(split.quantity || 0))
          grossTotalBeforeDiscount += Number(split.quantity || 0) * price
          netTotal += lineEconomics.netAmount
          taxTotal += lineEconomics.taxAmount
        }
      })
    })
  }
  if (!isCommercialOrder) {
    discountTotal = Math.max(0, grossTotalBeforeDiscount - netTotal)
    grossTotal = netTotal + taxTotal
  } else {
    grossTotal = roundCurrencyCents(netTotal + taxTotal)
  }

  function discountLabel(item: any) {
    const percent = Number(item.discount_percent || 0)
    const unit = Number(item.discount_unit_amount || 0)
    const amount = Number(item.discount_amount || 0)
    if (isCommercialOrder) {
      if (amount > 0 && percent > 0) {
        return `Dcto. ${percent}% (-${formatReceiptMoney(amount, { alwaysShowCents: true })})`
      }
      if (amount > 0) {
        return `Dcto. confirmado -${formatReceiptMoney(amount, { alwaysShowCents: true })}`
      }
      return 'Sin descuento'
    }
    if (percent > 0) return `Dcto. ${percent}%`
    if (unit > 0) return `Dcto. $${unit.toLocaleString('es-CL')}/un.`
    if (amount > 0 && Number(item.quantity || 0) > 0) {
      const effective = amount / Number(item.quantity)
      return `Dcto. $${effective.toLocaleString('es-CL')}/un.`
    }
    return 'Sin descuento'
  }

  // Main saving logic
  async function handleSaveReceipt() {
    if (!poDetail || saving) return

    // Prevent saving if active filters hide lines with entered quantities
    if (hiddenItemsWithQuantities.length > 0) {
      toast.error(
        `Hay ${hiddenItemsWithQuantities.length} línea(s) con cantidades ingresadas ocultas por los filtros activos. Revise todas las líneas antes de confirmar para evitar registros no verificados.`,
        {
          action: {
            label: 'Revisar todas las líneas',
            onClick: handleShowAllLines,
          },
          duration: 6000,
        }
      )
      return
    }

    // Prevent submission if commercial PO lacks its CONFIRMED snapshot
    if (confirmedSnapshotMissing) {
      toast.error('Falta el snapshot comercial confirmado de esta Orden de Compra.')
      return
    }

    if (hasPendingOverflow) {
      toast.error('Existen líneas cuya cantidad aceptada supera el saldo pendiente. Corrija el exceso antes de registrar la recepción.')
      return
    }

    // Prevent double submission if PO is already received
    if (poDetail.po.receipt_status === 'RECEPCION_TOTAL' || poDetail.po.status === 'RECEPCION_TOTAL') {
      toast.error('Esta Orden de Compra ya fue recepcionada en su totalidad.')
      return
    }

    // Global location validation
    if (receivingType === 'WAREHOUSE' && !mainWarehouseId) {
      toast.error('Debe seleccionar una bodega de recepción global o en las líneas')
      return
    }

    if (!['FA', 'GD'].includes(documentType)) {
      toast.error('Debe indicar si el documento es FACTURA o GUIA y registrar su número.')
      return
    }
    if (!/^[0-9]+$/.test(documentNumber)) {
      toast.error('Ingrese un solo número de documento, sin puntos, guiones ni espacios.')
      return
    }

    // Prepare payload items
    const payloadItems: any[] = []
    let hasReceivingActivity = false

    for (const item of poDetail.items) {
      const splits = itemInputs[item.id] || []
      const itemWh = item.warehouse_id || mainWarehouseId

      // Validate quantities sum for this item
      let sumQty = 0
      splits.forEach(s => {
        if (countsAsReceived(s.condition)) {
          sumQty += Number(s.quantity || 0)
        }
      })

      const qtyPending = Number(item.quantity_pending || 0)
      if (qtyPending <= 0) continue
      if (sumQty > qtyPending) {
        toast.error(`La suma total de cantidades ingresadas para el producto "${item.product_description}" (${sumQty}) supera la cantidad pendiente (${qtyPending}).`)
        return
      }

      // Check each split configuration
      for (const split of splits) {
        const qty = Number(split.quantity || 0)
        if (qty <= 0) continue // Skip empty splits

        hasReceivingActivity = true

        // CONFORME enter stock, require location if WAREHOUSE
        if (receivingType === 'WAREHOUSE' && item.item_type === 'PRODUCT'
          && (split.condition === 'CONFORME' || split.condition === 'DANADO')) {
          if (!split.location_id) {
            toast.error(`Debe seleccionar una ubicación para el producto "${item.product_description}".`)
            return
          }
          // Validate location matches warehouse
          const locObj = locations.find(l => l.id === split.location_id)
          if (!locObj || locObj.warehouse_id !== itemWh) {
            toast.error(`La ubicación seleccionada para el producto "${item.product_description}" no pertenece a la bodega correspondiente.`)
            return
          }
        }

        payloadItems.push({
          purchase_order_item_id: item.id,
          quantity_received: split.condition === 'CONFORME' || split.condition === 'DANADO' ? qty : 0,
          quantity_rejected: split.condition === 'RECHAZADO' ? qty : 0,
          quantity_missing: split.condition === 'FALTANTE' ? qty : 0,
          location_id: receivingType === 'WAREHOUSE' && (split.condition === 'CONFORME' || split.condition === 'DANADO') ? split.location_id : null,
          lot_number: item.item_type === 'PRODUCT' ? split.lot_number || null : null,
          expiration_date: item.item_type === 'PRODUCT' ? split.expiration_date || null : null,
          condition: split.condition,
          notes: split.notes || null,
          rejection_reason: null,
          difference_reason: null
        })
      }
    }

    if (!hasReceivingActivity) {
      toast.error('Debe ingresar al menos una cantidad mayor a cero en algún ítem/partida para procesar la recepción.')
      return
    }

    try {
      setSaving(true)
      const documentLinks: ReceiptDocumentLinkInput[] =
        documentType === 'GD' && selectedInvoiceToLink
          ? [{
            invoice_receipt_id: selectedInvoiceToLink.invoice_receipt_id,
            cxp_invoice_id: selectedInvoiceToLink.cxp_invoice_id,
            bsale_third_party_document_id: selectedInvoiceToLink.bsale_third_party_document_id,
            invoice_folio: selectedInvoiceToLink.invoice_folio,
            invoice_dte_code: selectedInvoiceToLink.dte_code,
            link_source: 'DURING_GD_RECEIPT',
          }]
          : documentType === 'FA' && selectedGuidesToLink.length > 0
            ? selectedGuidesToLink.map(guide => ({
              guide_receipt_id: guide.guide_receipt_id,
              invoice_folio: documentNumber,
              link_source: 'DURING_FA_RECEIPT',
            }))
            : []

      const payload = {
        purchase_order_id: poDetail.po.id,
        receiving_type: receivingType,
        warehouse_id: receivingType === 'WAREHOUSE' ? mainWarehouseId : null,
        notes: generalNotes,
        document_type: documentType,
        document_number: documentNumber || null,
        document_date: documentDate || null,
        items: payloadItems,
        idempotency_key: idempotencyKey,
        attachment: attachment ? {
          ...attachment,
          notes: documentNotes || attachment.notes || ''
        } : null,
        ...(documentLinks.length > 0 ? { document_links: documentLinks } : {}),
      }
      const res = await createPurchaseReceipt(payload)

      if (res.error) {
        toast.error(`Error al registrar recepción: ${res.error}`)
        return
      }

      if (res.bsale?.status === 'CONFIRMED') {
        toast.success(`Recepción ${res.receipt_number} registrada y sincronizada con BSale.`)
      } else if (res.bsale?.status === 'FAILED') {
        toast.success(`Recepción ${res.receipt_number} registrada en PetGroup. Error de sincronización BSale.`)
      } else if (res.bsale?.status === 'RECONCILIATION_REQUIRED') {
        toast.success(`Recepción ${res.receipt_number} registrada en PetGroup. BSale requiere conciliación.`)
      } else {
        toast.success(`Recepción ${res.receipt_number} registrada en PetGroup. Sincronización BSale pendiente.`)
      }

      invalidateReceiptPoCache(poDetail.po.id)
      const affectedLinkedPoIds = [
        ...(selectedInvoiceToLink?.purchase_order_ids ?? []),
        ...selectedGuidesToLink.map(guide => guide.purchase_order_id),
      ].filter(id => id && id !== poDetail.po.id)
      if (affectedLinkedPoIds.length > 0) {
        invalidateReceiptDocumentLinkCaches(affectedLinkedPoIds)
      }

      sessionStorage.setItem('mym_receipt_success', JSON.stringify({
        poId: poDetail.po.id,
        receiptNumber: res.receipt_number,
        timestamp: Date.now()
      }))

      window.location.assign('/dashboard/logistica?tab=movimientos&action=recepciones')
    } catch (err) {
      console.error('Error confirming receipt:', err)
      toast.error('Error de red o comunicación al guardar la recepción.')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-[400px] flex flex-col items-center justify-center space-y-4">
        <LucideIcons.Loader2 className="w-8 h-8 animate-spin text-theme-accent" />
        <p className="text-xs text-theme-text-muted">Cargando detalles de la orden...</p>
      </div>
    )
  }

  if (!poDetail) return null

  const hasProducts = poDetail.items.some((item: any) => item.item_type === 'PRODUCT')
  const hasServices = poDetail.items.some((item: any) => item.item_type === 'SERVICE')
  const isServiceOnly = hasServices && !hasProducts
  const isMixed = hasProducts && hasServices
  const operationalHelp = isServiceOnly
    ? 'Recepción administrativa: confirme la prestación del servicio y su documento de respaldo.'
    : isMixed
      ? `Productos: recepción física${isCommercialOrder ? ' en unidades internas' : ''}. Servicios: conformidad administrativa.`
      : isCommercialOrder
        ? 'OC Comercial: ingrese las cantidades físicas siempre en unidades internas (incluso si no son múltiplos del factor comercial). Conforme y Dañado ingresan a stock; Rechazado y Faltante no se consideran recibidos.'
        : 'Conforme: se recibe e ingresa a stock. Dañado: se recibe e ingresa a stock y posteriormente puede procesarse mediante Mermas. Rechazado o faltante: no se considera recibido.'
  const totalsHelp = !canViewReceiptAmounts
    ? 'Resumen operativo de cantidades recibidas, faltantes y rechazadas.'
    : isCommercialOrder
      ? 'Vista previa económica calculada por diferencias acumuladas sobre el snapshot confirmado (CONFIRMED) de la OC.'
      : isServiceOnly
        ? 'Totales calculados según los servicios conformados en esta recepción.'
        : isMixed
          ? 'Totales calculados según productos recibidos y servicios conformados.'
          : 'Totales calculados según las cantidades recibidas.'

  return (
    <div className="-mx-4 -my-4 w-[calc(100%+2rem)] space-y-1.5 px-3 pb-2 animate-in fade-in duration-200 md:-mx-6 md:-my-5 md:w-[calc(100%+3rem)] md:px-4">
      {/* Top action header bar */}
      <div className="sticky top-12 z-30 flex flex-col justify-between gap-2 border-b border-theme-border bg-theme-bg py-1.5 md:h-12 md:flex-row md:items-center">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowOperationalPdf(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-theme-border bg-theme-surface px-2.5 py-1.5 text-[11px] font-semibold text-theme-text transition-all hover:bg-theme-text/5"
          >
            <LucideIcons.FileText className="h-3.5 w-3.5 text-theme-accent" /> Ver PDF OC
          </button>
          <button
            onClick={() => router.push('/dashboard/logistica?tab=movimientos&action=recepciones')}
            className="p-1.5 rounded-lg border border-theme-border bg-theme-surface hover:bg-theme-text/5 text-theme-text transition-colors"
            title="Volver a recepciones"
          >
            <LucideIcons.ArrowLeft className="w-4 h-4 text-theme-accent" />
          </button>
          <div>
            <h1 className="text-base font-bold text-theme-text flex flex-wrap items-center gap-2 leading-tight">
              <span>Registrar Recepción</span>
              <span className="text-theme-accent">{poDetail.po.correlative}</span>
              {isCommercialOrder && (
                <span className="rounded border border-theme-accent/30 bg-theme-accent/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-theme-accent">
                  OC Comercial
                </span>
              )}
            </h1>
            <p className="text-[11px] text-theme-text-muted leading-tight">Responsable: {profile.nombre} {profile.apellido}</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => router.push('/dashboard/logistica?tab=movimientos&action=recepciones')}
            className="px-3 py-1.5 rounded-lg border border-theme-border bg-theme-surface hover:bg-theme-text/5 text-[11px] font-semibold text-theme-text transition-all"
          >
            Cancelar
          </button>
          <button
            onClick={handleSaveReceipt}
            disabled={saving || confirmedSnapshotMissing || hasPendingOverflow}
            title={hasPendingOverflow ? 'Corrija las cantidades aceptadas que superan el saldo pendiente antes de registrar' : undefined}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-theme-accent hover:bg-theme-accent-hover text-white text-[11px] font-bold transition-all shadow-md shadow-theme-accent/20 disabled:opacity-50"
          >
            {saving ? (
              <LucideIcons.Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <LucideIcons.CheckCircle2 className="w-3.5 h-3.5" />
            )}
            <span>{saving ? 'Registrando recepción...' : 'Confirmar y Registrar Recepción'}</span>
          </button>
        </div>
      </div>

      {/* Rules and banner instruction alert */}
      <div className="px-2.5 py-1.5 rounded-lg border border-emerald-500/20 bg-emerald-500/5 text-[11px] text-theme-text flex items-center gap-2">
        <LucideIcons.Info className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
        <p className="text-theme-text-muted leading-tight">{operationalHelp}</p>
      </div>

      {confirmedSnapshotMissing && (
        <div role="alert" className="px-3 py-1.5 rounded-lg border border-red-500/30 bg-red-500/10 text-[11px] text-red-700 dark:text-red-300 flex items-center gap-2">
          <LucideIcons.AlertTriangle className="w-4 h-4 shrink-0" />
          <p className="font-semibold">Falta el snapshot comercial confirmado (CONFIRMED) de esta orden; no se puede registrar recepción.</p>
        </div>
      )}

      {/* Metadata layout grid: Supplier and documents */}
      <div className="grid grid-cols-1 items-start gap-2 lg:items-stretch lg:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">

        {/* Left side: Supplier / PO info */}
        <div className="rounded-xl border border-theme-border bg-theme-surface/50 p-2.5 text-xs">
          <h3 className="font-bold text-theme-text uppercase tracking-wider text-[10px] border-b border-theme-border/60 pb-1 flex items-center gap-1.5">
            <LucideIcons.FileText className="w-3.5 h-3.5 text-theme-accent" />
            Información del Proveedor
          </h3>

          <div className="grid grid-cols-2 items-start gap-x-3 gap-y-1 pt-1.5 xl:grid-cols-3">
            <div>
              <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Proveedor</span>
              <p className="mt-0.5 break-words text-sm font-bold text-theme-text" title={poDetail.po.supplier_name}>{poDetail.po.supplier_name}</p>
              {poDetail.po.supplier_rut && <p className="mt-0.5 text-[10px] text-theme-text-muted" title={poDetail.po.supplier_rut}>RUT {poDetail.po.supplier_rut}</p>}
            </div>

            {poDetail.po.supplier_address && !isServiceOnly && (
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Dirección</span>
                <p className="mt-0.5 break-words font-medium text-theme-text" title={poDetail.po.supplier_address}>{poDetail.po.supplier_address}</p>
              </div>
            )}

            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Contacto</span>
                <p className="mt-0.5 break-words font-medium text-theme-text" title={poDetail.po.supplier_contact || undefined}>{poDetail.po.supplier_contact || 'No registra'}</p>
              </div>
              <div>
                <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Teléfono</span>
                <p className="mt-0.5 break-words font-medium text-theme-text" title={poDetail.po.supplier_phone || undefined}>{poDetail.po.supplier_phone || 'No registra'}</p>
              </div>
            </div>

            {!isServiceOnly && <div>
              <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold">Bodega Destino Original</span>
              <p className="mt-0.5 break-words font-semibold text-theme-text" title={poDetail.po.warehouse_name || undefined}>{poDetail.po.warehouse_name || 'Sin bodega predeterminada'}</p>
            </div>}

            <div className={cn('grid gap-2', isServiceOnly ? 'grid-cols-1' : 'col-span-2 grid-cols-2')}>
              <div className="flex flex-col justify-end">
                <div className="flex items-end justify-between mb-1 gap-1">
                  <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold leading-tight">Tipo Recepción</span>
                  <span className="text-[8px] text-theme-text-muted/60 uppercase whitespace-nowrap hidden sm:inline-block">Definido en OC</span>
                </div>
                <div className="flex h-7 items-center rounded-lg border border-theme-border/50 bg-theme-text/[0.02] px-2.5 text-xs font-semibold text-theme-text shadow-sm cursor-default">
                  {receivingType === 'WAREHOUSE' ? 'Física (Bodega)' : 'Administrativa (Oficina)'}
                </div>
              </div>

              {!isServiceOnly && <div className="flex flex-col justify-end">
                <div className="flex items-end justify-between mb-1 gap-1">
                  <span className="text-theme-text-muted uppercase tracking-wider text-[9px] font-semibold leading-tight">Bodega Ingreso</span>
                  <span className="text-[8px] text-theme-text-muted/60 uppercase whitespace-nowrap hidden sm:inline-block">Dato de origen</span>
                </div>
                {poDetail.po.warehouse_id ? (
                  <div className="flex h-7 items-center truncate rounded-lg border border-theme-border/50 bg-theme-text/[0.02] px-2.5 text-[11px] font-semibold text-theme-text shadow-sm cursor-default" title={poDetail.po.warehouse_name || undefined}>
                    {receivingType === 'OFFICE' ? '—' : poDetail.po.warehouse_name}
                  </div>
                ) : (
                  <select
                    value={receivingType === 'OFFICE' ? '' : mainWarehouseId}
                    onChange={e => handleMainWarehouseChange(e.target.value)}
                    disabled={receivingType === 'OFFICE'}
                    className={cn(erpSelectClass, 'h-7 w-full px-2 text-xs')}
                  >
                    <option value="">Seleccionar bodega...</option>
                    {warehouses.map(warehouse => (
                      <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>
                    ))}
                  </select>
                )}
              </div>}
            </div>
          </div>
        </div>

        <div className="min-w-0 space-y-2">
          {/* Center/Right side: Documents and evidence */}
          <div className="h-fit rounded-xl border border-theme-border bg-theme-surface/50 p-2.5 text-xs">
            <h3 className="font-bold text-theme-text uppercase tracking-wider text-[10px] border-b border-theme-border/60 pb-1 flex items-center gap-1.5">
              <LucideIcons.UploadCloud className="w-3.5 h-3.5 text-theme-accent" />
              Documento de Respaldo y Evidencia
            </h3>

            <div className="grid grid-cols-1 gap-2 pt-1.5 sm:grid-cols-2 xl:grid-cols-5">
              <div>
                <label className="block text-[10px] font-bold text-theme-text-muted uppercase mb-1">Tipo Documento</label>
                <select
                  value={documentType}
                  onChange={e => {
                    const nextType = e.target.value
                    setDocumentType(nextType)
                    setSelectedInvoiceToLink(null)
                    setSelectedGuidesToLink([])
                  }}
                  className={cn(erpSelectClass, 'w-full h-8 px-3 text-xs')}
                >
                  <option value="GD">GD - Guía de Despacho</option>
                  <option value="FA">FA - Factura</option>
                </select>
              </div>

              <div>
                <label className="block text-[10px] font-bold text-theme-text-muted uppercase mb-1">Número Documento</label>
                <input
                  type="text"
                  value={documentNumber}
                  onChange={e => setDocumentNumber(e.target.value)}
                  placeholder="Ej: 12948"
                  className={cn(erpInputClass, 'w-full h-8 px-3 text-xs')}
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold text-theme-text-muted uppercase mb-1">Fecha Emisión Doc.</label>
                <input
                  type="date"
                  value={documentDate}
                  onChange={e => setDocumentDate(e.target.value)}
                  className={cn(erpInputClass, 'w-full h-8 px-3 text-xs')}
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-theme-text-muted uppercase mb-1">Archivo Adjunto (PDF / Imagen)</label>

                {attachment ? (
                  <div className="flex items-center justify-between p-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 text-theme-text">
                    <div className="flex items-center gap-2 truncate">
                      <LucideIcons.FileCheck className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span className="truncate text-xs font-semibold" title={attachment.file_name}>{attachment.file_name}</span>
                      <span className="text-[10px] text-theme-text-muted/70 shrink-0">({(attachment.file_size / 1024).toFixed(1)} KB)</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAttachment(null)}
                      className="p-1 rounded-md text-red-500 hover:bg-red-500/10 transition-colors"
                      aria-label="Quitar archivo adjunto"
                      title="Quitar archivo adjunto"
                    >
                      <LucideIcons.X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <label className={cn(
                    "flex min-h-8 items-center justify-center gap-2 rounded-lg border border-dashed border-theme-border bg-theme-surface px-2 hover:bg-theme-text/5 cursor-pointer transition-all",
                    uploadingFile && "opacity-60 pointer-events-none"
                  )}>
                    {uploadingFile ? (
                      <>
                        <LucideIcons.Loader2 className="w-4 h-4 animate-spin text-theme-accent mb-1" />
                        <span className="text-[10px] text-theme-text-muted">Subiendo al bucket recepciones...</span>
                      </>
                    ) : (
                      <>
                        <LucideIcons.Upload className="w-4 h-4 text-theme-accent mb-1" />
                        <span className="text-[10px] text-theme-text-muted">Subir comprobante o foto</span>
                        <input
                          type="file"
                          accept=".pdf,.png,.jpg,.jpeg,.webp"
                          onChange={handleFileUpload}
                          className="hidden"
                        />
                      </>
                    )}
                  </label>
                )}
              </div>

              <div>
                <label className="block text-[10px] font-bold text-theme-text-muted uppercase mb-1">Comentario del Adjunto</label>
                <textarea
                  value={documentNotes}
                  onChange={e => {
                    setDocumentNotes(e.target.value)
                    if (attachment) {
                      setAttachment(prev => prev ? { ...prev, notes: e.target.value } : null)
                    }
                  }}
                  placeholder="Observación del archivo cargado..."
                  rows={1}
                  className={cn(erpInputClass, 'w-full h-8 px-3 py-1.5 text-xs resize-none')}
                />
              </div>
            </div>

            {poDetail?.po?.supplier_id && ['GD', 'FA'].includes(documentType) && (
              <div className="mt-2.5 border-t border-theme-border/60 pt-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-theme-text-muted">
                    <LucideIcons.Link2 className="h-3.5 w-3.5 text-theme-accent" />
                    {documentType === 'GD' ? (
                      selectedInvoiceToLink ? (
                        <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                          Se asociará a FA {selectedInvoiceToLink.invoice_folio}
                        </span>
                      ) : (
                        <span>Vinculación opcional a Factura (puedes registrarla sin factura si aún no está disponible).</span>
                      )
                    ) : selectedGuidesToLink.length > 0 ? (
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                        {selectedGuidesToLink.length} guía(s) seleccionada(s) para asociar: {selectedGuidesToLink.map(g => `GD ${g.guide_folio}`).join(', ')}
                      </span>
                    ) : (
                      <span>Puedes asociar una o más Guías de Despacho previamente recibidas del mismo proveedor.</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowLinkPicker(prev => !prev)}
                    className="inline-flex items-center gap-1 rounded-md border border-theme-border bg-theme-bg px-2 py-1 text-[11px] font-semibold text-theme-accent hover:bg-theme-accent/10"
                  >
                    <LucideIcons.Search className="h-3 w-3" />
                    {showLinkPicker
                      ? 'Ocultar buscador'
                      : documentType === 'GD'
                        ? 'Buscar Factura'
                        : 'Buscar Guías'}
                  </button>
                </div>

              {showLinkPicker && (
                <div className="mt-2">
                  {documentType === 'GD' ? (
                    <ReceiptDocumentLinkPicker
                      mode="SELECT_INVOICE"
                      cacheScope={cacheScope}
                      supplierId={poDetail.po.supplier_id}
                      purchaseOrderId={poDetail.po.id}
                      canViewAmounts={canViewReceiptAmounts}
                      isCommercialOrder={isCommercialOrder}
                      disabled={saving}
                      selectedInvoice={selectedInvoiceToLink}
                      onSelectInvoice={setSelectedInvoiceToLink}
                    />
                  ) : (
                    <ReceiptDocumentLinkPicker
                      mode="SELECT_GUIDES"
                      cacheScope={cacheScope}
                      supplierId={poDetail.po.supplier_id}
                      purchaseOrderId={poDetail.po.id}
                      canViewAmounts={canViewReceiptAmounts}
                      isCommercialOrder={isCommercialOrder}
                      disabled={saving}
                      selectedGuides={selectedGuidesToLink}
                      onToggleGuide={guide =>
                        setSelectedGuidesToLink(prev =>
                          prev.some(g => g.guide_receipt_id === guide.guide_receipt_id)
                            ? prev.filter(g => g.guide_receipt_id !== guide.guide_receipt_id)
                            : [...prev, guide],
                        )
                      }
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <RegisteredDocumentsPanel
          cacheScope={cacheScope}
          poId={poId}
          supplierId={poDetail?.po?.supplier_id}
          documents={registeredInvoices}
          selectedDocumentId={selectedInvoiceId}
          onToggleFilter={toggleInvoiceFilter}
          onViewDocument={doc => setInvoiceToView(doc)}
          onDocumentsChanged={() => {
            fetchReceiptInvoicesCached(cacheScope, poId, () => getPurchaseOrderReceiptInvoices(poId), true)
              .then(invoices => setRegisteredInvoices(invoices))
              .catch(() => {})
          }}
          canViewAmounts={canViewReceiptAmounts}
          isCommercialOrder={isCommercialOrder}
          canUnlinkDocumentLinks={Boolean(poDetail?.canUnlinkDocumentLinks)}
        />

        {registeredInvoicesError && !registeredInvoicesLoading && (
          <p className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[10px] text-amber-700 dark:text-amber-300">
            {registeredInvoicesError}
          </p>
        )}
        </div>
      </div>

      {/* Continuous ERP Tabular Grid for receipt lines */}
      <div className="space-y-2">
        <div className="flex items-center justify-between border-b border-theme-border/60 pb-1.5">
          <h3 className="text-xs font-bold text-theme-text uppercase tracking-wider flex items-center gap-1.5">
            <LucideIcons.ListChecks className="w-4 h-4 text-theme-accent" />
            Líneas a Recepcionar
          </h3>
          <span className="text-[10px] bg-theme-text/10 text-theme-text font-bold px-2 py-0.5 rounded-full">
            {poDetail.items.length} ítems en total
          </span>
        </div>

        {/* Proactive alert when active filters hide lines with entered quantities */}
        {hiddenItemsWithQuantities.length > 0 && (
          <div
            role="alert"
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200 text-xs animate-in fade-in duration-150"
          >
            <div className="flex items-center gap-2">
              <LucideIcons.AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <div>
                <p className="font-bold">
                  {hiddenItemsWithQuantities.length} {hiddenItemsWithQuantities.length === 1 ? 'línea con cantidades ingresadas está oculta' : 'líneas con cantidades ingresadas están ocultas'} por los filtros activos.
                </p>
                <p className="text-[11px] text-amber-800/80 dark:text-amber-300/80">
                  Para evitar un guardado silencioso de cantidades no visibles, revise todas las líneas antes de confirmar la recepción.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleShowAllLines}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 text-white font-semibold text-[11px] hover:bg-amber-700 transition-colors shrink-0 shadow-xs"
            >
              <LucideIcons.Eye className="w-3.5 h-3.5" />
              Revisar todas las líneas
            </button>
          </div>
        )}

        {/* Client-side search and visual line filter */}
        <div className="z-20 flex flex-wrap items-center gap-2 border-b border-theme-border/60 bg-theme-bg py-1.5 md:sticky md:top-24 md:h-11">
          <div className="relative w-full max-w-xs">
            <LucideIcons.Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-theme-text-muted pointer-events-none" />
            <input
              type="search"
              value={receiptSearchQuery}
              onChange={e => setReceiptSearchQuery(e.target.value)}
              placeholder="Buscar por SKU o producto..."
              aria-label="Buscar por SKU o producto"
              className={cn(erpInputClass, 'w-full h-8 rounded-lg pl-8 pr-8 text-xs')}
            />
            {receiptSearchQuery && (
              <button
                type="button"
                onClick={() => setReceiptSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-theme-text-muted hover:text-theme-text hover:bg-theme-text/10 transition-colors"
                title="Limpiar búsqueda"
              >
                <LucideIcons.X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 rounded-lg border border-theme-border/60 bg-theme-text/[0.02] p-0.5" role="group" aria-label="Filtro de líneas">
            <button
              type="button"
              onClick={() => setReceiptLineFilter('ALL')}
              className={cn('rounded-md px-2 py-1 text-[10px] font-semibold transition-colors', receiptLineFilter === 'ALL' ? 'bg-theme-accent text-white' : 'text-theme-text-muted hover:bg-theme-text/5')}
            >
              Todas
            </button>
            <button
              type="button"
              onClick={() => setReceiptLineFilter('PENDING')}
              className={cn('rounded-md px-2 py-1 text-[10px] font-semibold transition-colors', receiptLineFilter === 'PENDING' ? 'bg-theme-accent text-white' : 'text-theme-text-muted hover:bg-theme-text/5')}
            >
              Solo pendientes
            </button>
          </div>
          {selectedInvoice && (
            <div className="flex items-center gap-1.5 rounded-lg border border-theme-accent/40 bg-theme-accent/10 px-2 py-1 text-[10px] font-semibold text-theme-accent">
              <LucideIcons.Filter className="h-3 w-3 shrink-0" />
              <span>Factura {selectedInvoice.document_number || '—'}</span>
              <button
                type="button"
                onClick={() => setSelectedInvoiceId(null)}
                className="rounded p-0.5 hover:bg-theme-accent/20 transition-colors text-theme-accent"
                title="Quitar filtro de factura"
                aria-label="Quitar filtro de factura"
              >
                <LucideIcons.X className="h-3 w-3" />
              </button>
            </div>
          )}
          <span className="text-[10px] text-theme-text-muted font-semibold">
            Mostrando {visibleReceiptItems.length} de {poDetail.items.length}
          </span>
        </div>

        {/* Unified Table Container (no overflow-hidden/overflow-x-auto wrapper so thead sticks to viewport) */}
        <div className="rounded-xl border border-theme-border bg-theme-surface shadow-sm">
          <div>
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-theme-border bg-theme-surface text-theme-text-muted font-bold text-[10px] uppercase tracking-wider whitespace-nowrap">
                  <th className="py-2 px-2.5 w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">SKU</th>
                  <th className="py-2 px-2.5 min-w-[210px] bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Descripción</th>
                  <th className="py-2 px-2 text-right w-20 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Solicitado</th>
                  <th
                    className="py-2 px-2 text-right w-20 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10"
                    title={selectedInvoice ? `Cantidad recibida en la recepción asociada a la factura ${selectedInvoice.document_number || 'seleccionada'}` : 'Cantidad acumulada recibida en la OC'}
                  >
                    {(selectedInvoice?.receipt_document_count ?? 0) > 1
                      ? 'Rec. asoc.'
                      : selectedInvoice
                        ? `Rec. FA ${selectedInvoice.document_number || ''}`
                        : 'Rec. acum.'}
                  </th>
                  <th className="py-2 px-2 text-right w-24 text-theme-accent bg-theme-surface border-b-2 border-b-theme-accent md:sticky md:top-[140px] md:z-10">Rec. actual</th>
                  <th className="py-2 px-2 w-28 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Condición</th>
                  <th className="py-2 px-2 w-32 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Ubicación</th>
                  <th className="py-2 px-2 w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Lote</th>
                  <th className="py-2 px-2 w-32 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Vencimiento</th>
                  {canViewEconomics && (
                    <th className="py-2 px-2 text-right w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10" title="Precio unitario neto">
                      {isCommercialOrder ? 'P. Comercial' : 'P. Unitario'}
                    </th>
                  )}
                  {canViewEconomics && (
                    <th className="py-2 px-2 text-right w-24 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">Monto Rec. Neto</th>
                  )}
                  {canViewEconomics && (
                    <th className="py-2 px-2 text-right w-28 font-bold text-theme-text bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10">
                      {selectedInvoice ? 'Monto FA c/IVA' : 'Total Rec. c/IVA'}
                    </th>
                  )}
                  <th
                    className="py-2 px-2 text-right w-28 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10"
                    title="Documentos asociados a la línea"
                  >
                    Documentos asociados
                  </th>
                  <th className="py-2 px-2 text-center w-16 bg-theme-surface border-b border-theme-border md:sticky md:top-[140px] md:z-10" aria-label="Acciones">+</th>
                </tr>
              </thead>
              <tbody>
                {visibleReceiptItems.map(({ item, originalIndex }) => {
                  const splits = itemInputs[item.id] || []
                  const primarySplit = splits[0]
                  const colCount = canViewEconomics ? 14 : 11

                  let sumQty = 0
                  let sumActualRec = 0
                  splits.forEach(s => {
                    if (countsAsReceived(s.condition)) {
                      sumQty += Number(s.quantity || 0)
                      sumActualRec += Number(s.quantity || 0)
                    }
                  })

                  const price = canViewEconomics ? Number(item.unit_price || 0) : 0
                  const commercialUnitPrice = canViewEconomics && item.commercial_unit_price_snapshot != null
                    ? Number(item.commercial_unit_price_snapshot)
                    : null
                  const linePreview = canViewEconomics
                    ? calculateWorksheetLinePreview(item, splits, isCommercialOrder)
                    : null
                  const actualNeto = linePreview?.netAmount ?? 0
                  const actualMonto = linePreview?.grossAmount ?? 0
                  const netUnitCost = linePreview?.netUnitCost ?? 0
                  const isCommercialProduct = isCommercialOrder && item.item_type === 'PRODUCT' && item.purchase_unit_factor_snapshot != null
                  const commercialUnitLabel = item.purchase_unit_snapshot || 'UNIDAD'
                  const commercialFactor = item.purchase_unit_factor_snapshot != null ? Number(item.purchase_unit_factor_snapshot) : null
                  const confirmedCommercialQty = item.commercial_quantity != null
                    ? Number(item.commercial_quantity)
                    : (commercialFactor && commercialFactor > 0 ? Number(item.quantity || 0) / commercialFactor : null)
                  const accountedBefore = Number(item.accounted_quantity_before ?? item.quantity_received ?? 0)
                  const confirmedLineNet = canViewEconomics && item.confirmed_commercial_economics
                    ? roundCurrencyCents(Number(item.confirmed_commercial_economics.commercialGrossAmount || 0) - Number(item.confirmed_commercial_economics.discountAmount || 0))
                    : null
                  const exceedsPending = sumQty > Number(item.quantity_pending)
                  const isComplete = Number(item.quantity_pending || 0) <= 0
                  const invoiceNumbers = invoiceNumbersByItemId.get(item.id) ?? []
                  const historicalReceivedQuantity = selectedInvoice
                    ? selectedInvoice.received_quantities[item.id] ?? 0
                    : accountedBefore
                  const historicalReceivedAmount = selectedInvoice
                    ? selectedInvoice.received_amounts?.[item.id]
                    : null

                  const itemWh = item.warehouse_id || mainWarehouseId
                  const whLocs = locations.filter(l => l.warehouse_id === itemWh)
                  const primaryRequiresLocation = Boolean(
                    primarySplit && receivingType === 'WAREHOUSE' && item.item_type === 'PRODUCT' && countsAsReceived(primarySplit.condition)
                  )

                  if (item.item_type === 'SERVICE') {
                    const split = primarySplit
                    const hasNote = Boolean(split?.notes?.trim())
                    const noteOpen = Boolean(split && openNotesSplitId === split.id)
                    return (
                      <Fragment key={item.id}>
                        <tr className={cn(
                          'border-b border-theme-border/80 transition-colors align-middle',
                          isComplete ? 'bg-emerald-500/[0.06]' : 'bg-theme-surface hover:bg-theme-text/[0.03]',
                          exceedsPending && 'bg-red-500/[0.04]'
                        )}>
                          <td className="py-1.5 px-2.5 font-mono text-[11px] text-theme-text-muted whitespace-nowrap">
                            <span className="text-[9px] text-theme-text-muted/60 mr-1">#{originalIndex + 1}</span>—
                          </td>
                          <td className="py-1.5 px-2.5 min-w-[210px]">
                            <div className="flex items-center gap-1.5">
                              <p className="font-semibold text-theme-text text-xs leading-snug">{item.product_description}</p>
                              {isCommercialOrder && <span className="shrink-0 rounded border border-theme-border bg-theme-text/[0.04] px-1.5 py-0.5 text-[9px] font-semibold text-theme-text-muted">Servicio</span>}
                              {isComplete && <span className="shrink-0 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700 dark:text-emerald-400">Completa</span>}
                              {!isComplete && accountedBefore > 0 && <span className="shrink-0 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-bold text-amber-700 dark:text-amber-400">Parcial</span>}
                            </div>
                            {canViewEconomics && (
                              isCommercialOrder ? (
                                <p className="mt-0.5 text-[10px] leading-tight text-theme-text-muted">
                                  {discountLabel(item)}
                                  {confirmedLineNet != null ? ` · Neto OC: ${formatReceiptMoney(confirmedLineNet, { alwaysShowCents: true })}` : ''}
                                </p>
                              ) : (
                                <p className="mt-0.5 text-[10px] leading-tight text-theme-text-muted">{discountLabel(item)} · Costo neto/un.: {fmtCurrency(netUnitCost)}</p>
                              )
                            )}
                            {exceedsPending && (
                              <p className="text-[10px] text-red-500 font-bold mt-0.5 flex items-center gap-1">
                                <LucideIcons.AlertTriangle className="w-3 h-3 shrink-0" />
                                Suma ({sumQty}) supera pendiente ({item.quantity_pending})
                              </p>
                            )}
                          </td>
                          <td className="py-1.5 px-2 text-right tabular-nums">
                            <div className="font-semibold text-theme-text">{item.quantity}</div>
                            <div className="text-[10px] font-medium text-theme-accent">Pend: {item.quantity_pending}</div>
                          </td>
                          <td className="py-1.5 px-2 text-right font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums">
                            {historicalReceivedQuantity}
                          </td>
                          <td className="py-1.5 px-2 text-right bg-theme-accent/[0.05]">
                            {isComplete
                              ? <span className="font-bold text-theme-text-muted tabular-nums">0</span>
                              : split && <ReceiptQuantityInput value={split.quantity} label={`Cantidad a recepcionar ${item.product_description}`} onChange={value => updateSplitField(item.id, split.id, 'quantity', value)} />}
                          </td>
                          <td className="py-1.5 px-2">
                            {isComplete ? <span className="text-theme-text-muted">—</span> : split && (
                              <select
                                aria-label={`Condición ${item.product_description}`}
                                value={split.condition}
                                onChange={e => updateSplitField(item.id, split.id, 'condition', e.target.value)}
                                className={cn(erpSelectClass, 'h-7 w-full rounded px-1.5 text-[11px] font-semibold')}
                              >
                                <option value="CONFORME">Conforme</option>
                                <option value="DANADO">Dañado</option>
                                <option value="RECHAZADO">Rechazado</option>
                                <option value="FALTANTE">Faltante</option>
                              </select>
                            )}
                          </td>
                          <td className="py-1.5 px-2 text-theme-text-muted">—</td>
                          <td className="py-1.5 px-2 text-theme-text-muted">—</td>
                          <td className="py-1.5 px-2 text-theme-text-muted">—</td>
                          {canViewEconomics && (
                            <td className="py-1.5 px-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                              {isCommercialOrder ? (
                                <div>
                                  <div>{formatCommercialPrice(price)}</div>
                                  <div className="text-[9px] font-normal text-theme-text-muted">unitario (servicio)</div>
                                </div>
                              ) : (
                                fmtCurrency(netUnitCost > 0 ? netUnitCost : price)
                              )}
                            </td>
                          )}
                          {canViewEconomics && (
                            <td className="py-1.5 px-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                              {selectedInvoice
                                ? '—'
                                : exceedsPending
                                  ? <span className="text-[10px] font-bold text-red-600 dark:text-red-400">Inválido</span>
                                  : formatReceiptMoney(actualNeto, { alwaysShowCents: isCommercialOrder })}
                            </td>
                          )}
                          {canViewEconomics && (
                            <td className="py-1.5 px-2 text-right font-bold text-theme-text tabular-nums whitespace-nowrap">
                              {selectedInvoice
                                ? (historicalReceivedAmount == null ? '—' : `$${formatHistoricalAmount(historicalReceivedAmount, isCommercialOrder)}`)
                                : exceedsPending
                                  ? <span className="text-[10px] font-bold text-red-600 dark:text-red-400">Inválido</span>
                                  : formatReceiptMoney(actualMonto, { alwaysShowCents: isCommercialOrder })}
                            </td>
                          )}
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">
                            {invoiceNumbers.length > 0 ? (
                              <div className="flex flex-wrap justify-end gap-1" title="Facturas registradas asociadas a esta línea">
                                {invoiceNumbers.map(num => (
                                  <span key={num} className="rounded border border-theme-accent/25 bg-theme-accent/10 px-1 py-0.5 font-mono text-[10px] font-semibold text-theme-accent">
                                    {num}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-theme-text-muted" title="Guía de recepción no disponible por línea en los datos actuales">—</span>
                            )}
                          </td>
                          <td className="py-1.5 px-2 text-center">
                            {!isComplete && split && (
                              <button
                                type="button"
                                onClick={() => setOpenNotesSplitId(prev => prev === split.id ? null : split.id)}
                                title={hasNote ? `Observación: ${split.notes}` : 'Agregar observación'}
                                aria-label={`Observación ${item.product_description}`}
                                className={cn(
                                  'inline-flex h-7 w-7 items-center justify-center rounded border transition-colors',
                                  hasNote || noteOpen
                                    ? 'border-theme-accent/40 bg-theme-accent/10 text-theme-accent'
                                    : 'border-theme-border/60 text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text',
                                )}
                              >
                                <LucideIcons.MessageSquare className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </td>
                        </tr>
                        {!isComplete && split && noteOpen && (
                          <tr className="border-b border-theme-border/60 bg-theme-accent/[0.03]">
                            <td colSpan={colCount} className="px-3 py-1.5">
                              <div className="flex items-center gap-2">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted shrink-0">Obs. línea:</span>
                                <input
                                  type="text"
                                  value={split.notes}
                                  onChange={e => updateSplitField(item.id, split.id, 'notes', e.target.value)}
                                  onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Escape') setOpenNotesSplitId(null) }}
                                  placeholder="Notas u observaciones del servicio (opcional)..."
                                  autoFocus
                                  className={cn(erpInputClass, 'h-7 flex-1 rounded px-2 text-xs')}
                                />
                                <button
                                  type="button"
                                  onClick={() => setOpenNotesSplitId(null)}
                                  className="inline-flex h-7 items-center rounded border border-theme-border bg-theme-surface px-2 text-[10px] font-semibold text-theme-text hover:bg-theme-text/5"
                                >
                                  Listo
                                </button>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  }

                  const primaryHasNote = Boolean(primarySplit?.notes?.trim())
                  const primaryNoteOpen = Boolean(primarySplit && openNotesSplitId === primarySplit.id)

                  return (
                    <Fragment key={item.id}>
                      {/* Product Main Row (includes Partida 1 controls inline) */}
                      <tr className={cn(
                        'border-b border-theme-border transition-colors align-middle',
                        isComplete ? 'bg-emerald-500/[0.06]' : 'bg-theme-surface hover:bg-theme-text/[0.03]',
                        exceedsPending && 'bg-red-500/[0.04]'
                      )}>
                        <td className="py-1.5 px-2.5 font-mono text-[11px] font-bold text-theme-text whitespace-nowrap">
                          <span className="text-[9px] font-normal text-theme-text-muted/60 mr-1">#{originalIndex + 1}</span>
                          {receiptItemSku(item)}
                        </td>
                        <td className="py-1.5 px-2.5 min-w-[210px]">
                          <div className="flex items-start justify-between gap-1.5">
                            <p className="font-semibold text-theme-text text-xs leading-snug">{item.product_description}</p>
                            <div className="flex shrink-0 items-center gap-1">
                              {isComplete && <span className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700 dark:text-emerald-400">Completa</span>}
                              {!isComplete && accountedBefore > 0 && <span className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-bold text-amber-700 dark:text-amber-400">Parcial</span>}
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
                          {canViewEconomics && (
                            isCommercialOrder ? (
                              <p className="mt-0.5 text-[10px] leading-tight text-theme-text-muted">
                                {discountLabel(item)}
                                {confirmedLineNet != null ? ` · Neto OC: ${formatReceiptMoney(confirmedLineNet, { alwaysShowCents: true })}` : ''}
                                {!exceedsPending && sumActualRec > 0 && linePreview ? ` · IVA: ${formatReceiptMoney(linePreview.taxAmount, { alwaysShowCents: true })}` : ''}
                              </p>
                            ) : (
                              <p className="mt-0.5 text-[10px] leading-tight text-theme-text-muted">{discountLabel(item)} · Costo neto/un.: {fmtCurrency(netUnitCost)}</p>
                            )
                          )}
                          {exceedsPending && (
                            <p className="text-[10px] text-red-500 font-bold mt-0.5 flex items-center gap-1">
                              <LucideIcons.AlertTriangle className="w-3 h-3 shrink-0" />
                              Suma ({sumQty}) supera pendiente ({item.quantity_pending})
                            </p>
                          )}
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums whitespace-nowrap">
                          <div className="font-semibold text-theme-text">{item.quantity}</div>
                          <div className="text-[10px] font-semibold text-theme-accent">Pend: {item.quantity_pending}</div>
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums whitespace-nowrap">
                          <div className="font-semibold text-emerald-600 dark:text-emerald-400">{historicalReceivedQuantity}</div>
                          {isCommercialProduct && <div className="text-[9px] text-theme-text-muted">un. int.</div>}
                        </td>
                        <td className="py-1.5 px-2 text-right bg-theme-accent/[0.06] whitespace-nowrap">
                          {isComplete ? (
                            <span className="font-bold text-theme-text-muted tabular-nums">0</span>
                          ) : primarySplit && (
                            <div className="inline-flex flex-col items-end">
                              <ReceiptQuantityInput
                                value={primarySplit.quantity}
                                label={splits.length > 1 ? `Cantidad partida 1 ${item.product_description}` : `Cantidad a recepcionar ${item.product_description}`}
                                onChange={value => updateSplitField(item.id, primarySplit.id, 'quantity', value)}
                              />
                              {splits.length > 1 && (
                                <span className="mt-0.5 text-[10px] font-bold text-theme-accent tabular-nums">
                                  Total: {sumActualRec}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-1.5 px-2">
                          {isComplete || !primarySplit ? (
                            <span className="text-theme-text-muted">—</span>
                          ) : (
                            <select
                              aria-label={`Condición ${item.product_description}`}
                              value={primarySplit.condition}
                              onChange={e => updateSplitField(item.id, primarySplit.id, 'condition', e.target.value)}
                              className={cn(erpSelectClass, 'h-7 w-full min-w-[96px] rounded px-1.5 text-[11px] font-semibold')}
                            >
                              <option value="CONFORME">Conforme</option>
                              <option value="DANADO">Dañado</option>
                              <option value="RECHAZADO">Rechazado</option>
                              <option value="FALTANTE">Faltante</option>
                            </select>
                          )}
                        </td>
                        <td className="py-1.5 px-2">
                          {!isComplete && primarySplit && primaryRequiresLocation && whLocs.length > 0 ? (
                            <select
                              aria-label={`Ubicación ${item.product_description}`}
                              value={primarySplit.location_id}
                              onChange={e => updateSplitField(item.id, primarySplit.id, 'location_id', e.target.value)}
                              className={cn(erpSelectClass, 'h-7 w-full min-w-[112px] rounded px-1.5 text-[11px] font-semibold')}
                            >
                              <option value="">Seleccionar...</option>
                              {whLocs.map(l => (
                                <option key={l.id} value={l.id}>{l.code}</option>
                              ))}
                            </select>
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2">
                          {!isComplete && primarySplit ? (
                            <input
                              type="text"
                              aria-label={`Lote ${item.product_description}`}
                              value={primarySplit.lot_number}
                              onChange={e => updateSplitField(item.id, primarySplit.id, 'lot_number', e.target.value)}
                              placeholder="Código"
                              className={cn(erpInputClass, 'h-7 w-20 rounded px-1.5 text-[11px] font-medium')}
                            />
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2">
                          {!isComplete && primarySplit ? (
                            <input
                              type="date"
                              aria-label={`Vencimiento ${item.product_description}`}
                              value={primarySplit.expiration_date}
                              onChange={e => updateSplitField(item.id, primarySplit.id, 'expiration_date', e.target.value)}
                              className={cn(erpInputClass, 'h-7 w-[118px] rounded px-1.5 text-[11px] font-medium')}
                            />
                          ) : (
                            <span className="text-theme-text-muted">—</span>
                          )}
                        </td>
                        {canViewEconomics && (
                          <td className="py-1.5 px-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                            {isCommercialProduct && commercialUnitPrice != null ? (
                              <div>
                                <div>{formatCommercialPrice(commercialUnitPrice)}</div>
                                <div className="text-[9px] font-normal text-theme-text-muted">por {commercialUnitLabel}</div>
                              </div>
                            ) : isCommercialOrder ? (
                              <div>
                                <div>{formatCommercialPrice(price)}</div>
                                <div className="text-[9px] font-normal text-theme-text-muted">unitario (un. int.)</div>
                              </div>
                            ) : (
                              fmtCurrency(netUnitCost > 0 ? netUnitCost : price)
                            )}
                          </td>
                        )}
                        {canViewEconomics && (
                          <td className="py-1.5 px-2 text-right font-semibold text-theme-text tabular-nums whitespace-nowrap">
                            {selectedInvoice
                              ? '—'
                              : exceedsPending
                                ? <span className="text-[10px] font-bold text-red-600 dark:text-red-400">Inválido</span>
                                : formatReceiptMoney(actualNeto, { alwaysShowCents: isCommercialOrder })}
                          </td>
                        )}
                        {canViewEconomics && (
                          <td className="py-1.5 px-2 text-right font-bold text-theme-text bg-theme-text/[0.02] tabular-nums whitespace-nowrap">
                            {selectedInvoice
                              ? (historicalReceivedAmount == null ? '—' : `$${formatHistoricalAmount(historicalReceivedAmount, isCommercialOrder)}`)
                              : exceedsPending
                                ? <span className="text-[10px] font-bold text-red-600 dark:text-red-400">Inválido</span>
                                : formatReceiptMoney(actualMonto, { alwaysShowCents: isCommercialOrder })}
                          </td>
                        )}
                        <td className="py-1.5 px-2 text-right whitespace-nowrap">
                          {invoiceNumbers.length > 0 ? (
                            <div className="flex flex-wrap justify-end gap-1" title="Facturas registradas asociadas a esta línea">
                              {invoiceNumbers.map(num => (
                                <span key={num} className="rounded border border-theme-accent/25 bg-theme-accent/10 px-1 py-0.5 font-mono text-[10px] font-semibold text-theme-accent">
                                  {num}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-theme-text-muted" title="Guía de recepción no disponible por línea en los datos actuales">—</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2 text-center whitespace-nowrap">
                          {!isComplete && primarySplit && (
                            <div className="inline-flex items-center justify-center gap-1">
                              <button
                                type="button"
                                onClick={() => setOpenNotesSplitId(prev => prev === primarySplit.id ? null : primarySplit.id)}
                                title={primaryHasNote ? `Observación: ${primarySplit.notes}` : 'Agregar observación'}
                                aria-label={`Observación ${item.product_description}`}
                                className={cn(
                                  'inline-flex h-7 w-7 items-center justify-center rounded border transition-colors',
                                  primaryHasNote || primaryNoteOpen
                                    ? 'border-theme-accent/40 bg-theme-accent/10 text-theme-accent'
                                    : 'border-theme-border/60 text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text',
                                )}
                              >
                                <LucideIcons.MessageSquare className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => addSplit(item.id)}
                                title="Agregar otra partida"
                                aria-label={`Agregar otra partida para ${item.product_description}`}
                                className="inline-flex h-7 w-7 items-center justify-center rounded border border-theme-accent/35 bg-theme-accent/10 text-theme-accent hover:bg-theme-accent hover:text-white transition-colors"
                              >
                                <LucideIcons.Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>

                      {/* Optional inline observation editor for Partida 1 (only when toggled) */}
                      {!isComplete && primarySplit && primaryNoteOpen && (
                        <tr className="border-b border-theme-border/60 bg-theme-accent/[0.03]">
                          <td colSpan={colCount} className="px-3 py-1.5">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted shrink-0">Obs. partida 1:</span>
                              <input
                                type="text"
                                value={primarySplit.notes}
                                onChange={e => updateSplitField(item.id, primarySplit.id, 'notes', e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Escape') setOpenNotesSplitId(null) }}
                                placeholder="Notas u observaciones (opcional)..."
                                autoFocus
                                className={cn(erpInputClass, 'h-7 flex-1 rounded px-2 text-xs')}
                              />
                              <button
                                type="button"
                                onClick={() => setOpenNotesSplitId(null)}
                                className="inline-flex h-7 items-center rounded border border-theme-border bg-theme-surface px-2 text-[10px] font-semibold text-theme-text hover:bg-theme-text/5"
                              >
                                Listo
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}

                      {/* Subordinate rows ONLY for additional partidas (Partida 2+) */}
                      {!isComplete && splits.map((split, sIdx) => {
                        if (sIdx === 0) return null
                        const requiresLocation = receivingType === 'WAREHOUSE' && item.item_type === 'PRODUCT' && countsAsReceived(split.condition)
                        const splitSlice = linePreview?.splitSlices[sIdx] ?? null
                        const splitHasNote = Boolean(split.notes?.trim())
                        const splitNoteOpen = openNotesSplitId === split.id

                        return (
                          <Fragment key={split.id}>
                            <tr className="border-b border-theme-border/60 bg-theme-accent/[0.03] align-middle transition-colors">
                              <td colSpan={4} className="py-1.5 pl-6 pr-2.5">
                                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-theme-accent">
                                  <span aria-hidden="true">↳</span>
                                  <span>Partida {sIdx + 1}</span>
                                  {isCommercialProduct && (
                                    <span className="text-[10px] font-normal text-theme-text-muted">Ingreso en un. internas</span>
                                  )}
                                </div>
                              </td>
                              <td className="py-1.5 px-2 text-right bg-theme-accent/[0.06] whitespace-nowrap">
                                <ReceiptQuantityInput
                                  value={split.quantity}
                                  label={`Cantidad partida ${sIdx + 1} ${item.product_description}`}
                                  onChange={value => updateSplitField(item.id, split.id, 'quantity', value)}
                                />
                              </td>
                              <td className="py-1.5 px-2">
                                <select
                                  aria-label={`Condición partida ${sIdx + 1} ${item.product_description}`}
                                  value={split.condition}
                                  onChange={e => updateSplitField(item.id, split.id, 'condition', e.target.value)}
                                  className={cn(erpSelectClass, 'h-7 w-full min-w-[96px] rounded px-1.5 text-[11px] font-semibold')}
                                >
                                  <option value="CONFORME">Conforme</option>
                                  <option value="DANADO">Dañado</option>
                                  <option value="RECHAZADO">Rechazado</option>
                                  <option value="FALTANTE">Faltante</option>
                                </select>
                              </td>
                              <td className="py-1.5 px-2">
                                {requiresLocation && whLocs.length > 0 ? (
                                  <select
                                    aria-label={`Ubicación partida ${sIdx + 1} ${item.product_description}`}
                                    value={split.location_id}
                                    onChange={e => updateSplitField(item.id, split.id, 'location_id', e.target.value)}
                                    className={cn(erpSelectClass, 'h-7 w-full min-w-[112px] rounded px-1.5 text-[11px] font-semibold')}
                                  >
                                    <option value="">Seleccionar...</option>
                                    {whLocs.map(l => (
                                      <option key={l.id} value={l.id}>{l.code}</option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className="text-theme-text-muted">—</span>
                                )}
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="text"
                                  aria-label={`Lote partida ${sIdx + 1} ${item.product_description}`}
                                  value={split.lot_number}
                                  onChange={e => updateSplitField(item.id, split.id, 'lot_number', e.target.value)}
                                  placeholder="Código"
                                  className={cn(erpInputClass, 'h-7 w-20 rounded px-1.5 text-[11px] font-medium')}
                                />
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="date"
                                  aria-label={`Vencimiento partida ${sIdx + 1} ${item.product_description}`}
                                  value={split.expiration_date}
                                  onChange={e => updateSplitField(item.id, split.id, 'expiration_date', e.target.value)}
                                  className={cn(erpInputClass, 'h-7 w-[118px] rounded px-1.5 text-[11px] font-medium')}
                                />
                              </td>
                              {canViewEconomics && (
                                <td className="py-1.5 px-2 text-right text-[10px] text-theme-text-muted tabular-nums">—</td>
                              )}
                              {canViewEconomics && (
                                <td className="py-1.5 px-2 text-right text-[11px] text-theme-text-muted tabular-nums whitespace-nowrap">
                                  {splitSlice && countsAsReceived(split.condition) && Number(split.quantity || 0) > 0
                                    ? formatReceiptMoney(splitSlice.netAmount, { alwaysShowCents: isCommercialOrder })
                                    : '—'}
                                </td>
                              )}
                              {canViewEconomics && (
                                <td className="py-1.5 px-2 text-right text-[11px] font-semibold text-theme-text tabular-nums whitespace-nowrap">
                                  {splitSlice && countsAsReceived(split.condition) && Number(split.quantity || 0) > 0
                                    ? formatReceiptMoney(splitSlice.grossAmount, { alwaysShowCents: isCommercialOrder })
                                    : '—'}
                                </td>
                              )}
                              <td className="py-1.5 px-2 text-right text-theme-text-muted">—</td>
                              <td className="py-1.5 px-2 text-center whitespace-nowrap">
                                <div className="inline-flex items-center justify-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => setOpenNotesSplitId(prev => prev === split.id ? null : split.id)}
                                    title={splitHasNote ? `Observación: ${split.notes}` : 'Agregar observación'}
                                    aria-label={`Observación partida ${sIdx + 1} ${item.product_description}`}
                                    className={cn(
                                      'inline-flex h-7 w-7 items-center justify-center rounded border transition-colors',
                                      splitHasNote || splitNoteOpen
                                        ? 'border-theme-accent/40 bg-theme-accent/10 text-theme-accent'
                                        : 'border-theme-border/60 text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text',
                                    )}
                                  >
                                    <LucideIcons.MessageSquare className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => removeSplit(item.id, split.id)}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-red-500/25 text-red-500 hover:bg-red-500/10 transition-colors"
                                    title={`Eliminar partida ${sIdx + 1}`}
                                    aria-label={`Eliminar partida ${sIdx + 1} ${item.product_description}`}
                                  >
                                    <LucideIcons.Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                            {splitNoteOpen && (
                              <tr className="border-b border-theme-border/60 bg-theme-accent/[0.04]">
                                <td colSpan={colCount} className="pl-6 pr-3 py-1.5">
                                  <div className="flex items-center gap-2">
                                    <span className="text-[10px] font-bold uppercase tracking-wider text-theme-text-muted shrink-0">Obs. partida {sIdx + 1}:</span>
                                    <input
                                      type="text"
                                      value={split.notes}
                                      onChange={e => updateSplitField(item.id, split.id, 'notes', e.target.value)}
                                      onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Escape') setOpenNotesSplitId(null) }}
                                      placeholder="Notas u observaciones (opcional)..."
                                      autoFocus
                                      className={cn(erpInputClass, 'h-7 flex-1 rounded px-2 text-xs')}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => setOpenNotesSplitId(null)}
                                      className="inline-flex h-7 items-center rounded border border-theme-border bg-theme-surface px-2 text-[10px] font-semibold text-theme-text hover:bg-theme-text/5"
                                    >
                                      Listo
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        )
                      })}
                    </Fragment>
                  )
                })}
                {visibleReceiptItems.length === 0 && (
                  <tr>
                    <td colSpan={canViewEconomics ? 14 : 11} className="px-4 py-8 text-center text-xs text-theme-text-muted">
                      {receiptLineFilter === 'PENDING' ? 'No hay líneas pendientes por recepcionar.' : 'No hay líneas que coincidan con la búsqueda.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="sticky bottom-0 z-20 grid grid-cols-1 gap-2 border-t border-theme-border bg-theme-bg py-1.5 shadow-[0_-6px_16px_-12px_rgba(0,0,0,0.5)] md:grid-cols-[minmax(0,1fr)_minmax(300px,0.75fr)]">
        <div className="min-w-0 rounded-xl border border-theme-border bg-theme-surface px-2.5 py-1.5 flex flex-col justify-between">
          <label htmlFor="receipt-general-notes" className="flex items-center gap-1.5 text-[11px] font-bold text-theme-text">
            <LucideIcons.AlignLeft className="h-3.5 w-3.5 text-theme-accent" /> Observaciones Generales de la Recepción
          </label>
          <textarea id="receipt-general-notes" value={generalNotes} onChange={e => setGeneralNotes(e.target.value)} rows={1} placeholder={isServiceOnly ? 'Observación administrativa (opcional)...' : 'Observaciones generales (opcional)...'} className={cn(erpInputClass, 'mt-1 min-h-9 w-full resize-y rounded-lg px-2.5 py-1 text-xs')} />
        </div>
        {/* Dynamic financial totals block: operational values for the new receipt. */}
        {canViewReceiptAmounts && <div className={cn(
          'flex min-w-0 flex-col gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] shadow-sm transition-colors',
          hasPendingOverflow
            ? 'border-red-500/40 bg-red-500/[0.04]'
            : 'border-theme-border bg-theme-surface/50',
        )}>
          <div className="flex items-center justify-between gap-2">
            <h4 className="font-bold text-theme-text text-xs">Resumen de Recepción</h4>
            {hasPendingOverflow ? (
              <span className="inline-flex items-center gap-1 rounded border border-red-500/35 bg-red-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-red-600 dark:text-red-400">
                <LucideIcons.AlertTriangle className="h-3 w-3 shrink-0" />
                Resumen económico inválido
              </span>
            ) : (
              <span className="truncate text-[10px] text-theme-text-muted" title={totalsHelp}>{totalsHelp}</span>
            )}
          </div>
          {hasPendingOverflow && (
            <p className="text-[10px] leading-tight text-red-700 dark:text-red-300 font-medium">
              Las cantidades aceptadas superan el saldo pendiente en una o más líneas.
            </p>
          )}

          <div className="flex w-full flex-col justify-center gap-0.5">
            <div className="flex justify-between items-center text-theme-text-muted">
              <span>Subtotal antes de descuentos:</span>
              <span className={cn('font-semibold tabular-nums', hasPendingOverflow ? 'text-red-600 dark:text-red-400' : 'text-theme-text')}>
                {hasPendingOverflow ? 'Inválido (excede pendiente)' : formatReceiptMoney(grossTotalBeforeDiscount, { alwaysShowCents: isCommercialOrder })}
              </span>
            </div>
            <div className="flex justify-between items-center text-theme-text-muted">
              <span>Descuentos comerciales:</span>
              <span className={cn('font-semibold tabular-nums', hasPendingOverflow ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')}>
                {hasPendingOverflow ? 'Inválido (excede pendiente)' : `-${formatReceiptMoney(discountTotal, { alwaysShowCents: isCommercialOrder })}`}
              </span>
            </div>
            <div className="flex justify-between items-center text-theme-text-muted">
              <span>Subtotal neto:</span>
              <span className={cn('font-semibold tabular-nums', hasPendingOverflow ? 'text-red-600 dark:text-red-400' : 'text-theme-text')}>
                {hasPendingOverflow ? 'Inválido (excede pendiente)' : formatReceiptMoney(netTotal, { alwaysShowCents: isCommercialOrder })}
              </span>
            </div>
            <div className="flex justify-between items-center text-theme-text-muted">
              <span>IVA:</span>
              <span className={cn('font-semibold tabular-nums', hasPendingOverflow ? 'text-red-600 dark:text-red-400' : 'text-theme-text')}>
                {hasPendingOverflow ? 'Inválido (excede pendiente)' : formatReceiptMoney(taxTotal, { alwaysShowCents: isCommercialOrder })}
              </span>
            </div>
            <div className="flex items-center justify-between rounded bg-theme-accent/10 px-2 py-0.5 text-xs font-bold text-theme-text">
              <span>Total Recibido:</span>
              <span className={cn('tabular-nums', hasPendingOverflow ? 'text-red-600 dark:text-red-400 text-[11px]' : 'text-theme-accent')}>
                {hasPendingOverflow ? 'Inválido (excede pendiente)' : formatReceiptMoney(grossTotal, { alwaysShowCents: isCommercialOrder })}
              </span>
            </div>
          </div>
        </div>}

        {auditAmountsAvailable && selectedInvoice && (
          <aside className="min-w-0 rounded-xl border border-theme-accent/25 bg-theme-accent/[0.03] p-2 text-xs shadow-sm md:col-span-2" aria-label={`Auditoría de factura ${selectedInvoice.document_number || 'seleccionada'}`}>
            <div className="flex items-center justify-between gap-2 border-b border-theme-border/50 pb-1.5">
              <h4 className="font-bold text-theme-text">Auditoría — Factura N° {selectedInvoice.document_number || 'seleccionada'}</h4>
              {selectedInvoice.receipt_document_count > 1 && <span className="shrink-0 text-[9px] font-semibold text-theme-text-muted">Recepción asociada</span>}
            </div>
            {selectedInvoice.receipt_document_count > 1 && (
              <p className="mt-1 text-[10px] leading-tight text-theme-text-muted">La recepción contiene varias facturas FA; los importes corresponden a la recepción asociada.</p>
            )}
            <div className="mt-2 grid grid-cols-3 gap-2">
              <div>
                <p className="text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Neto</p>
                <p className="mt-0.5 font-semibold text-theme-text">${formatHistoricalAmount(selectedInvoice.receipt_total_net, isCommercialOrder)}</p>
              </div>
              <div>
                <p className="text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">IVA</p>
                <p className="mt-0.5 font-semibold text-theme-text">${formatHistoricalAmount(selectedInvoice.receipt_total_tax, isCommercialOrder)}</p>
              </div>
              <div>
                <p className="text-[9px] font-bold uppercase tracking-wider text-theme-text-muted">Total</p>
                <p className="mt-0.5 font-bold text-theme-accent">${formatHistoricalAmount(selectedInvoice.receipt_total_gross, isCommercialOrder)}</p>
              </div>
            </div>
          </aside>
        )}
      </div>

      <div className="h-1" aria-hidden="true" />

      {showOperationalPdf && <OperationalPoPdfModal poId={poId} onClose={() => setShowOperationalPdf(false)} />}
      {invoiceToView && <ReceiptDocumentViewerModal documentId={invoiceToView.id} documentType={invoiceToView.document_type} documentNumber={invoiceToView.document_number} fileName={invoiceToView.file_name} onClose={() => setInvoiceToView(null)} />}

    </div>
  )
}
