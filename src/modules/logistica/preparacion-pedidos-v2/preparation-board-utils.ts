export type PreparationSort = 'default' | 'nv' | 'date' | 'comuna'
export type PreparationColumnSort =
  | 'default'
  | 'nvAsc'
  | 'nvDesc'
  | 'dateAsc'
  | 'dateDesc'
  | 'clientAsc'
  | 'comunaAsc'
  | 'amountAsc'
  | 'amountDesc'
  | 'invoiceAsc'
  | 'invoiceDesc'

export type PreparationSearchableCard = {
  card_id: string
  nv_folio: string | number
  client_name: string | null
  normalized_city?: string | null
  city_raw?: string | null
  municipality_raw?: string | null
  address_raw?: string | null
  seller_name?: string | null
  nv_emission_date?: string | null
  route_date?: string | null
  status?: string | null
  total_quantity?: number | null
  total_amount?: number | null
  gross_amount?: number | null
  invoice_folio?: string | number | null
}

export type PreparationFilterOption = {
  key: string
  label: string
  count: number
}

export type PreparationBoardSummary = {
  nvCount: number
  units: number
  amount: number
  comunas: string[]
}

export type PreparationSelectionSummary = PreparationBoardSummary

/**
 * Parsea un campo DATE-only (ej. 'YYYY-MM-DD' o con prefijo 'YYYY-MM-DD')
 * interpretándolo en tiempo local para evitar desfases de día por UTC.
 */
export function parseDateOnly(value: string | null | undefined): Date | null {
  if (!value) return null
  const str = String(value).trim()
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2]) - 1
    const day = Number(match[3])
    return new Date(year, month, day)
  }
  const fallback = new Date(str)
  return Number.isNaN(fallback.getTime()) ? null : fallback
}

export function formatDateOnly(
  value: string | null | undefined,
  options?: Intl.DateTimeFormatOptions
): string {
  if (!value) return '—'
  const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (match && !options) {
    const [, y, m, d] = match
    return `${d}/${m}/${y}`
  }
  const date = parseDateOnly(value)
  if (!date) return '—'
  return date.toLocaleDateString('es-CL', options ?? { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function collapseWhitespace(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

function formatFilterLabel(value: string): string {
  const cleaned = collapseWhitespace(value)
  if (!cleaned) return ''
  if (normalizeText(cleaned) === 'sin comuna') return 'Sin comuna'

  return cleaned
    .toLocaleLowerCase('es-CL')
    .replace(/\b\p{L}/gu, letter => letter.toLocaleUpperCase('es-CL'))
}

export function normalizePreparationFilterKey(value: string | null | undefined): string {
  return normalizeText(value)
}

export function getPreparationCardAmount(card: PreparationSearchableCard): number | null {
  const amount = card.gross_amount ?? card.total_amount
  return typeof amount === 'number' && Number.isFinite(amount) ? amount : null
}

export function formatPreparationClp(amount: number): string {
  return `$ ${Math.round(amount).toLocaleString('es-CL')}`
}

function buildFilterOptions(
  cards: PreparationSearchableCard[],
  getValue: (card: PreparationSearchableCard) => string,
): PreparationFilterOption[] {
  const options = new Map<string, PreparationFilterOption>()

  for (const card of cards) {
    const raw = getValue(card)
    const key = normalizePreparationFilterKey(raw)
    if (!key) continue

    const existing = options.get(key)
    if (existing) {
      existing.count += 1
    } else {
      options.set(key, { key, label: formatFilterLabel(raw), count: 1 })
    }
  }

  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label, 'es'))
}

export function buildPreparationComunaOptions(
  cards: PreparationSearchableCard[],
): PreparationFilterOption[] {
  return buildFilterOptions(cards, getPreparationComuna)
}

export function buildPreparationSellerOptions(
  cards: PreparationSearchableCard[],
): PreparationFilterOption[] {
  return buildFilterOptions(cards, card => collapseWhitespace(card.seller_name))
}

export function matchesPreparationComunaFilter(
  card: PreparationSearchableCard,
  selectedKeys: ReadonlySet<string>,
): boolean {
  if (selectedKeys.size === 0) return true
  return selectedKeys.has(normalizePreparationFilterKey(getPreparationComuna(card)))
}

export function matchesPreparationSellerFilter(
  card: PreparationSearchableCard,
  selectedKey: string,
): boolean {
  if (!selectedKey) return true
  return normalizePreparationFilterKey(card.seller_name) === selectedKey
}

export function prunePreparationFilterKeys(
  selectedKeys: ReadonlySet<string>,
  options: PreparationFilterOption[],
): Set<string> {
  if (selectedKeys.size === 0) return new Set()

  const validKeys = new Set(options.map(option => option.key))
  const next = new Set<string>()
  for (const key of selectedKeys) {
    if (validKeys.has(key)) next.add(key)
  }
  return next
}

function normalizeFolio(value: string | number | null | undefined): string {
  return String(value ?? '').toLowerCase().trim()
}

function dateTokens(value: string | null | undefined): string[] {
  if (!value) return []

  const tokens = [value]
  const isoCandidate = value.slice(0, 10)

  if (/^\d{4}-\d{2}-\d{2}$/.test(isoCandidate)) {
    const [year, month, day] = isoCandidate.split('-')
    tokens.push(
      `${day}-${month}-${year}`,
      `${day}/${month}/${year}`,
      `${day}${month}${year}`,
    )
  }

  return tokens
}

export function getPreparationComuna(card: PreparationSearchableCard): string {
  const comuna = card.normalized_city?.trim()
    || card.municipality_raw?.trim()
    || card.city_raw?.trim()
  return comuna || 'SIN COMUNA'
}

export function matchesPreparationSearch(
  card: PreparationSearchableCard,
  searchTerm: string,
): boolean {
  const terms = normalizeText(searchTerm).split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true

  const haystack = normalizeText([
    String(card.nv_folio),
    card.client_name,
    card.normalized_city,
    card.municipality_raw,
    card.city_raw,
    card.address_raw,
    card.seller_name,
    ...dateTokens(card.nv_emission_date),
    ...dateTokens(card.route_date),
  ].filter(Boolean).join(' '))

  return terms.every(term => haystack.includes(term))
}

function compareFolio(a: PreparationSearchableCard, b: PreparationSearchableCard): number {
  const folioA = Number(a.nv_folio)
  const folioB = Number(b.nv_folio)

  if (Number.isFinite(folioA) && Number.isFinite(folioB) && folioA !== folioB) {
    return folioA - folioB
  }

  return normalizeFolio(a.nv_folio).localeCompare(normalizeFolio(b.nv_folio), 'es')
}

function compareDate(a: PreparationSearchableCard, b: PreparationSearchableCard): number {
  const dateA = parseDateOnly(a.nv_emission_date)
  const dateB = parseDateOnly(b.nv_emission_date)
  const timeA = dateA ? dateA.getTime() : Number.MAX_SAFE_INTEGER
  const timeB = dateB ? dateB.getTime() : Number.MAX_SAFE_INTEGER

  if (timeA !== timeB) return timeA - timeB
  return compareFolio(a, b)
}

export function sortPreparationCards<T extends PreparationSearchableCard>(
  cards: T[],
  sort: PreparationSort,
): T[] {
  if (sort === 'default') return [...cards]

  return [...cards].sort((a, b) => {
    if (sort === 'nv') return compareFolio(a, b)

    if (sort === 'date') return compareDate(a, b)

    const comunaA = normalizeText(getPreparationComuna(a))
    const comunaB = normalizeText(getPreparationComuna(b))
    const comunaComparison = comunaA.localeCompare(comunaB, 'es')

    if (comunaComparison !== 0) return comunaComparison
    return compareDate(a, b)
  })
}

function parseInvoiceNumber(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function getPreparationInvoiceNumber(
  card: PreparationSearchableCard,
  invoiceNumberByCardId: ReadonlyMap<string, number | null>,
): number | null {
  if (invoiceNumberByCardId.has(card.card_id)) {
    return parseInvoiceNumber(invoiceNumberByCardId.get(card.card_id))
  }
  return parseInvoiceNumber(card.invoice_folio)
}

export function sortPreparationColumnCards<T extends PreparationSearchableCard>(
  cards: T[],
  sort: PreparationColumnSort,
  invoiceNumberByCardId: ReadonlyMap<string, number | null> = new Map(),
): T[] {
  if (sort === 'default') return [...cards]

  const direction = sort.endsWith('Desc') ? -1 : 1
  const compareText = (a: string | null | undefined, b: string | null | undefined) => normalizeText(a).localeCompare(normalizeText(b), 'es')
  const compareNumber = (a: number | null | undefined, b: number | null | undefined) => {
    if (a == null && b == null) return 0
    if (a == null) return 1
    if (b == null) return -1
    return (a - b) * direction
  }

  return [...cards].sort((a, b) => {
    let comparison = 0
    if (sort === 'nvAsc' || sort === 'nvDesc') comparison = compareFolio(a, b) * direction
    if (sort === 'dateAsc' || sort === 'dateDesc') comparison = compareDate(a, b) * direction
    if (sort === 'clientAsc') comparison = compareText(a.client_name, b.client_name)
    if (sort === 'comunaAsc') comparison = compareText(getPreparationComuna(a), getPreparationComuna(b))
    if (sort === 'amountAsc' || sort === 'amountDesc') comparison = compareNumber(getPreparationCardAmount(a), getPreparationCardAmount(b))
    if (sort === 'invoiceAsc' || sort === 'invoiceDesc') {
      comparison = compareNumber(
        getPreparationInvoiceNumber(a, invoiceNumberByCardId),
        getPreparationInvoiceNumber(b, invoiceNumberByCardId),
      )
    }

    return comparison !== 0 ? comparison : compareFolio(a, b)
  })
}

/**
 * Orden predeterminado para tarjetas de ruta cuando no hay criterio explícito:
 * 1. Localidad / comuna
 * 2. Cliente (agrupando sus facturas)
 * 3. Número de factura como desempate estable (y folio como desempate final)
 */
export function compareRoutePreparationCards<T extends PreparationSearchableCard>(
  a: T,
  b: T,
  invoiceNumberByCardId: ReadonlyMap<string, number | null> = new Map(),
): number {
  const comunaA = normalizeText(getPreparationComuna(a))
  const comunaB = normalizeText(getPreparationComuna(b))
  const comunaComparison = comunaA.localeCompare(comunaB, 'es')
  if (comunaComparison !== 0) return comunaComparison

  const clientA = normalizeText(a.client_name)
  const clientB = normalizeText(b.client_name)
  const clientComparison = clientA.localeCompare(clientB, 'es')
  if (clientComparison !== 0) return clientComparison

  const invA = getPreparationInvoiceNumber(a, invoiceNumberByCardId)
  const invB = getPreparationInvoiceNumber(b, invoiceNumberByCardId)
  if (invA != null && invB != null && invA !== invB) {
    return invA - invB
  }
  if (invA != null && invB == null) return -1
  if (invA == null && invB != null) return 1

  return compareFolio(a, b)
}

export function sortRoutePreparationCards<T extends PreparationSearchableCard>(
  cards: T[],
  invoiceNumberByCardId: ReadonlyMap<string, number | null> = new Map(),
): T[] {
  return [...cards].sort((a, b) => compareRoutePreparationCards(a, b, invoiceNumberByCardId))
}

export function prunePreparationSelection<T extends PreparationSearchableCard>(
  selectedIds: ReadonlySet<string>,
  cards: T[],
): Set<string> {
  if (selectedIds.size === 0) return new Set()

  const selectableIds = new Set(
    cards
      .filter(card => card.status === 'PENDING_ROUTE_PREP')
      .map(card => card.card_id),
  )

  const next = new Set<string>()
  for (const id of selectedIds) {
    if (selectableIds.has(id)) next.add(id)
  }
  return next
}

export function getPreparationColumnSelectionIds<T extends PreparationSearchableCard>(
  columnId: string,
  cards: T[],
): string[] {
  const status = columnId === 'PENDING_ROUTE_PREP'
    ? 'PENDING_ROUTE_PREP'
    : columnId === 'INVOICED_READY_FOR_ROUTE'
      ? 'INVOICED_READY_FOR_ROUTE'
      : null
  if (!status) return []
  return cards.filter(card => card.status === status).map(card => card.card_id)
}

export function summarizePreparationBoard<T extends PreparationSearchableCard>(
  cards: T[],
): PreparationBoardSummary {
  let units = 0
  let amount = 0

  for (const card of cards) {
    units += Number(card.total_quantity ?? 0)
    amount += getPreparationCardAmount(card) ?? 0
  }

  return {
    nvCount: cards.length,
    units,
    amount,
    comunas: buildPreparationComunaOptions(cards).map(option => option.label),
  }
}

export function summarizePreparationSelection<T extends PreparationSearchableCard>(
  cards: T[],
): PreparationSelectionSummary {
  return summarizePreparationBoard(cards)
}

export function groupCardsByComuna<T extends PreparationSearchableCard>(
  cards: T[],
): Array<{ comuna: string; cards: T[] }> {
  const groups: Array<{ comuna: string; cards: T[] }> = []

  for (const card of cards) {
    const comuna = getPreparationComuna(card)
    const last = groups[groups.length - 1]

    if (last && normalizeText(last.comuna) === normalizeText(comuna)) {
      last.cards.push(card)
    } else {
      groups.push({ comuna, cards: [card] })
    }
  }

  return groups
}
