export type CommercialZone = 'NORTE' | 'SUR' | 'GERENCIA' | 'SIN_CLASIFICAR'

// @ts-expect-error Standalone Node strip-types runner resolves explicit source extension.
import { commercialDocumentEffect } from './growth-territory.ts'
export { commercialDocumentEffect }

export const ZONE_ORDER: readonly CommercialZone[] = [
  'NORTE',
  'SUR',
  'GERENCIA',
  'SIN_CLASIFICAR',
] as const

export const ZONE_LABELS: Record<CommercialZone, string> = {
  NORTE: 'Norte',
  SUR: 'Sur',
  GERENCIA: 'Gerencia',
  SIN_CLASIFICAR: 'Sin clasificar',
}

/**
 * Alias ortográficos explícitos recuperados de MYM_Inteligencia_Comercial_V2_2 (assets/commercial-engine.js).
 */
export const COMMUNE_ALIASES: Record<string, { key: string; display: string }> = {
  'LOS ANEGELES': { key: 'LOS ANGELES', display: 'Los Ángeles' },
  'SAN FERNADO': { key: 'SAN FERNANDO', display: 'San Fernando' },
}

/**
 * Asignación territorial oficial por comuna (MYM_Inteligencia_Comercial_V2_2).
 * Sur = Talca inclusive y hacia el sur; Norte = al norte de Talca; Gerencia = cuentas RM / Gerencia.
 */
export const COMMUNE_ZONE_MAP: Record<string, CommercialZone> = {
  // Grupo SUR (Talca inclusive y hacia el sur)
  TALCA: 'SUR',
  BULNES: 'SUR',
  CAUQUENES: 'SUR',
  CHANCO: 'SUR',
  CHILLAN: 'SUR',
  COLBUN: 'SUR',
  CONSTITUCION: 'SUR',
  CORONEL: 'SUR',
  LINARES: 'SUR',
  LONGAVI: 'SUR',
  'LOS ANGELES': 'SUR',
  'LOS ANEGELES': 'SUR',
  MAULE: 'SUR',
  MULCHEN: 'SUR',
  PARRAL: 'SUR',
  PINTO: 'SUR',
  QUILLON: 'SUR',
  'SAN CARLOS': 'SUR',
  'SAN CLEMENTE': 'SUR',
  'SAN JAVIER': 'SUR',
  'VILLA ALEGRE': 'SUR',
  'YERBAS BUENAS': 'SUR',

  // Grupo NORTE (al norte de Talca)
  BUCALEMU: 'NORTE',
  CHIMBARONGO: 'NORTE',
  CURICO: 'NORTE',
  DONIHUE: 'NORTE',
  GRANEROS: 'NORTE',
  GRANERO: 'NORTE',
  HUALANE: 'NORTE',
  MACHALI: 'NORTE',
  MARCHIHUE: 'NORTE',
  MARCHIGUE: 'NORTE',
  MOLINA: 'NORTE',
  PAREDONES: 'NORTE',
  PERALILLO: 'NORTE',
  PEUMO: 'NORTE',
  PICHILEMU: 'NORTE',
  RANCAGUA: 'NORTE',
  RENGO: 'NORTE',
  REQUINOA: 'NORTE',
  ROMERAL: 'NORTE',
  'SAGRADA FAMILIA': 'NORTE',
  'SAN FERNANDO': 'NORTE',
  'SAN FERNADO': 'NORTE',
  'SAN RAFAEL': 'NORTE',
  'SAN VICENTE': 'NORTE',
  'SAN VICENTE DE TAGUA TAGUA': 'NORTE',
  'SANTA CRUZ': 'NORTE',
  TENO: 'NORTE',

  // Grupo GERENCIA (grupo comercial independiente)
  'PUENTE ALTO': 'GERENCIA',
  'SAN BERNARDO': 'GERENCIA',
  SANTIAGO: 'GERENCIA',
}

export interface TerritorialException {
  clientRut?: string | null
  commune?: string | null
  sku?: string | null
  group: CommercialZone
  reason?: string
}

export interface TerritorialConfig {
  communeGroups?: Record<string, CommercialZone>
  exceptions?: TerritorialException[]
}

export function stripAccents(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
}

export function normKey(value: unknown): string {
  return stripAccents(value)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function cleanText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const s = String(value).replace(/\s+/g, ' ').trim()
  return s === '' ? null : s
}

export function normalizeRut(value: unknown): string | null {
  const text = cleanText(value)
  if (!text) return null
  const cleaned = text.replace(/[^0-9kK]/g, '').toUpperCase()
  if (cleaned.length < 2) return text.toUpperCase()
  return `${cleaned.slice(0, -1)}-${cleaned.slice(-1)}`
}

export function normalizeCommune(rawCommune: unknown): {
  original: string | null
  display: string | null
  key: string
  aliasApplied: boolean
} {
  const original = cleanText(rawCommune)
  if (!original) {
    return { original: null, display: null, key: 'SIN_COMUNA', aliasApplied: false }
  }
  const rawKey = normKey(original)
  const alias = COMMUNE_ALIASES[rawKey]
  if (alias) {
    return { original, display: alias.display, key: alias.key, aliasApplied: true }
  }
  return { original, display: original, key: rawKey, aliasApplied: false }
}

export function classifyZoneByCommune(
  rawCommune: unknown,
  config?: TerritorialConfig
): {
  zone: CommercialZone
  commune: string | null
  originalCommune: string | null
  communeKey: string
  pendingReason: string | null
} {
  const norm = normalizeCommune(rawCommune)
  if (!norm.original) {
    return {
      zone: 'SIN_CLASIFICAR',
      commune: null,
      originalCommune: null,
      communeKey: 'SIN_COMUNA',
      pendingReason: 'Sin comuna informada en el registro',
    }
  }

  const map = config?.communeGroups
    ? { ...COMMUNE_ZONE_MAP, ...config.communeGroups }
    : COMMUNE_ZONE_MAP

  const group = map[norm.key] || map[normKey(norm.original)]
  if (group) {
    return {
      zone: group,
      commune: norm.display,
      originalCommune: norm.original,
      communeKey: norm.key,
      pendingReason: null,
    }
  }

  return {
    zone: 'SIN_CLASIFICAR',
    commune: norm.display,
    originalCommune: norm.original,
    communeKey: norm.key,
    pendingReason: 'Comuna sin asignación geográfica verificada en referencia territorial',
  }
}

export function classifyCommercialTerritory(
  input: {
    commune?: unknown
    clientRut?: unknown
    sku?: unknown
  },
  config?: TerritorialConfig
): {
  zone: CommercialZone
  commune: string | null
  communeKey: string
  pendingReason: string | null
  exceptionApplied: string | null
} {
  const base = classifyZoneByCommune(input.commune, config)
  const rut = normalizeRut(input.clientRut)
  const sku = cleanText(input.sku)

  let zone = base.zone
  let exceptionApplied: string | null = null

  if (config?.exceptions?.length) {
    for (const ex of config.exceptions) {
      const exRut = ex.clientRut ? normalizeRut(ex.clientRut) : null
      const exCommune = ex.commune ? normKey(ex.commune) : null
      const exSku = ex.sku ? cleanText(ex.sku) : null

      if (exRut && exRut !== rut) continue
      if (exCommune && exCommune !== base.communeKey) continue
      if (exSku && exSku !== sku) continue

      zone = ex.group
      exceptionApplied = ex.reason ?? 'Excepción comercial configurada'
      break
    }
  }

  return {
    zone,
    commune: base.commune,
    communeKey: base.communeKey,
    pendingReason: zone === 'SIN_CLASIFICAR' ? base.pendingReason : null,
    exceptionApplied,
  }
}

export interface SupplierProductInput {
  sku: string
  description: string | null
  bsale_variant_id?: number | string | null
}

export interface SalesDocumentInput {
  bsale_id: number
  document_type_id: number
  state?: number | null
  client_id?: number | string | null
  client_rut?: string | null
  commune?: string | null
  credit_note_reference_code?: string | null
}

export interface SalesDetailInput {
  bsale_document_id: number
  variant_code?: string | null
  variant_id?: number | string | null
  quantity: number | string | null
  net_amount: number | string | null
}

export interface ZoneSummary {
  zone: CommercialZone
  label: string
  netSales: number
  units: number
  sharePct: number
  uniqueClients: number
}

export interface ZonedSkuMetric {
  netSales: number
  units: number
}

export interface ZonedSkuRow {
  sku: string
  description: string
  byZone: Record<CommercialZone, ZonedSkuMetric>
  totalNetSales: number
  totalUnits: number
}

export interface ZonedSupplierSalesResult {
  zones: ZoneSummary[]
  skus: ZonedSkuRow[]
  totalNetSales: number
  totalUnits: number
  totalUniqueClients: number
  unclassifiedCommunes: string[]
  uncertainCreditNoteLines: number
  reconciliation: {
    zonesMatchTotal: boolean
    skusMatchTotal: boolean
  }
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string') {
    const parsed = parseFloat(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export function aggregateZonedSupplierSales(params: {
  products: SupplierProductInput[]
  documents: SalesDocumentInput[]
  details: SalesDetailInput[]
  excludedNcIds?: Set<number>
  territorialConfig?: TerritorialConfig
}): ZonedSupplierSalesResult {
  const { products, documents, details, excludedNcIds, territorialConfig } = params

  // Deduplicar catálogo del proveedor por SKU para evitar doble conteo multiproveedor
  const productBySku = new Map<string, { sku: string; description: string }>()
  const skuByVariantId = new Map<number, string>()

  for (const prod of products) {
    const sku = cleanText(prod.sku)
    if (!sku) continue
    if (!productBySku.has(sku)) {
      productBySku.set(sku, {
        sku,
        description: cleanText(prod.description) || sku,
      })
    }
    const vid = Number(prod.bsale_variant_id ?? 0)
    if (Number.isFinite(vid) && vid > 0 && !skuByVariantId.has(vid)) {
      skuByVariantId.set(vid, sku)
    }
  }

  // Indexar documentos válidos y separar el efecto monetario del comercial.
  const docMap = new Map<number, { amountSign: 1 | -1; unitsSign: -1 | 0 | 1; unitsUncertain: boolean; clientKey: string | null; clientRut: string | null; commune: string | null }>()
  for (const doc of documents) {
    if (doc.state !== undefined && doc.state !== null && Number(doc.state) !== 0) continue
    const docType = Number(doc.document_type_id)
    const effect = commercialDocumentEffect(docType, doc.credit_note_reference_code)
    if (!effect) continue
    if (docType === 2 && excludedNcIds?.has(doc.bsale_id)) continue

    const rutNorm = normalizeRut(doc.client_rut)
    const clientIdNum = Number(doc.client_id ?? 0)
    const clientKey = rutNorm ?? (Number.isFinite(clientIdNum) && clientIdNum > 0 ? `client:${clientIdNum}` : null)

    docMap.set(doc.bsale_id, {
      amountSign: effect.amountSign,
      unitsSign: effect.unitsSign,
      unitsUncertain: effect.unitsUncertain,
      clientKey,
      clientRut: rutNorm,
      commune: cleanText(doc.commune),
    })
  }

  const zoneTotals: Record<CommercialZone, { netCents: number; units: number; clients: Set<string> }> = {
    NORTE: { netCents: 0, units: 0, clients: new Set() },
    SUR: { netCents: 0, units: 0, clients: new Set() },
    GERENCIA: { netCents: 0, units: 0, clients: new Set() },
    SIN_CLASIFICAR: { netCents: 0, units: 0, clients: new Set() },
  }
  const allClients = new Set<string>()
  const unclassifiedCommunes = new Set<string>()
  let uncertainCreditNoteLines = 0

  const skuAccum = new Map<
    string,
    {
      sku: string
      description: string
      byZone: Record<CommercialZone, { netCents: number; units: number }>
    }
  >()

  for (const detail of details) {
    const docInfo = docMap.get(detail.bsale_document_id)
    if (!docInfo) continue

    const rawSku = cleanText(detail.variant_code)
    const vid = Number(detail.variant_id ?? 0)
    const resolvedSku =
      (rawSku && productBySku.has(rawSku) ? rawSku : null) ??
      (Number.isFinite(vid) && vid > 0 ? skuByVariantId.get(vid) ?? null : null)

    if (!resolvedSku) continue
    const productMeta = productBySku.get(resolvedSku)
    if (!productMeta) continue

    const qty = toNumber(detail.quantity) * docInfo.unitsSign
    const netCents = Math.round(toNumber(detail.net_amount) * 100) * docInfo.amountSign
    if (docInfo.unitsUncertain) uncertainCreditNoteLines++

    const classification = classifyCommercialTerritory(
      {
        commune: docInfo.commune,
        clientRut: docInfo.clientRut,
        sku: resolvedSku,
      },
      territorialConfig
    )
    const zone = classification.zone

    if (zone === 'SIN_CLASIFICAR') {
      unclassifiedCommunes.add(classification.commune || 'Sin comuna informada')
    }

    zoneTotals[zone].netCents += netCents
    zoneTotals[zone].units += qty
    if (docInfo.clientKey) {
      zoneTotals[zone].clients.add(docInfo.clientKey)
      allClients.add(docInfo.clientKey)
    }

    let skuEntry = skuAccum.get(resolvedSku)
    if (!skuEntry) {
      skuEntry = {
        sku: productMeta.sku,
        description: productMeta.description,
        byZone: {
          NORTE: { netCents: 0, units: 0 },
          SUR: { netCents: 0, units: 0 },
          GERENCIA: { netCents: 0, units: 0 },
          SIN_CLASIFICAR: { netCents: 0, units: 0 },
        },
      }
      skuAccum.set(resolvedSku, skuEntry)
    }
    skuEntry.byZone[zone].netCents += netCents
    skuEntry.byZone[zone].units += qty
  }

  const totalNetCents = ZONE_ORDER.reduce((acc, z) => acc + zoneTotals[z].netCents, 0)
  const totalNetSales = Math.round(totalNetCents / 100)
  const totalUnitsRaw = ZONE_ORDER.reduce((acc, z) => acc + zoneTotals[z].units, 0)
  const totalUnits = round2(totalUnitsRaw)

  const zones: ZoneSummary[] = ZONE_ORDER.map((zone) => {
    const netSales = Math.round(zoneTotals[zone].netCents / 100)
    const units = round2(zoneTotals[zone].units)
    const sharePct = totalNetCents !== 0 ? round2((zoneTotals[zone].netCents / totalNetCents) * 100) : 0
    return {
      zone,
      label: ZONE_LABELS[zone],
      netSales,
      units,
      sharePct,
      uniqueClients: zoneTotals[zone].clients.size,
    }
  })

  const skus: ZonedSkuRow[] = Array.from(skuAccum.values()).map((entry) => {
    const byZone = {
      NORTE: {
        netSales: Math.round(entry.byZone.NORTE.netCents / 100),
        units: round2(entry.byZone.NORTE.units),
      },
      SUR: {
        netSales: Math.round(entry.byZone.SUR.netCents / 100),
        units: round2(entry.byZone.SUR.units),
      },
      GERENCIA: {
        netSales: Math.round(entry.byZone.GERENCIA.netCents / 100),
        units: round2(entry.byZone.GERENCIA.units),
      },
      SIN_CLASIFICAR: {
        netSales: Math.round(entry.byZone.SIN_CLASIFICAR.netCents / 100),
        units: round2(entry.byZone.SIN_CLASIFICAR.units),
      },
    }
    const skuNetCents = ZONE_ORDER.reduce((acc, z) => acc + entry.byZone[z].netCents, 0)
    const skuUnits = ZONE_ORDER.reduce((acc, z) => acc + entry.byZone[z].units, 0)
    return {
      sku: entry.sku,
      description: entry.description,
      byZone,
      totalNetSales: Math.round(skuNetCents / 100),
      totalUnits: round2(skuUnits),
    }
  })

  skus.sort((a, b) => b.totalNetSales - a.totalNetSales || a.sku.localeCompare(b.sku, 'es'))

  // Conciliación: suma de zonas vs total y suma de SKUs vs total (tolerancia <= 1 peso por redondeo por línea)
  const sumZonesNet = zones.reduce((acc, z) => acc + z.netSales, 0)
  const sumZonesUnits = round2(zones.reduce((acc, z) => acc + z.units, 0))
  const sumSkusNet = skus.reduce((acc, s) => acc + s.totalNetSales, 0)
  const sumSkusUnits = round2(skus.reduce((acc, s) => acc + s.totalUnits, 0))

  return {
    zones,
    skus,
    totalNetSales,
    totalUnits,
    totalUniqueClients: allClients.size,
    unclassifiedCommunes: Array.from(unclassifiedCommunes).sort((a, b) => a.localeCompare(b, 'es')),
    uncertainCreditNoteLines,
    reconciliation: {
      zonesMatchTotal: Math.abs(sumZonesNet - totalNetSales) <= zones.length && Math.abs(sumZonesUnits - totalUnits) <= 0.05,
      skusMatchTotal: Math.abs(sumSkusNet - totalNetSales) <= skus.length + 1 && Math.abs(sumSkusUnits - totalUnits) <= 0.05,
    },
  }
}
