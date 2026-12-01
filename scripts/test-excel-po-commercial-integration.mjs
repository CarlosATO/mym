import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const panel = await readFile(new URL('../src/modules/adquisiciones/ordenes-compra/purchase-orders-panel.tsx', import.meta.url), 'utf8')
const analysisPanel = await readFile(new URL('../src/modules/adquisiciones/ordenes-compra/replenishment-analysis-panel.tsx', import.meta.url), 'utf8')

test('both Excel entry points converge on applyReplenishmentPreparation with source EXCEL', () => {
  assert.match(panel, /source:\s*'EXCEL'[\s\S]*?applyReplenishmentPreparation\(payload\)/)
  assert.match(analysisPanel, /source:\s*'EXCEL'[\s\S]*?onNavigateToPo\?\.\(\)/)
  assert.match(panel, /payload\?\.source === 'REPLENISHMENT' \|\| payload\?\.source === 'EXCEL'[\s\S]*?applyReplenishmentPreparation\(payload\)/)
})

test('applyReplenishmentPreparation distinguishes EXCEL vs REPLENISHMENT and resolves batch commercial config', () => {
  assert.match(panel, /setIsReplenishmentPreparation\(payload\.source === 'REPLENISHMENT'\)/)
  assert.match(panel, /setIsExcelPreparation\(isExcel\)/)
  assert.match(panel, /if \(isExcel && manualOrderMode === 'commercial' && supplierId\)\s*\{\s*void resolveExcelCommercialItems\(supplierId, nextItems\)/)
})

test('batch resolution calls getPurchaseCommercialBatchForOrder, discards stale responses and preserves internal quantities and prices', () => {
  assert.match(panel, /const requestId = \+\+excelBatchRequestRef\.current/)
  assert.match(panel, /const response = await getPurchaseCommercialBatchForOrder\(productIds, supplierId\)/)
  assert.match(panel, /if \(requestId !== excelBatchRequestRef\.current\) return/)
  assert.match(panel, /commercial_unit: resolved\.purchase_unit/)
  assert.match(panel, /commercial_factor: factor/)
  assert.match(panel, /commercial_mapping_id: resolved\.mapping_id/)
  assert.match(panel, /commercial_quantity_raw: convertedDisplay\(String\(item\.quantity\), factor, 'divide'\)/)
  assert.match(panel, /commercial_price_raw: convertedDisplay\(basePriceRaw, factor, 'multiply'\)/)
})

test('supplier selection and change re-resolves Excel items without wiping them, while manual orders keep confirm-clear behavior', () => {
  assert.match(panel, /if \(!isExcelPreparation && supplierId !== form\.supplier_id && form\.supplier_id && items\.length > 0\)/)
  assert.match(panel, /if \(isExcelPreparation && !isCommercialDraft && supplierId !== form\.supplier_id && items\.length > 0 && manualOrderMode === 'commercial'\)\s*\{\s*void resolveExcelCommercialItems\(supplierId, items\)/)
})

test('incompatible multiples and unresolved errors are highlighted, counted and block save/emit', () => {
  assert.match(panel, /const incompatibleCommercialItems = showCommercialColumns/)
  assert.match(panel, /const unresolvedCommercialItems = showCommercialColumns/)
  assert.match(panel, /const commercialBlockingIssue = excelCommercialLoading \|\| incompatibleCommercialItems\.length > 0 \|\| unresolvedCommercialItems\.length > 0 \|\| Boolean\(excelCommercialError\)/)
  assert.match(panel, /\{incompatibleCommercialItems\.length\} \{incompatibleCommercialItems\.length === 1 \? 'producto pendiente' : 'productos pendientes'\} de corrección/)
  assert.match(panel, /\(invalidPriceItemIds\.has\(it\.tempId\) \|\| hasIncompatibleQty \|\| hasCommercialLineError\) \? 'bg-red-50 ring-1 ring-inset ring-red-300' : ''/)
  assert.match(panel, /disabled=\{isSubmitting \|\| commercialBlockingIssue\}/)
  assert.match(panel, /disabled=\{isSubmitting \|\| commercialBlockingIssue \|\| \(hasCommercialPreview && !isCommercialDraft\)/)
  assert.match(panel, /if \(commercialBlockingIssue\)\s*\{\s*setConfirmSubmitOpen\(false\)/)
})

test('local draft persistence and recovery preserve isExcelPreparation and re-resolve pending commercial items', () => {
  assert.match(panel, /isExcelPreparation,/)
  assert.match(panel, /setIsExcelPreparation\(Boolean\(d\.isExcelPreparation\)\)/)
  assert.match(panel, /if \(d\.isExcelPreparation && !d\.commercialPoId && \(d\.manualOrderMode \?\? 'commercial'\) === 'commercial' && d\.form\.supplier_id\)/)
})

test('commercial/traditional mode toggle works for Excel imports while preserving manual creation lock', () => {
  assert.match(panel, /disabled=\{\(!isExcelPreparation && items\.length > 0\) \|\| Boolean\(pendingProduct\) \|\| excelCommercialLoading\}/)
  assert.match(panel, /setManualOrderMode\('traditional'\); if \(isExcelPreparation\) setItems\(prev => clearCommercialFields\(prev\)\)/)
})
