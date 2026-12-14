type CommercialLine = {
  persistedId?: string
  quantity: number
  commercial_price_raw?: string
}

export function applyPurchaseUnitToNewLine<T extends CommercialLine>(
  line: T,
  configuration: { unit: string; factor: number; mappingId: string },
  convert: (value: string, factor: number, direction: 'divide') => string,
): T {
  if (line.persistedId) return line
  const commercialPrice = line.commercial_price_raw ?? ''
  return {
    ...line,
    commercial_unit: configuration.unit,
    commercial_factor: configuration.factor,
    commercial_mapping_id: configuration.mappingId,
    commercial_quantity_raw: convert(String(line.quantity), configuration.factor, 'divide'),
    unit_price: Number(commercialPrice.replace(',', '.')) / configuration.factor,
    raw_unit_price: convert(commercialPrice, configuration.factor, 'divide'),
    commercial_resolution_error: undefined,
  }
}
