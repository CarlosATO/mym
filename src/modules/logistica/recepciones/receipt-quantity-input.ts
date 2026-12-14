export function parseReceiptQuantityDraft(input: string): { draft: string; quantity: number } | null {
  const draft = input.replace(/^0+(?=\d)/, '')
  if (!/^\d*(?:[.,]\d*)?$/.test(draft)) return null
  return { draft, quantity: Math.max(0, parseFloat(draft.replace(',', '.')) || 0) }
}
