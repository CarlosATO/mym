export const PREPARATION_V2_BSALE_SNAPSHOT_SCHEMA_VERSION = 1 as const

export type PreparationV2BsaleRawDocument = {
  bsale_id?: number | string | null
  number?: number | string | null
  emission_date?: string | null
  client_id?: number | string | null
  office_id?: number | string | null
  state?: number | string | null
  tracking_number?: string | null
  total_amount?: number | string | null
  net_amount?: number | string | null
  tax_amount?: number | string | null
  exempt_amount?: number | string | null
  raw_json?: Record<string, unknown> | null
}

export type PreparationV2BsaleRawDetail = {
  // bsale_id es el detail_id interno. Se conserva para poder sincronizar la
  // línea Petgroup al aceptar, pero el diff/banderita lo ignora por completo.
  bsale_id?: number | string | null
  quantity?: number | string | null
  net_unit_value?: number | string | null
  total_unit_value?: number | string | null
  net_amount?: number | string | null
  tax_amount?: number | string | null
  total_amount?: number | string | null
  net_discount?: number | string | null
  variant_id?: number | string | null
  variant_code?: string | null
  variant_description?: string | null
  product_name?: string | null
  productName?: string | null
  raw_json?: Record<string, unknown> | null
}

export type PreparationV2BsaleSnapshotHeader = {
  documentId: number | null
  folio: string | null
  clientId: number | null
  documentState: number | null
  emissionDate: string | null
  address: string | null
  city: string | null
  municipality: string | null
  sellerId: number | null
  officeId: number | null
  trackingNumber: string | null
  netAmount: number | null
  taxAmount: number | null
  totalAmount: number | null
  exemptAmount: number | null
}

export type PreparationV2BsaleSnapshotLine = {
  detailId?: number | null
  variantId: number | null
  sku: string | null
  productName: string | null
  quantity: number
  unitNetValue: number | null
  totalUnitValue: number | null
  lineNetAmount: number | null
  lineTaxAmount: number | null
  lineGrossAmount: number | null
  netDiscount: number | null
}

export type PreparationV2BsaleSnapshot = {
  schemaVersion: typeof PREPARATION_V2_BSALE_SNAPSHOT_SCHEMA_VERSION
  header: PreparationV2BsaleSnapshotHeader
  lines: PreparationV2BsaleSnapshotLine[]
}

export type PreparationV2BsaleHeaderChange = {
  field: keyof PreparationV2BsaleSnapshotHeader
  label: string
  previous: unknown
  current: unknown
}

export type PreparationV2BsaleLineChangeKind =
  | 'QUANTITY_CHANGED'
  | 'PRICE_CHANGED'
  | 'PRODUCT_CHANGED'
  | 'VALUE_CHANGED'

export type PreparationV2BsaleLineChange = {
  kind: PreparationV2BsaleLineChangeKind
  changedFields: string[]
  summary: string
}

export type PreparationV2BsaleLineDiff = {
  kind: 'ADDED' | 'REMOVED' | 'UPDATED'
  variantId: number | null
  sku: string | null
  productName: string | null
  previous: PreparationV2BsaleSnapshotLine | null
  current: PreparationV2BsaleSnapshotLine | null
  quantityDelta: number | null
  changedFields: string[]
  changes: PreparationV2BsaleLineChange[]
}

export type PreparationV2BsaleChangeDiff = {
  schemaVersion: typeof PREPARATION_V2_BSALE_SNAPSHOT_SCHEMA_VERSION
  totalChanges: number
  summary: string[]
  header: PreparationV2BsaleHeaderChange[]
  lines: PreparationV2BsaleLineDiff[]
}

const TRACKED_CHANGE_STATUSES = new Set([
  'IN_PREPARATION',
  'IN_AUDIT',
  'AUDITED',
  'READY_TO_INVOICE',
])

/**
 * Estados con seguimiento de cambios Bsale (banderita roja):
 * En preparación, En auditoría, Auditada y Lista para facturar.
 * Sólo Pendientes, Facturado y cerradas/canceladas limpian el estado.
 */
export function isPreparationV2BsaleChangeTracked(status: string): boolean {
  return TRACKED_CHANGE_STATUSES.has(status)
}

/** En Pendientes / Facturado / cerradas los cambios se absorben sin banderita. */
export function isPreparationV2BsaleChangeSilent(status: string): boolean {
  return !isPreparationV2BsaleChangeTracked(status)
}

function toNumber(value: unknown): number | null {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return null
  return Object.is(parsed, -0) ? 0 : parsed
}

function normalizeWhitespace(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length > 0 ? normalized : null
}

function normalizeSku(value: unknown): string | null {
  const normalized = normalizeWhitespace(value)
  return normalized ? normalized.toLocaleUpperCase('es-CL') : null
}

function normalizeComparableText(value: unknown): string | null {
  const normalized = normalizeWhitespace(value)
  return normalized ? normalized.toLocaleLowerCase('es-CL') : null
}

function readRawRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readRawProductName(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw) return null
  const product = readRawRecord(raw.product)
  const nestedName = product ? normalizeWhitespace(product.name) : null
  return nestedName ?? readRawString(raw, 'product_name', 'productName')
}

function readRawVariantDescription(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw) return null
  const variant = readRawRecord(raw.variant)
  const nestedDescription = variant ? normalizeWhitespace(variant.description) : null
  return nestedDescription ?? readRawString(raw, 'variant_description', 'variantDescription')
}

/**
 * Nombre comercial visible de una línea: producto padre + presentación/variante.
 * Misma regla que integraciones.vw_bsale_sales_order_items_for_preparation.
 */
export function formatPreparationV2ProductName(
  productName: unknown,
  variantDescription?: unknown,
): string | null {
  const parent = normalizeWhitespace(typeof productName === 'string' ? productName : null)
  const variant = normalizeWhitespace(typeof variantDescription === 'string' ? variantDescription : null)
  if (!parent && !variant) return null
  if (!variant) return parent
  if (!parent) return variant
  if (normalizeComparableText(parent) === normalizeComparableText(variant)) return parent
  return `${parent} ${variant}`
}

const LEGACY_PLACEHOLDER_PRODUCT_NAMES = new Set([
  'producto sin descripción',
  'producto sin descripcion',
  'producto desconocido',
])

/** Compatibilidad con baselines V2 antiguos que sólo guardaban variant_description. */
export function arePreparationV2ProductNamesCompatible(previous: unknown, current: unknown): boolean {
  const previousNormalized = normalizeComparableText(previous)
  const currentNormalized = normalizeComparableText(current)
  if (previousNormalized === currentNormalized) return true
  if (!previousNormalized) return Boolean(currentNormalized)
  if (!currentNormalized) return false
  if (LEGACY_PLACEHOLDER_PRODUCT_NAMES.has(previousNormalized)) return true
  return currentNormalized.endsWith(` ${previousNormalized}`)
}

function readRawString(raw: Record<string, unknown> | null | undefined, ...keys: string[]): string | null {
  if (!raw) return null
  for (const key of keys) {
    const value = raw[key]
    if (typeof value === 'string') {
      const normalized = normalizeWhitespace(value)
      if (normalized) return normalized
    }
  }
  return null
}

function readRawNumber(raw: Record<string, unknown> | null | undefined, ...keys: string[]): number | null {
  if (!raw) return null
  for (const key of keys) {
    const value = raw[key]
    if (value && typeof value === 'object' && !Array.isArray(value) && 'id' in value) {
      const nested = toNumber((value as { id?: unknown }).id)
      if (nested != null) return nested
    }
    const direct = toNumber(value)
    if (direct != null) return direct
  }
  return null
}

function normalizeSnapshotLine(line: PreparationV2BsaleSnapshotLine): PreparationV2BsaleSnapshotLine {
  return {
    detailId: toNumber(line.detailId),
    variantId: toNumber(line.variantId),
    sku: normalizeSku(line.sku),
    productName: normalizeWhitespace(line.productName),
    quantity: toNumber(line.quantity) ?? 0,
    unitNetValue: toNumber(line.unitNetValue),
    totalUnitValue: toNumber(line.totalUnitValue),
    lineNetAmount: toNumber(line.lineNetAmount),
    lineTaxAmount: toNumber(line.lineTaxAmount),
    lineGrossAmount: toNumber(line.lineGrossAmount),
    netDiscount: toNumber(line.netDiscount),
  }
}

function lineSortKey(line: PreparationV2BsaleSnapshotLine): string {
  return JSON.stringify([
    line.variantId ?? '',
    line.sku ?? '',
    line.productName ?? '',
    line.quantity,
    line.unitNetValue ?? '',
    line.totalUnitValue ?? '',
    line.lineNetAmount ?? '',
    line.lineTaxAmount ?? '',
    line.lineGrossAmount ?? '',
    line.netDiscount ?? '',
  ])
}

export function buildPreparationV2BsaleSnapshot(
  document: PreparationV2BsaleRawDocument,
  details: PreparationV2BsaleRawDetail[],
): PreparationV2BsaleSnapshot {
  const raw = document.raw_json && typeof document.raw_json === 'object' ? document.raw_json : null
  const lines = details
    .map<PreparationV2BsaleSnapshotLine>(detail => {
      const detailRaw = readRawRecord(detail.raw_json)
      const parentProductName = normalizeWhitespace(detail.product_name ?? detail.productName)
        ?? readRawProductName(detailRaw)
      const variantDescription = normalizeWhitespace(detail.variant_description)
        ?? readRawVariantDescription(detailRaw)
      return normalizeSnapshotLine({
        detailId: toNumber(detail.bsale_id),
        variantId: toNumber(detail.variant_id),
        sku: normalizeSku(detail.variant_code),
        productName: formatPreparationV2ProductName(parentProductName, variantDescription),
        quantity: toNumber(detail.quantity) ?? 0,
        unitNetValue: toNumber(detail.net_unit_value),
        totalUnitValue: toNumber(detail.total_unit_value),
        lineNetAmount: toNumber(detail.net_amount),
        lineTaxAmount: toNumber(detail.tax_amount),
        lineGrossAmount: toNumber(detail.total_amount),
        netDiscount: toNumber(detail.net_discount),
      })
    })
    .sort((left, right) => lineSortKey(left).localeCompare(lineSortKey(right)))

  return {
    schemaVersion: PREPARATION_V2_BSALE_SNAPSHOT_SCHEMA_VERSION,
    header: {
      documentId: toNumber(document.bsale_id),
      folio: document.number == null ? null : String(document.number),
      clientId: toNumber(document.client_id),
      documentState: toNumber(document.state),
      emissionDate: normalizeWhitespace(document.emission_date),
      address: readRawString(raw, 'address', 'direccion'),
      city: readRawString(raw, 'city', 'ciudad'),
      municipality: readRawString(raw, 'municipality', 'commune', 'comuna'),
      sellerId: readRawNumber(raw, 'user', 'seller', 'vendedor'),
      officeId: toNumber(document.office_id),
      trackingNumber: normalizeWhitespace(document.tracking_number),
      netAmount: toNumber(document.net_amount),
      taxAmount: toNumber(document.tax_amount),
      totalAmount: toNumber(document.total_amount),
      exemptAmount: toNumber(document.exempt_amount),
    },
    lines,
  }
}

export function isPreparationV2BsaleSnapshot(value: unknown): value is PreparationV2BsaleSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<PreparationV2BsaleSnapshot>
  return candidate.schemaVersion === PREPARATION_V2_BSALE_SNAPSHOT_SCHEMA_VERSION
    && Boolean(candidate.header) && typeof candidate.header === 'object'
    && Array.isArray(candidate.lines)
}

const HEADER_FIELD_LABELS: Record<keyof PreparationV2BsaleSnapshotHeader, string> = {
  documentId: 'ID interno NV',
  folio: 'Folio',
  clientId: 'Cliente',
  documentState: 'Estado Bsale',
  emissionDate: 'Fecha emisión',
  address: 'Dirección',
  city: 'Ciudad',
  municipality: 'Comuna',
  sellerId: 'Vendedor',
  officeId: 'Sucursal',
  trackingNumber: 'N° seguimiento',
  netAmount: 'Monto neto',
  taxAmount: 'IVA',
  totalAmount: 'Monto total',
  exemptAmount: 'Monto exento',
}

const HEADER_FIELDS = Object.keys(HEADER_FIELD_LABELS) as Array<keyof PreparationV2BsaleSnapshotHeader>

const NUMERIC_HEADER_FIELDS = new Set<keyof PreparationV2BsaleSnapshotHeader>([
  'documentId',
  'clientId',
  'documentState',
  'sellerId',
  'officeId',
  'netAmount',
  'taxAmount',
  'totalAmount',
  'exemptAmount',
])

function headerValuesEqual(
  field: keyof PreparationV2BsaleSnapshotHeader,
  previous: unknown,
  current: unknown,
): boolean {
  if (NUMERIC_HEADER_FIELDS.has(field)) {
    return toNumber(previous) === toNumber(current)
  }
  return normalizeComparableText(previous) === normalizeComparableText(current)
}

function displayValue(value: unknown): string {
  if (value == null || value === '') return '—'
  return String(value)
}

function lineLabel(line: Pick<PreparationV2BsaleSnapshotLine, 'sku' | 'productName'>): string {
  const sku = line.sku ? `SKU ${line.sku}` : 'SIN SKU'
  const product = line.productName || 'Producto sin descripción'
  return `${sku} · ${product}`
}

function sameLineValue(field: keyof PreparationV2BsaleSnapshotLine, previous: unknown, current: unknown): boolean {
  if (field === 'sku') {
    return normalizeComparableText(previous) === normalizeComparableText(current)
  }
  if (field === 'productName') {
    return arePreparationV2ProductNamesCompatible(previous, current)
  }
  return toNumber(previous) === toNumber(current)
}

const LINE_FIELD_META: Array<{
  field: keyof PreparationV2BsaleSnapshotLine
  label: string
  kind: PreparationV2BsaleLineChangeKind
}> = [
  { field: 'variantId', label: 'variante', kind: 'PRODUCT_CHANGED' },
  { field: 'sku', label: 'SKU', kind: 'PRODUCT_CHANGED' },
  { field: 'productName', label: 'producto', kind: 'PRODUCT_CHANGED' },
  { field: 'quantity', label: 'cantidad', kind: 'QUANTITY_CHANGED' },
  { field: 'unitNetValue', label: 'precio neto unitario', kind: 'PRICE_CHANGED' },
  { field: 'totalUnitValue', label: 'valor unitario total', kind: 'PRICE_CHANGED' },
  { field: 'lineNetAmount', label: 'neto línea', kind: 'PRICE_CHANGED' },
  { field: 'lineTaxAmount', label: 'IVA línea', kind: 'PRICE_CHANGED' },
  { field: 'lineGrossAmount', label: 'total línea', kind: 'PRICE_CHANGED' },
  { field: 'netDiscount', label: 'descuento', kind: 'PRICE_CHANGED' },
]

function buildLineDiff(
  previous: PreparationV2BsaleSnapshotLine,
  current: PreparationV2BsaleSnapshotLine,
): PreparationV2BsaleLineDiff | null {
  const changed = LINE_FIELD_META.filter(meta => !sameLineValue(meta.field, previous[meta.field], current[meta.field]))
  if (changed.length === 0) return null

  const grouped = new Map<PreparationV2BsaleLineChangeKind, typeof changed>()
  for (const meta of changed) {
    const list = grouped.get(meta.kind) ?? []
    list.push(meta)
    grouped.set(meta.kind, list)
  }

  const changes: PreparationV2BsaleLineChange[] = [...grouped.entries()].map(([kind, fields]) => ({
    kind,
    changedFields: fields.map(field => field.field),
    summary: fields
      .map(field => `${field.label}: ${displayValue(previous[field.field])} → ${displayValue(current[field.field])}`)
      .join(' · '),
  }))

  return {
    kind: 'UPDATED',
    variantId: current.variantId ?? previous.variantId,
    sku: current.sku ?? previous.sku,
    productName: current.productName ?? previous.productName,
    previous,
    current,
    quantityDelta: current.quantity - previous.quantity,
    changedFields: changed.map(field => field.field),
    changes,
  }
}

function matchSnapshotLines(
  previousLines: PreparationV2BsaleSnapshotLine[],
  currentLines: PreparationV2BsaleSnapshotLine[],
): Array<{ previousIndex: number; currentIndex: number }> {
  const pairs: Array<{ previousIndex: number; currentIndex: number }> = []
  const usedCurrent = new Set<number>()

  const matchPass = (predicate: (previous: PreparationV2BsaleSnapshotLine, current: PreparationV2BsaleSnapshotLine) => boolean) => {
    previousLines.forEach((previous, previousIndex) => {
      if (pairs.some(pair => pair.previousIndex === previousIndex)) return
      const currentIndex = currentLines.findIndex((current, index) => (
        !usedCurrent.has(index) && predicate(previous, current)
      ))
      if (currentIndex < 0) return
      usedCurrent.add(currentIndex)
      pairs.push({ previousIndex, currentIndex })
    })
  }

  // 1) Mismo variant_id (aunque cambie el SKU o descripción).
  matchPass((previous, current) => (
    previous.variantId != null
    && current.variantId != null
    && previous.variantId === current.variantId
  ))
  // 2) Mismo SKU normalizado cuando cambió variant_id o falta en una versión.
  matchPass((previous, current) => (
    Boolean(previous.sku)
    && Boolean(current.sku)
    && normalizeComparableText(previous.sku) === normalizeComparableText(current.sku)
  ))
  // 3) Línea sin identidad de producto: sólo emparejar si el contenido es idéntico.
  matchPass((previous, current) => (
    previous.variantId == null
    && previous.sku == null
    && current.variantId == null
    && current.sku == null
    && lineSortKey(previous) === lineSortKey(current)
  ))

  return pairs
}

export function normalizePreparationV2BsaleLine(
  line: PreparationV2BsaleSnapshotLine,
): PreparationV2BsaleSnapshotLine {
  return normalizeSnapshotLine(line)
}

export function matchPreparationV2BsaleLinePairs(
  previousLines: PreparationV2BsaleSnapshotLine[],
  currentLines: PreparationV2BsaleSnapshotLine[],
): Array<{ previousIndex: number; currentIndex: number }> {
  return matchSnapshotLines(
    previousLines.map(normalizeSnapshotLine),
    currentLines.map(normalizeSnapshotLine),
  )
}

export type PreparationV2BsaleLineSyncPlan = {
  matched: Array<{
    previousIndex: number
    currentIndex: number
    previous: PreparationV2BsaleSnapshotLine
    current: PreparationV2BsaleSnapshotLine
    changed: boolean
  }>
  removed: Array<{
    previousIndex: number
    previous: PreparationV2BsaleSnapshotLine
  }>
  added: Array<{
    currentIndex: number
    current: PreparationV2BsaleSnapshotLine
  }>
}

/**
 * Plan de sincronización de líneas Petgroup al aceptar cambios V2.
 * El emparejamiento es por variant_id / SKU; detail_id sólo se conserva como
 * dato de salida y nunca decide si una línea cambió.
 */
export function planPreparationV2BsaleLineSync(
  previousLines: PreparationV2BsaleSnapshotLine[],
  currentLines: PreparationV2BsaleSnapshotLine[],
): PreparationV2BsaleLineSyncPlan {
  const previous = previousLines.map(normalizeSnapshotLine)
  const current = currentLines.map(normalizeSnapshotLine)
  const pairs = matchSnapshotLines(previous, current)
  const pairedPrevious = new Set(pairs.map(pair => pair.previousIndex))
  const pairedCurrent = new Set(pairs.map(pair => pair.currentIndex))

  return {
    matched: pairs.map(pair => {
      const previousLine = previous[pair.previousIndex]
      const currentLine = current[pair.currentIndex]
      return {
        previousIndex: pair.previousIndex,
        currentIndex: pair.currentIndex,
        previous: previousLine,
        current: currentLine,
        changed: buildLineDiff(previousLine, currentLine) !== null,
      }
    }),
    removed: previous
      .map((line, index) => ({ previousIndex: index, previous: line }))
      .filter(item => !pairedPrevious.has(item.previousIndex)),
    added: current
      .map((line, index) => ({ currentIndex: index, current: line }))
      .filter(item => !pairedCurrent.has(item.currentIndex)),
  }
}

export function diffPreparationV2BsaleSnapshots(
  previousSnapshot: PreparationV2BsaleSnapshot,
  currentSnapshot: PreparationV2BsaleSnapshot,
): PreparationV2BsaleChangeDiff | null {
  const previousHeader = previousSnapshot.header
  const currentHeader = currentSnapshot.header
  const headerChanges: PreparationV2BsaleHeaderChange[] = []

  for (const field of HEADER_FIELDS) {
    if (headerValuesEqual(field, previousHeader[field], currentHeader[field])) continue
    headerChanges.push({
      field,
      label: HEADER_FIELD_LABELS[field],
      previous: previousHeader[field],
      current: currentHeader[field],
    })
  }

  const previousLines = previousSnapshot.lines.map(normalizeSnapshotLine)
  const currentLines = currentSnapshot.lines.map(normalizeSnapshotLine)
  const pairs = matchSnapshotLines(previousLines, currentLines)
  const pairedPrevious = new Set(pairs.map(pair => pair.previousIndex))
  const pairedCurrent = new Set(pairs.map(pair => pair.currentIndex))
  const lineDiffs: PreparationV2BsaleLineDiff[] = []

  for (const pair of pairs) {
    const previous = previousLines[pair.previousIndex]
    const current = currentLines[pair.currentIndex]
    const diff = buildLineDiff(previous, current)
    if (diff) lineDiffs.push(diff)
  }

  previousLines.forEach((previous, index) => {
    if (pairedPrevious.has(index)) return
    lineDiffs.push({
      kind: 'REMOVED',
      variantId: previous.variantId,
      sku: previous.sku,
      productName: previous.productName,
      previous,
      current: null,
      quantityDelta: -previous.quantity,
      changedFields: [],
      changes: [],
    })
  })

  currentLines.forEach((current, index) => {
    if (pairedCurrent.has(index)) return
    lineDiffs.push({
      kind: 'ADDED',
      variantId: current.variantId,
      sku: current.sku,
      productName: current.productName,
      previous: null,
      current,
      quantityDelta: current.quantity,
      changedFields: [],
      changes: [],
    })
  })

  if (headerChanges.length === 0 && lineDiffs.length === 0) return null

  const summary: string[] = headerChanges.map(change => (
    `${change.label}: ${displayValue(change.previous)} → ${displayValue(change.current)}`
  ))

  for (const lineDiff of lineDiffs) {
    const label = lineLabel({
      sku: lineDiff.sku,
      productName: lineDiff.productName,
    })
    if (lineDiff.kind === 'ADDED') {
      summary.push(`Línea agregada · ${label} · cantidad ${lineDiff.current?.quantity ?? 0}`)
    } else if (lineDiff.kind === 'REMOVED') {
      summary.push(`Línea eliminada · ${label} · cantidad ${lineDiff.previous?.quantity ?? 0}`)
    } else {
      summary.push(`Línea modificada · ${label} · ${lineDiff.changes.map(change => change.summary).join(' · ')}`)
    }
  }

  return {
    schemaVersion: PREPARATION_V2_BSALE_SNAPSHOT_SCHEMA_VERSION,
    totalChanges: headerChanges.length + lineDiffs.length,
    summary,
    header: headerChanges,
    lines: lineDiffs,
  }
}


