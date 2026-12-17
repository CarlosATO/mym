import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()
const sql = fs.readFileSync(
  path.join(
    ROOT,
    'supabase/migrations/20261217100000_cxp_gd_01a_direct_expense_financial_contract.sql',
  ),
  'utf8',
)

function extractFunction(startMarker, endMarker) {
  const start = sql.indexOf(startMarker)
  assert.ok(start >= 0, `No se encontró ${startMarker}`)
  const end = sql.indexOf(endMarker, start)
  assert.ok(end > start, `No se encontró ${endMarker}`)
  return sql.slice(start, end)
}

const createFn = extractFunction(
  'CREATE OR REPLACE FUNCTION public.cxp_create_direct_expense(',
  'REVOKE ALL ON FUNCTION public.cxp_create_direct_expense(',
)
const registerFn = extractFunction(
  'CREATE OR REPLACE FUNCTION public.cxp_register_invoice_payment(',
  'REVOKE ALL ON FUNCTION public.cxp_register_invoice_payment(uuid, date, numeric, uuid, text, bigint, uuid, text, text, text, text, text)',
)
const guardFn = extractFunction(
  'CREATE OR REPLACE FUNCTION cuentas_por_pagar.guard_invoice_payment_balance()',
  'REVOKE ALL ON FUNCTION cuentas_por_pagar.guard_invoice_payment_balance()',
)

test('CXP-GD-01A corrección 1: idempotencia rechaza operation_id reutilizado con parámetros distintos del gasto', () => {
  assert.match(sql, /ADD COLUMN IF NOT EXISTS direct_expense_initial_status text NULL/)
  assert.match(sql, /invoices_direct_expense_initial_status_chk/)
  assert.match(sql, /direct_expense_initial_status IN \('PENDING', 'PAID'\)/)

  assert.match(createFn, /v_existing\.supplier_id IS DISTINCT FROM p_supplier_id/)
  assert.match(createFn, /v_existing\.service_description IS DISTINCT FROM v_concept/)
  assert.match(createFn, /v_existing\.expense_category IS DISTINCT FROM v_category/)
  assert.match(createFn, /v_existing\.document_type IS DISTINCT FROM v_doc_type/)
  assert.match(createFn, /v_existing\.document_folio IS DISTINCT FROM v_folio/)
  assert.match(createFn, /v_existing\.issue_date IS DISTINCT FROM p_issue_date/)
  assert.match(createFn, /v_existing\.due_date IS DISTINCT FROM p_due_date/)
  assert.match(createFn, /v_existing\.total_amount IS DISTINCT FROM v_total/)
  assert.match(createFn, /v_existing\.expense_notes IS DISTINCT FROM v_notes/)
  assert.match(createFn, /v_existing\.attachment_storage_path IS DISTINCT FROM v_att_path/)
  assert.match(createFn, /v_existing\.attachment_file_name IS DISTINCT FROM v_att_name/)
  assert.match(createFn, /v_existing\.attachment_mime_type IS DISTINCT FROM v_att_mime/)
  assert.match(createFn, /v_existing\.beneficiary_name IS DISTINCT FROM v_beneficiary/)
  assert.match(createFn, /coalesce\(v_existing\.direct_expense_initial_status, 'PENDING'\) <> v_status/)
  assert.ok(
    createFn.indexOf('coalesce(v_existing.direct_expense_initial_status') <
      createFn.indexOf("'idempotent_replay', true"),
    'La comparación de parámetros debe ocurrir antes de devolver el replay',
  )
  assert.match(createFn, /'idempotent_replay', true/)
  assert.match(createFn, /'idempotent_replay', false/)
  assert.match(createFn, /direct_expense_initial_status\n    \)[\s\S]*?v_status\n    \)\n    RETURNING \* INTO v_inserted;/)
})

test('CXP-GD-01A corrección 1: idempotencia rechaza operation_id reutilizado con parámetros distintos del pago', () => {
  assert.match(createFn, /v_existing_payment\.payment_date IS DISTINCT FROM p_payment_date/)
  assert.match(createFn, /v_existing_payment\.amount IS DISTINCT FROM v_total/)
  assert.match(createFn, /v_existing_payment\.reference IS DISTINCT FROM v_payment_reference/)
  assert.match(createFn, /v_existing_payment\.origin_account_id IS DISTINCT FROM p_origin_account_id/)
  assert.match(createFn, /v_existing_payment\.payment_method IS DISTINCT FROM v_payment_method/)
  assert.match(createFn, /v_existing_payment\.bank_reference IS DISTINCT FROM nullif/)
  assert.match(createFn, /v_existing_payment\.voucher_storage_path IS DISTINCT FROM nullif/)
  assert.match(createFn, /v_existing_payment\.voucher_file_name IS DISTINCT FROM nullif/)
  assert.match(createFn, /v_existing_payment\.voucher_mime_type IS DISTINCT FROM nullif/)
  assert.match(createFn, /p\.operation_id = v_payment_operation_id/)
  assert.match(createFn, /El identificador de operación ya fue utilizado con otros parámetros/)

  // El pago posterior conserva comparación estricta de parámetros por operation_id.
  assert.match(registerFn, /v_existing\.payment_date <> p_payment_date/)
  assert.match(registerFn, /v_existing\.amount <> v_amount/)
  assert.match(registerFn, /v_existing\.reference IS DISTINCT FROM v_reference/)
  assert.match(registerFn, /v_existing\.origin_account_id IS DISTINCT FROM v_origin_account_id/)
  assert.match(registerFn, /v_existing\.payment_method IS DISTINCT FROM v_payment_method/)
  assert.match(registerFn, /v_existing\.bank_reference IS DISTINCT FROM v_bank_reference/)
  assert.match(registerFn, /v_existing\.voucher_storage_path IS DISTINCT FROM v_voucher_path/)
  assert.match(registerFn, /v_existing\.voucher_file_name IS DISTINCT FROM v_voucher_name/)
  assert.match(registerFn, /v_existing\.voucher_mime_type IS DISTINCT FROM v_voucher_mime/)
  assert.match(registerFn, /El identificador de operación ya fue utilizado con otros parámetros/)
})

test('CXP-GD-01A corrección 2: exige cuenta de origen y medio de pago en todos los gastos directos con o sin proveedor', () => {
  // Registro Pagado: validación obligatoria e independiente del proveedor.
  const paidStart = createFn.indexOf(
    "IF v_status = 'PAID' THEN",
    createFn.indexOf('IF p_supplier_id IS NULL THEN'),
  )
  assert.ok(paidStart > 0)
  const paidBlock = createFn.slice(
    paidStart,
    createFn.indexOf('ELSE\n        v_payment_method := NULL;', paidStart),
  )
  assert.match(paidBlock, /IF p_origin_account_id IS NULL THEN/)
  assert.match(paidBlock, /Debe seleccionar una cuenta de origen para un gasto pagado/)
  assert.match(paidBlock, /IF v_payment_method IS NULL OR v_payment_method NOT IN \('TRANSFER', 'CASH', 'CARD', 'CHECK', 'OTHER'\) THEN/)
  assert.match(paidBlock, /Debe seleccionar un medio de pago válido para un gasto pagado/)
  assert.doesNotMatch(paidBlock, /p_supplier_id/)
  assert.doesNotMatch(paidBlock, /supplier_id/)

  // Pago posterior: la condición depende de is_direct_expense, no de supplier_id.
  const registerRequirement = registerFn.slice(
    registerFn.indexOf('IF v_invoice.is_direct_expense = true THEN'),
    registerFn.indexOf('IF v_origin_account_id IS NOT NULL THEN'),
  )
  assert.match(registerRequirement, /IF v_invoice\.is_direct_expense = true THEN/)
  assert.match(registerRequirement, /v_origin_account_id IS NULL OR v_payment_method IS NULL/)
  assert.match(registerRequirement, /Los pagos de gastos directos requieren fecha de pago, cuenta de origen y medio de pago/)
  assert.doesNotMatch(registerRequirement, /supplier_id/)

  // Guardia transaccional: bloquea cualquier pago de gasto directo sin cuenta o medio.
  const guardRequirement = guardFn.slice(
    guardFn.indexOf('IF v_inv.is_direct_expense = true THEN'),
    guardFn.indexOf('SELECT coalesce(sum(p.amount)'),
  )
  assert.match(guardRequirement, /IF v_inv\.is_direct_expense = true THEN/)
  assert.match(guardRequirement, /NEW\.origin_account_id IS NULL OR NEW\.payment_method IS NULL/)
  assert.match(guardRequirement, /Los pagos de gastos directos requieren cuenta de origen y medio de pago/)
  assert.doesNotMatch(guardRequirement, /supplier_id/)

  // Contratos de facturas y pagos agrupados preservados.
  assert.doesNotMatch(sql, /CREATE (OR REPLACE )?FUNCTION public\.cxp_register_grouped_payment/i)
  assert.doesNotMatch(sql, /DISABLE TRIGGER/i)
  assert.doesNotMatch(sql, /DROP TRIGGER/i)
  assert.match(guardFn, /round\(NEW\.amount, 2\) > v_current/)
  assert.match(guardFn, /credit_balance_clp/)
})
