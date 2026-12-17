import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const migrationPath =
  'supabase/migrations/20261217100000_cxp_gd_01a_direct_expense_financial_contract.sql'
const sql = read(migrationPath)

function extractFunction(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `No se encontró ${startMarker}`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end > start, `No se encontró ${endMarker}`)
  return source.slice(start, end)
}

test('CXP-GD-01A: permite gasto directo sin proveedor ni RUT solo sin factura', () => {
  assert.match(sql, /ALTER COLUMN supplier_id DROP NOT NULL/)
  assert.match(sql, /ALTER COLUMN issuer_rut DROP NOT NULL/)
  assert.match(sql, /ADD COLUMN IF NOT EXISTS beneficiary_name text NULL/)
  assert.match(sql, /invoices_direct_expense_supplier_identity_chk/)
  assert.match(sql, /\(supplier_id IS NULL\) = \(issuer_rut IS NULL\)/)
  assert.match(
    sql,
    /supplier_id IS NOT NULL[\s\S]*?OR \([\s\S]*?is_direct_expense = true[\s\S]*?AND document_type = 'SIN_DOCUMENTO'[\s\S]*?AND document_folio IS NULL/,
  )
  assert.match(
    sql,
    /invoices_beneficiary_name_chk[\s\S]*?length\(btrim\(beneficiary_name\)\) BETWEEN 1 AND 200[\s\S]*?is_direct_expense = true[\s\S]*?document_type = 'SIN_DOCUMENTO'/,
  )

  const prepare = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION cuentas_por_pagar.prepare_invoice()',
    '-- 2. Guardia de pagos',
  )
  assert.match(prepare, /IF NEW\.supplier_id IS NULL THEN/)
  assert.match(
    prepare,
    /Solo un gasto directo sin factura puede registrarse sin proveedor ni RUT/,
  )
  assert.match(prepare, /NEW\.document_type = 'SIN_DOCUMENTO'/)
  assert.match(prepare, /NEW\.issuer_rut IS NULL/)
  assert.match(prepare, /NEW\.document_folio IS NULL/)
  assert.match(prepare, /Un gasto directo sin proveedor no puede vincular facturas/)
  assert.match(prepare, /NEW\.source_bsale_document_id IS NOT NULL/)
  // Controles de facturas, proveedor, RUT, Bsale, recepción, OC y NC/ND preservados.
  assert.match(prepare, /Proveedor inexistente o de otra empresa/)
  assert.match(prepare, /RUT emisor incompatible con el proveedor/)
  assert.match(prepare, /integraciones\.bsale_third_party_documents/)
  assert.match(prepare, /logistica\.receipt_documents/)
  assert.match(prepare, /adquisiciones\.purchase_order_documents/)
  assert.match(prepare, /v_is_tributary_ctx/)
  assert.match(prepare, /NEW\.beneficiary_name, NEW\.direct_expense_operation_id/)
})

test('CXP-GD-01A: Pendiente registra obligación con vencimiento opcional y confirmación de deuda', () => {
  const createFn = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense(',
    'REVOKE ALL ON FUNCTION public.cxp_create_direct_expense(',
  )
  assert.match(createFn, /p_supplier_id uuid DEFAULT NULL/)
  assert.match(createFn, /p_beneficiary_name text DEFAULT NULL/)
  assert.match(createFn, /p_status text DEFAULT 'PENDING'/)
  assert.match(createFn, /p_due_date date DEFAULT NULL/)
  assert.match(createFn, /IF p_due_date IS NOT NULL AND \(NOT isfinite\(p_due_date\) OR p_due_date < p_issue_date\)/)
  assert.doesNotMatch(createFn, /IF p_due_date IS NULL OR NOT isfinite\(p_due_date\)/)
  assert.match(createFn, /IF v_status = 'PENDING' AND p_confirm_unpaid IS DISTINCT FROM TRUE THEN/)
  assert.match(createFn, /Debe confirmar que el monto ingresado corresponde a una deuda pendiente de pago/)
  assert.match(createFn, /'MANUAL'/, 'origen manual')
  assert.match(createFn, /'NO_PRIOR_PAYMENTS'/)
  assert.match(createFn, /'DELIVERED'/)
  assert.match(createFn, /v_beneficiary/)
  assert.match(createFn, /Un gasto sin proveedor ni RUT solo puede registrarse como gasto directo sin factura/)
  // No crea proveedores ficticios ni tablas financieras paralelas.
  assert.doesNotMatch(createFn, /INSERT INTO adquisiciones\.suppliers/i)
  assert.doesNotMatch(createFn, /UPDATE adquisiciones\.suppliers/i)
  assert.doesNotMatch(sql, /CREATE TABLE/i)
  assert.doesNotMatch(sql, /CREATE TEMP TABLE/i)
})

test('CXP-GD-01A: Pagado exige fecha, cuenta de origen y medio y registra pago atómicamente', () => {
  const createFn = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense(',
    'REVOKE ALL ON FUNCTION public.cxp_create_direct_expense(',
  )
  assert.match(createFn, /p_payment_date date DEFAULT NULL/)
  assert.match(createFn, /p_origin_account_id uuid DEFAULT NULL/)
  assert.match(createFn, /p_payment_method text DEFAULT NULL/)
  assert.match(createFn, /p_payment_operation_id uuid DEFAULT NULL/)
  assert.match(createFn, /IF v_status = 'PAID' THEN/)
  assert.match(createFn, /La fecha de pago es obligatoria para un gasto pagado/)
  assert.match(createFn, /Debe seleccionar una cuenta de origen para un gasto pagado/)
  assert.match(createFn, /Debe seleccionar un medio de pago válido para un gasto pagado/)
  assert.match(createFn, /p_payment_date > \(now\(\) AT TIME ZONE 'America\/Santiago'\)::date/)
  assert.match(createFn, /v_payment_method NOT IN \('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER'\)/)
  assert.match(createFn, /v_payment_result := public\.cxp_register_invoice_payment\(/)
  assert.match(createFn, /p_invoice_id => v_inserted\.id/)
  assert.match(createFn, /p_amount => v_total/)
  assert.match(createFn, /p_origin_account_id => p_origin_account_id/)
  assert.match(createFn, /p_payment_method => v_payment_method/)
  // Idempotencia, tanto para Pendiente como para Pagado.
  assert.match(createFn, /pg_advisory_xact_lock\(hashtextextended\('cxp:op:' \|\| p_operation_id::text, 0\)\)/)
  assert.match(createFn, /i\.direct_expense_operation_id = p_operation_id/)
  assert.match(createFn, /'idempotent_replay', true/)
  assert.match(createFn, /'idempotent_replay', false/)
  assert.match(createFn, /La operación corresponde a un pago que ya fue reversado/)
})

test('CXP-GD-01A: pago posterior de gasto sin proveedor reutiliza pagos, programación, reversa y auditoría', () => {
  const register = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION public.cxp_register_invoice_payment(',
    'REVOKE ALL ON FUNCTION public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text, bigint, uuid, text, text, text, text, text)',
  )
  assert.match(register, /p_origin_account_id uuid DEFAULT NULL/)
  assert.match(register, /p_payment_method text DEFAULT NULL/)
  assert.match(register, /IF v_invoice\.is_direct_expense = true THEN[\s\S]*?v_origin_account_id IS NULL OR v_payment_method IS NULL THEN[\s\S]*?Los pagos de gastos directos requieren fecha de pago, cuenta de origen y medio de pago/)
  assert.doesNotMatch(register.slice(register.indexOf('IF v_invoice.is_direct_expense = true THEN'), register.indexOf('IF v_origin_account_id IS NOT NULL THEN')), /v_invoice\.supplier_id IS NULL/)
  assert.match(register, /FROM cuentas_por_pagar\.payment_origin_accounts a/)
  assert.match(register, /a\.is_active = true/)
  assert.match(register, /INSERT INTO cuentas_por_pagar\.invoice_payments \([\s\S]*?origin_account_id,[\s\S]*?payment_method,[\s\S]*?voucher_storage_path,[\s\S]*?voucher_file_name,[\s\S]*?created_by/)
  assert.match(register, /v_existing\.origin_account_id IS DISTINCT FROM v_origin_account_id/)
  assert.match(register, /El identificador de operación ya fue utilizado con otros parámetros/)
  assert.match(register, /La operación corresponde a un pago que ya fue reversado/)
  assert.match(register, /integraciones\.bsale_third_party_documents/)
  assert.match(register, /v_amount > v_current_balance/)

  const guard = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION cuentas_por_pagar.guard_invoice_payment_balance()',
    'REVOKE ALL ON FUNCTION cuentas_por_pagar.guard_invoice_payment_balance()',
  )
  assert.match(guard, /IF v_inv\.is_direct_expense = true THEN[\s\S]*?NEW\.origin_account_id IS NULL OR NEW\.payment_method IS NULL THEN[\s\S]*?Los pagos de gastos directos requieren cuenta de origen y medio de pago/)
  assert.doesNotMatch(guard.slice(guard.indexOf('IF v_inv.is_direct_expense = true THEN'), guard.indexOf('SELECT coalesce(sum(p.amount)')), /v_inv\.supplier_id IS NULL/)
  assert.match(guard, /round\(NEW\.amount, 2\) > v_current/)
  assert.match(guard, /credit_balance_clp/)

  const resolve = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(',
    'REVOKE ALL ON FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(uuid, uuid, bigint)',
  )
  assert.match(resolve, /IF v_inv\.issuer_rut IS NOT NULL AND v_inv\.document_folio IS NOT NULL THEN/)
  assert.match(resolve, /'cxp:sched:inv:'/)
  assert.match(resolve, /RETURN QUERY SELECT v_inv\.id, v_bsale_id, v_pending/)
  assert.match(resolve, /Gasto directo/)

  const reverse = extractFunction(
    sql,
    'CREATE OR REPLACE FUNCTION public.cxp_reverse_invoice_payment(',
    'REVOKE ALL ON FUNCTION public.cxp_reverse_invoice_payment(uuid, uuid, text)',
  )
  assert.match(reverse, /IF v_invoice\.issuer_rut IS NOT NULL AND v_invoice\.document_folio IS NOT NULL THEN/)
  assert.match(reverse, /invoice_payment_reversals/)
  assert.match(reverse, /'idempotent_replay', true/)
  assert.match(reverse, /'idempotent_replay', false/)

  // La auditoría, sincronización de programaciones y protección de mutación existentes no se desactivan.
  assert.doesNotMatch(sql, /DISABLE TRIGGER/i)
  assert.doesNotMatch(sql, /DROP TRIGGER/i)
  assert.doesNotMatch(sql, /DROP POLICY/i)
})

test('CXP-GD-01A: preserva controles de pagos agrupados y permisos existentes', () => {
  // El pago agrupado no se redefine ni pierde la exigencia de beneficiario/proveedor real.
  assert.doesNotMatch(sql, /CREATE (OR REPLACE )?FUNCTION public\.cxp_register_grouped_payment/i)
  const groupedMigration = read(
    'supabase/migrations/20261207160000_cxp_marcha_blanca_tolerance_and_payment_flexibility.sql',
  )
  assert.match(groupedMigration, /Debe indicar el beneficiario del pago/)
  assert.match(groupedMigration, /Todas las obligaciones del pago agrupado deben pertenecer al mismo beneficiario/)
  assert.match(groupedMigration, /v_dist_amount > v_current_balance/)
  assert.match(groupedMigration, /payment_batches/)

  assert.match(
    sql,
    /REVOKE ALL ON FUNCTION public\.cxp_register_invoice_payment\(.*\)\s+FROM PUBLIC, anon, service_role;/,
  )
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.cxp_register_invoice_payment\(.*\)\s+TO authenticated;/,
  )
  assert.match(
    sql,
    /REVOKE ALL ON FUNCTION public\.cxp_create_direct_expense\(.*\) FROM PUBLIC, anon, service_role;/,
  )
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.cxp_create_direct_expense\(.*\) TO authenticated;/,
  )
  assert.match(sql, /REVOKE ALL ON FUNCTION cuentas_por_pagar\.resolve_schedulable_obligation\(uuid, uuid, bigint\)/)
  assert.match(sql, /NOTIFY pgrst, 'reload schema'/)
})
