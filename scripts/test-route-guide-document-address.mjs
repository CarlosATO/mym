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

const { validateRouteGuideGrid } = await import(
  '../src/modules/logistica/guias-ruta/utils/route-guide-validation.ts'
)

const migrationSql = await readFile(
  new URL('../supabase/migrations/20261201133000_logistica_route_invoice_document_address.sql', import.meta.url),
  'utf8'
)
const orderMigrationSql = await readFile(
  new URL('../supabase/migrations/20261104160000_logistica_route_guide_invoice_order_preservation.sql', import.meta.url),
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

test('1-2. SQL obtiene dirección, comuna y ciudad desde bsale_documents.raw_json sin fallback a bsale_clients', () => {
  assert.match(migrationSql, /nullif\(btrim\(d\.raw_json->>'address'\), ''\) AS doc_address/)
  assert.match(migrationSql, /nullif\(btrim\(d\.raw_json->>'municipality'\), ''\) AS doc_municipality/)
  assert.match(migrationSql, /nullif\(btrim\(d\.raw_json->>'city'\), ''\) AS doc_city/)
  assert.match(migrationSql, /'customer_address', coalesce\(n\.doc_address, ''\)/)
  assert.match(migrationSql, /'commune', coalesce\(n\.doc_municipality, n\.doc_city, ''\)/)

  // Prohibido el fallback a c.address / c.commune / c.city de bsale_clients
  assert.doesNotMatch(migrationSql, /\bc\.address\b/)
  assert.doesNotMatch(migrationSql, /\bc\.commune\b/)
  assert.doesNotMatch(migrationSql, /\bc\.city\b/)
})

test('3-5. Flujo automático: factura sin dirección o sin comuna genera advertencia amarilla no bloqueante', () => {
  const autoItems = [
    {
      invoice_bsale_id: 5001,
      invoice_number: '10001',
      customer_name: 'Cliente Sucursal A',
      customer_address: 'Av. Sucursal 123',
      commune: 'Maipú',
      amount: 120000,
      payment_method_original: 'Crédito',
    },
    {
      invoice_bsale_id: 5002,
      invoice_number: '10002',
      customer_name: 'Cliente Sucursal A',
      customer_address: '',
      commune: 'Pudahuel',
      amount: 85000,
      payment_method_original: 'Efectivo',
    },
    {
      invoice_bsale_id: 5003,
      invoice_number: '10003',
      customer_name: 'Cliente Sin Comuna',
      customer_address: 'Calle Nueva 456',
      commune: '',
      amount: 45000,
      payment_method_original: 'Transferencia',
    },
  ]

  const validated = validateRouteGuideGrid(autoItems, { allowMissingAddressForAutomatic: true })

  // Ninguna fila queda bloqueada (todas VALID y sin errores)
  assert.equal(validated[0].validation_status, 'VALID')
  assert.deepEqual(validated[0].validation_warnings, [])

  assert.equal(validated[1].validation_status, 'VALID')
  assert.deepEqual(validated[1].validation_errors, [])
  assert.deepEqual(validated[1].validation_warnings, ['Sin dirección'])

  assert.equal(validated[2].validation_status, 'VALID')
  assert.deepEqual(validated[2].validation_errors, [])
  assert.deepEqual(validated[2].validation_warnings, ['Sin comuna'])

  // Otras validaciones siguen activas en flujo automático
  const missingPayment = validateRouteGuideGrid(
    [
      {
        invoice_bsale_id: 5004,
        invoice_number: '10004',
        customer_name: 'Cliente',
        customer_address: '',
        commune: '',
        amount: 0,
        payment_method_original: '',
      },
    ],
    { allowMissingAddressForAutomatic: true }
  )
  assert.equal(missingPayment[0].validation_status, 'INVALID')
  assert.ok(missingPayment[0].validation_errors.includes('Monto inválido'))
  assert.ok(missingPayment[0].validation_errors.includes('Forma de pago obligatoria'))
})

test('6. Coherencia entre vista previa y persistencia definitiva', () => {
  // create_route_guide_draft_from_invoices delega directamente en logistica.get_route_invoice_draft_rows
  assert.match(orderMigrationSql, /v_items := \(logistica\.get_route_invoice_draft_rows\(/)
  // UI muestra advertencia discreta en amarillo sin bloquear
  assert.match(formSource, /Falta \{missingFields\.join\(' y '\)\} en la factura/)
  assert.match(gridSource, /border-amber-400\/60 bg-amber-500\/5/)
})

test('7. Preservación estricta de validaciones en creación manual', () => {
  const manualItems = [
    {
      invoice_number: '20001',
      customer_name: 'Cliente Manual',
      customer_address: '',
      commune: '',
      amount: 50000,
      payment_method_original: 'Efectivo',
    },
  ]

  // Sin opción automática -> sigue bloqueando
  const validatedManual = validateRouteGuideGrid(manualItems)
  assert.equal(validatedManual[0].validation_status, 'INVALID')
  assert.ok(validatedManual[0].validation_errors.includes('Dirección obligatoria'))
  assert.ok(validatedManual[0].validation_errors.includes('Comuna obligatoria'))

  // Incluso si allowMissingAddressForAutomatic=true, una fila sin invoice_bsale_id sigue bloqueando
  const validatedMixed = validateRouteGuideGrid(manualItems, { allowMissingAddressForAutomatic: true })
  assert.equal(validatedMixed[0].validation_status, 'INVALID')
  assert.ok(validatedMixed[0].validation_errors.includes('Dirección obligatoria'))
  assert.ok(validatedMixed[0].validation_errors.includes('Comuna obligatoria'))
})

test('8-9. Preservación de orden, seguridad, aislamiento empresarial y elegibilidad NC', () => {
  assert.match(migrationSql, /CREATE OR REPLACE FUNCTION logistica\.get_route_invoice_draft_rows\(/)
  assert.match(migrationSql, /SECURITY DEFINER\s+SET search_path = pg_catalog/)
  assert.match(migrationSql, /core\.has_company_access\(auth\.uid\(\), p_company_id\)/)
  assert.match(migrationSql, /core\.has_permission_for_company\(auth\.uid\(\), p_company_id, 'logistica\.route_guides\.create'\)/)
  assert.match(migrationSql, /AND NOT logistica\.invoice_fully_cancelled_by_credit_note\(d\.company_id, d\.bsale_id\)/)
  assert.match(migrationSql, /row_number\(\) OVER \(ORDER BY e\.ord\)::integer AS line_number/)
  assert.match(migrationSql, /ORDER BY n\.ord/)
  assert.match(migrationSql, /GRANT EXECUTE ON FUNCTION logistica\.get_route_invoice_draft_rows\(uuid, bigint\[\]\) TO authenticated/)
})
