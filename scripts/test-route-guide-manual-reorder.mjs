import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/types.ts')) {
      return { format: 'module', shortCircuit: true, source: 'export const PaymentMethodNormalized = undefined;' }
    }
    return nextLoad(url, context)
  },
})

const { reorderRouteGuideItems, validateRouteGuideGrid, ensureTrailingEmptyRow } = await import(
  '../src/modules/logistica/guias-ruta/utils/route-guide-validation.ts'
)

const actionsSource = await readFile(
  new URL('../src/app/actions/logistica/guias-ruta.ts', import.meta.url),
  'utf8'
)
const formSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/components/route-guide-form.tsx', import.meta.url),
  'utf8'
)
const gridSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/components/route-guide-grid.tsx', import.meta.url),
  'utf8'
)
const printViewSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/components/route-guide-print-view.tsx', import.meta.url),
  'utf8'
)
const whatsappTextSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/utils/route-guide-whatsapp.ts', import.meta.url),
  'utf8'
)
const whatsappImgSource = await readFile(
  new URL('../src/modules/logistica/guias-ruta/utils/route-guide-whatsapp-images.ts', import.meta.url),
  'utf8'
)

function buildSyntheticRows() {
  const base = [
    {
      invoice_bsale_id: 7001,
      invoice_number: '101',
      customer_name: 'Cliente Alfa',
      customer_address: 'Av. Uno 100',
      commune: 'Maipú',
      amount: 100000,
      payment_method_original: 'Crédito',
    },
    {
      invoice_bsale_id: 7002,
      invoice_number: '102',
      customer_name: 'Cliente Beta',
      customer_address: '',
      commune: 'Pudahuel',
      amount: 50000,
      payment_method_original: 'Efectivo',
    },
    {
      invoice_bsale_id: 7003,
      invoice_number: '103',
      customer_name: 'Cliente Alfa',
      customer_address: 'Sucursal Dos 200',
      commune: '',
      amount: 75000,
      payment_method_original: 'Transferencia',
    },
  ]
  return ensureTrailingEmptyRow(validateRouteGuideGrid(base, { allowMissingAddressForAutomatic: true }))
}

test('1. Mover una factura de la última posición a la primera', () => {
  const rows = buildSyntheticRows()
  const reordered = reorderRouteGuideItems(rows, 2, 0)
  assert.deepEqual(
    reordered.slice(0, 3).map(r => r.invoice_number),
    ['103', '101', '102']
  )
  assert.deepEqual(
    reordered.slice(0, 3).map(r => r.line_number),
    [1, 2, 3]
  )
})

test('2. Mover una factura de la primera posición a la última (sin pasar la fila vacía final)', () => {
  const rows = buildSyntheticRows()
  const reordered = reorderRouteGuideItems(rows, 0, 2)
  assert.deepEqual(
    reordered.slice(0, 3).map(r => r.invoice_number),
    ['102', '103', '101']
  )
  // Incluso si se intenta soltar sobre la fila vacía final (idx 3), queda antes de ella
  const clamped = reorderRouteGuideItems(rows, 0, 3)
  assert.deepEqual(
    clamped.slice(0, 3).map(r => r.invoice_number),
    ['102', '103', '101']
  )
  assert.equal(clamped[3].invoice_number, '')
})

test('3. Agrupar manualmente dos facturas del mismo cliente (sin auto-agrupar por defecto)', () => {
  const rows = buildSyntheticRows()
  // Por defecto mantiene el orden original 101 (Alfa), 102 (Beta), 103 (Alfa)
  assert.deepEqual(rows.slice(0, 3).map(r => r.invoice_number), ['101', '102', '103'])

  // El usuario mueve 103 (índice 2) a índice 1 junto a 101 (Alfa)
  const grouped = reorderRouteGuideItems(rows, 2, 1)
  assert.deepEqual(grouped.slice(0, 3).map(r => r.invoice_number), ['101', '103', '102'])
  assert.deepEqual(grouped.slice(0, 3).map(r => r.customer_name), ['Cliente Alfa', 'Cliente Alfa', 'Cliente Beta'])
})

test('4-5. Conservar selección, datos completos y advertencias GR-02B al reordenar', () => {
  const rows = buildSyntheticRows()
  const reordered = ensureTrailingEmptyRow(
    validateRouteGuideGrid(reorderRouteGuideItems(rows, 2, 0), { allowMissingAddressForAutomatic: true })
  )

  const inv103 = reordered.find(r => r.invoice_number === '103')
  const inv102 = reordered.find(r => r.invoice_number === '102')
  const inv101 = reordered.find(r => r.invoice_number === '101')

  assert.equal(inv103.invoice_bsale_id, 7003)
  assert.equal(inv103.customer_address, 'Sucursal Dos 200')
  assert.equal(inv103.amount, 75000)
  assert.equal(inv103.validation_status, 'VALID')
  assert.deepEqual(inv103.validation_warnings, ['Sin comuna'])

  assert.equal(inv102.invoice_bsale_id, 7002)
  assert.equal(inv102.commune, 'Pudahuel')
  assert.equal(inv102.validation_status, 'VALID')
  assert.deepEqual(inv102.validation_warnings, ['Sin dirección'])

  assert.equal(inv101.invoice_bsale_id, 7001)
  assert.equal(inv101.customer_address, 'Av. Uno 100')
  assert.deepEqual(inv101.validation_warnings, [])
})

test('6-8. Contratos de envío en orden, persistencia, reapertura, PDF y WhatsApp', () => {
  // saveRouteGuideDraft preserva el orden de itemsData al extraer invoiceIds
  assert.match(actionsSource, /const invoiceIds = \[\.\.\.new Set\(itemsData\s*\.map\(item => Number\(item\.invoice_bsale_id\)\)/)
  assert.match(actionsSource, /p_invoice_bsale_ids: invoiceIds/)
  // getRouteGuideById ordena por line_number ascendente
  assert.match(actionsSource, /\.order\('line_number', \{ ascending: true \}\)/)

  // PDF y WhatsApp consumen guide.items en el orden recibido sin reordenar
  assert.match(printViewSource, /guide\.items\?\.filter/)
  assert.doesNotMatch(printViewSource, /\.sort\(/)
  assert.match(whatsappTextSource, /\(guide\.items \|\| \[\]\)\.map/)
  assert.doesNotMatch(whatsappTextSource, /\.sort\(/)
  assert.match(whatsappImgSource, /\(guide\.items \|\| \[\]\)\.map/)
  assert.doesNotMatch(whatsappImgSource, /\.sort\(/)
})

test('9. UI: agarre de 6 puntos, indicador visual, sincronización de selección y bloqueo en despachadas', () => {
  assert.match(gridSource, /GripVertical/)
  assert.match(gridSource, /onReorderRows\?\./)
  assert.match(gridSource, /border-t-2 border-t-theme-accent/)
  assert.match(gridSource, /border-b-2 border-b-theme-accent/)
  // Deshabilitado cuando readOnly (guías despachadas / anuladas)
  assert.match(formSource, /onReorderRows=\{!readOnly \? grid\.reorderRows : undefined\}/)
  // invoiceSelectionItems deriva su orden desde grid.items
  assert.match(formSource, /return grid\.items\.filter\(item => item\.invoice_bsale_id != null && initialIds\.has\(item\.invoice_bsale_id\)\)/)
})
