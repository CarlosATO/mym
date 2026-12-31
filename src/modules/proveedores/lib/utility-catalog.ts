import { buildProviderCacheKey } from './growth-prefetch'

export type UtilitySalePriceSource = 'PRICE_LIST' | 'LAST_INVOICE'

export type UtilityCostBasis = 'AVG_WAREHOUSE' | 'LAST_PURCHASE'

export interface UtilityPriceListOption {
  priceListId: number
  name: string
  state: number
}

export interface UtilityCatalogItem {
  productId: string | null
  sku: string
  description: string
  variantId: number | null
  stockTotal: number | null
  stockReserved: number | null
  stockSyncedAt: string | null
  lastPurchaseCost: number | null
  lastPurchaseDate: string | null
  avgWarehouseCost: number | null
  avgCostSyncedAt: string | null
  salePriceNet: number | null
  salePriceWithTaxes: number | null
  salePriceSyncedAt: string | null
  salePriceSource: UtilitySalePriceSource | null
}

export interface SupplierUtilityCatalog {
  supplierId: string
  priceListId: number
  priceLists: UtilityPriceListOption[]
  items: UtilityCatalogItem[]
  canPublishPricesToBsale: boolean
}

export interface UtilityPriceUpdateItem {
  variantId: number
  sku: string
  newNetPrice: number
  expectedGrossPrice?: number
}

export interface UtilityPriceUpdateResult {
  sku: string
  variantId: number
  ok: boolean
  newNetPrice: number
  newGrossPrice: number | null
  error?: string
}

export interface UtilityPriceUpdateSummary {
  updatedCount: number
  failedCount: number
  results: UtilityPriceUpdateResult[]
}

export type ApplyUtilityPricesResponse =
  | ({ ok: true } & UtilityPriceUpdateSummary)
  | { ok: false; error: string }

export const UTILITY_ROUNDING_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Sin redondeo' },
  { value: 10, label: '↑ $10' },
  { value: 50, label: '↑ $50' },
  { value: 100, label: '↑ $100' },
  { value: 500, label: '↑ $500' },
  { value: 1000, label: '↑ $1.000' },
]

export interface UtilityBulkPriceResult {
  grossCurrent: number
  grossPrice: number
  netPrice: number
}

function resolveCurrentGrossPrice(
  salePriceNet: number | null | undefined,
  salePriceWithTaxes: number | null | undefined,
): number | null {
  if (typeof salePriceWithTaxes === 'number' && Number.isFinite(salePriceWithTaxes) && salePriceWithTaxes > 0) {
    return salePriceWithTaxes
  }
  if (typeof salePriceNet === 'number' && Number.isFinite(salePriceNet) && salePriceNet > 0) {
    return salePriceNet * 1.19
  }
  return null
}

/**
 * Ajuste masivo por variación porcentual usando como base el Total con IVA actual.
 * El redondeo hacia arriba se aplica sobre el bruto y luego se recalcula el neto exacto.
 */
export function calculateUtilityBulkPrice(params: {
  salePriceNet: number | null
  salePriceWithTaxes: number | null
  variationPct: number
  roundingMultiple: number
}): UtilityBulkPriceResult | null {
  const { salePriceNet, salePriceWithTaxes, variationPct, roundingMultiple } = params
  if (!Number.isFinite(variationPct)) return null
  const grossCurrent = resolveCurrentGrossPrice(salePriceNet, salePriceWithTaxes)
  if (grossCurrent === null) return null

  const totalNuevoBruto = grossCurrent * (1 + variationPct / 100)
  if (!Number.isFinite(totalNuevoBruto) || totalNuevoBruto <= 0) return null

  const multiple = Number.isFinite(roundingMultiple) && roundingMultiple > 0 ? roundingMultiple : 0
  const grossPrice = multiple > 0
    ? Math.ceil(totalNuevoBruto / multiple) * multiple
    : Math.round(totalNuevoBruto)
  if (!Number.isFinite(grossPrice) || grossPrice <= 0) return null

  const netPrice = grossPrice / 1.19
  if (!Number.isFinite(netPrice) || netPrice <= 0) return null

  return {
    grossCurrent,
    grossPrice,
    netPrice,
  }
}

export function getCurrentUtilityGrossPrice(
  salePriceNet: number | null | undefined,
  salePriceWithTaxes: number | null | undefined,
): number | null {
  return resolveCurrentGrossPrice(salePriceNet, salePriceWithTaxes)
}

export function isValidNetSalePrice(price: number | null | undefined): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price > 0
}

export function isValidTargetMarginPct(marginPct: number | null | undefined): marginPct is number {
  return typeof marginPct === 'number' && Number.isFinite(marginPct) && marginPct < 100
}

export type UtilityEffectiveCostSource = 'AVG_WAREHOUSE' | 'LAST_PURCHASE' | 'FALLBACK_LAST_PURCHASE' | 'NONE'

export interface UtilityEffectiveCost {
  cost: number | null
  source: UtilityEffectiveCostSource
  isFallback: boolean
}

function positiveUtilityCost(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Costo base efectivo de Utilidad.
 * En modo Costo promedio, si el promedio en bodega es NULL o <= 0 se respalda con última compra (> 0).
 * En modo Última compra solo se usa ese costo, sin respaldo cruzado.
 */
export function resolveUtilityCostState(
  item: Pick<UtilityCatalogItem, 'avgWarehouseCost' | 'lastPurchaseCost'>,
  basis: UtilityCostBasis,
): UtilityEffectiveCost {
  const avgCost = positiveUtilityCost(item.avgWarehouseCost)
  const lastPurchaseCost = positiveUtilityCost(item.lastPurchaseCost)

  if (basis === 'AVG_WAREHOUSE') {
    if (avgCost !== null) {
      return { cost: avgCost, source: 'AVG_WAREHOUSE', isFallback: false }
    }
    if (lastPurchaseCost !== null) {
      return { cost: lastPurchaseCost, source: 'FALLBACK_LAST_PURCHASE', isFallback: true }
    }
    return { cost: null, source: 'NONE', isFallback: false }
  }

  if (lastPurchaseCost !== null) {
    return { cost: lastPurchaseCost, source: 'LAST_PURCHASE', isFallback: false }
  }
  return { cost: null, source: 'NONE', isFallback: false }
}

export function resolveUtilityBaseCost(
  item: Pick<UtilityCatalogItem, 'avgWarehouseCost' | 'lastPurchaseCost'>,
  basis: UtilityCostBasis,
): number | null {
  return resolveUtilityCostState(item, basis).cost
}

/** Utilidad neta: Precio neto - Costo neto. Sin costo positivo no hay margen válido. */
export function calculateUtilityAmount(priceNet: number | null | undefined, cost: number | null | undefined): number | null {
  if (!isValidNetSalePrice(priceNet)) return null
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return null
  return priceNet - cost
}

/** Margen sobre precio de venta: (P - C) / P * 100. */
export function calculateMarginOnSalePct(priceNet: number | null | undefined, cost: number | null | undefined): number | null {
  if (!isValidNetSalePrice(priceNet)) return null
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return null
  return ((priceNet - cost) / priceNet) * 100
}

/** Precio neto necesario para alcanzar un margen objetivo sobre venta: C / (1 - m/100). */
export function calculatePriceFromTargetMarginPct(cost: number | null | undefined, targetMarginPct: number | null | undefined): number | null {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return null
  if (!isValidTargetMarginPct(targetMarginPct)) return null
  const price = cost / (1 - targetMarginPct / 100)
  return isValidNetSalePrice(price) ? price : null
}

export type UtilitySimulationField = 'price' | 'margin'

export interface UtilityRowSimulation {
  field: UtilitySimulationField
  raw: string
  /** Neto de precisión completa proveniente de un ajuste masivo; el input muestra `raw` limpio. */
  exactPrice?: number | null
  /** Total con IVA resultante del ajuste masivo, para mostrar el redondeo exacto. */
  roundingGross?: number | null
}

export interface UtilitySimulationResult {
  editedField: UtilitySimulationField
  priceInput: string
  marginInput: string
  priceNet: number | null
  grossPrice: number | null
  marginPct: number | null
  newUtility: number | null
  deltaUtility: number | null
  priceInvalid: boolean
  marginInvalid: boolean
  costUnavailable: boolean
}

export function parseUtilityInputNumber(raw: string): number | null {
  const normalized = raw.trim().replace(/\s/g, '').replace(',', '.')
  if (!normalized) return null
  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Parser para porcentajes de variación masiva: acepta coma o punto y hasta 2 decimales.
 * Admite estados intermedios como "3," o "-2." mientras el usuario escribe.
 */
export function parseUtilityPercentInput(raw: string): number | null {
  const normalized = raw.trim().replace(/\s/g, '').replace(',', '.')
  if (!normalized) return null
  if (!/^[+-]?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(normalized)) return null
  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

function formatSimulationDerivedNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

/**
 * Resuelve una fila simulada de forma bidireccional y recuerda el campo editado.
 * Al cambiar el costo base, el campo derivado se recalcula usando `cost`.
 */
export function resolveUtilitySimulation(params: {
  simulation: UtilityRowSimulation | null
  cost: number | null
  salePriceNet: number | null
}): UtilitySimulationResult | null {
  const { simulation, cost, salePriceNet } = params
  if (!simulation) return null

  const editedField = simulation.field
  const raw = simulation.raw
  const validCost = typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : null
  const currentUtility = validCost === null ? null : calculateUtilityAmount(salePriceNet, validCost)

  if (validCost === null) {
    return {
      editedField,
      priceInput: editedField === 'price' ? raw : '',
      marginInput: editedField === 'margin' ? raw : '',
      priceNet: null,
      grossPrice: null,
      marginPct: null,
      newUtility: null,
      deltaUtility: null,
      priceInvalid: false,
      marginInvalid: false,
      costUnavailable: true,
    }
  }

  if (editedField === 'price') {
    const parsedPrice = parseUtilityInputNumber(raw)
    const exactPrice = typeof simulation.exactPrice === 'number' && Number.isFinite(simulation.exactPrice) && simulation.exactPrice > 0
      ? simulation.exactPrice
      : null
    const price = exactPrice ?? parsedPrice
    if (price === null) {
      return {
        editedField,
        priceInput: raw,
        marginInput: '',
        priceNet: null,
        grossPrice: null,
        marginPct: null,
        newUtility: null,
        deltaUtility: null,
        priceInvalid: raw.trim().length > 0,
        marginInvalid: false,
        costUnavailable: false,
      }
    }
    if (!isValidNetSalePrice(price)) {
      return {
        editedField,
        priceInput: raw,
        marginInput: '',
        priceNet: price,
        grossPrice: null,
        marginPct: null,
        newUtility: null,
        deltaUtility: null,
        priceInvalid: true,
        marginInvalid: false,
        costUnavailable: false,
      }
    }
    const marginPct = calculateMarginOnSalePct(price, validCost)
    const newUtility = price - validCost
    const grossPrice = typeof simulation.roundingGross === 'number' && Number.isFinite(simulation.roundingGross) && simulation.roundingGross > 0
      ? simulation.roundingGross
      : Math.round(price * 1.19)
    return {
      editedField,
      priceInput: raw,
      marginInput: marginPct === null ? '' : formatSimulationDerivedNumber(marginPct),
      priceNet: price,
      grossPrice,
      marginPct,
      newUtility,
      deltaUtility: currentUtility === null ? null : newUtility - currentUtility,
      priceInvalid: false,
      marginInvalid: false,
      costUnavailable: false,
    }
  }

  const marginPct = parseUtilityInputNumber(raw)
  if (marginPct === null) {
    return {
      editedField,
      priceInput: '',
      marginInput: raw,
      priceNet: null,
      grossPrice: null,
      marginPct: null,
      newUtility: null,
      deltaUtility: null,
      priceInvalid: false,
      marginInvalid: raw.trim().length > 0,
      costUnavailable: false,
    }
  }
  if (!isValidTargetMarginPct(marginPct)) {
    return {
      editedField,
      priceInput: '',
      marginInput: raw,
      priceNet: null,
      grossPrice: null,
      marginPct,
      newUtility: null,
      deltaUtility: null,
      priceInvalid: false,
      marginInvalid: true,
      costUnavailable: false,
    }
  }
  const priceNet = calculatePriceFromTargetMarginPct(validCost, marginPct)
  const roundedPrice = priceNet === null ? null : Math.round(priceNet)
  if (roundedPrice === null || !isValidNetSalePrice(roundedPrice)) {
    return {
      editedField,
      priceInput: '',
      marginInput: raw,
      priceNet: null,
      grossPrice: null,
      marginPct,
      newUtility: null,
      deltaUtility: null,
      priceInvalid: true,
      marginInvalid: false,
      costUnavailable: false,
    }
  }
  const newUtility = roundedPrice - validCost
  return {
    editedField,
    priceInput: String(roundedPrice),
    marginInput: raw,
    priceNet: roundedPrice,
    grossPrice: Math.round(roundedPrice * 1.19),
    marginPct,
    newUtility,
    deltaUtility: currentUtility === null ? null : newUtility - currentUtility,
    priceInvalid: false,
    marginInvalid: false,
    costUnavailable: false,
  }
}

export function buildProviderUtilityCacheKey(params: {
  cacheScope: string
  supplierId: string
  priceListId?: number
}): string {
  const candidate = params.priceListId
  const priceListId = typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0
    ? candidate
    : 4
  return buildProviderCacheKey({
    cacheScope: params.cacheScope,
    supplierId: params.supplierId,
    periodKey: 'current',
    view: 'utilidad',
    subkey: `catalog-v1|price-list:${priceListId}`,
  })
}
