import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

const migration = read(
  'supabase/migrations/20261207120000_cxp_recognize_bsale_service_invoice.sql',
)
const actions = read('src/app/actions/cuentas-por-pagar.ts')
const detailPanel = read(
  'src/modules/cuentas-por-pagar/bsale-reconciliation-detail-panel.tsx',
)

// 1. Migration structural & security checks
assert.match(
  migration,
  /ADD COLUMN IF NOT EXISTS source_bsale_document_id bigint NULL/,
  'Expected source_bsale_document_id column on cuentas_por_pagar.invoices',
)
assert.match(
  migration,
  /invoices_company_source_bsale_uidx[\s\S]*?ON cuentas_por_pagar\.invoices \(company_id, source_bsale_document_id\)[\s\S]*?WHERE source_bsale_document_id IS NOT NULL/,
  'Expected partial unique index preventing duplicate Bsale service recognition',
)
assert.match(
  migration,
  /invoices_service_fields_chk[\s\S]*?source_bsale_document_id IS NOT NULL[\s\S]*?attachment_storage_bucket = 'cuentas-por-pagar'/,
  'Expected invoices_service_fields_chk to keep storage attachment requirement when source_bsale_document_id IS NULL',
)
assert.match(
  migration,
  /CREATE OR REPLACE FUNCTION cuentas_por_pagar\.prepare_invoice\(\)[\s\S]*?IF NEW\.source_bsale_document_id IS NOT NULL AND NOT EXISTS[\s\S]*?integraciones\.bsale_third_party_documents[\s\S]*?NEW\.source_bsale_document_id IS NULL[\s\S]*?storage\.objects/,
  'Expected prepare_invoice() to validate Bsale doc when source_bsale_document_id IS NOT NULL and preserve storage.objects check otherwise',
)
assert.match(
  migration,
  /CREATE OR REPLACE FUNCTION public\.cxp_recognize_bsale_service_invoice\([\s\S]*?SECURITY DEFINER SET search_path = pg_catalog, cuentas_por_pagar/,
  'Expected SECURITY DEFINER RPC with hardened search_path',
)
assert.match(
  migration,
  /REVOKE ALL ON FUNCTION public\.cxp_recognize_bsale_service_invoice\(bigint, text, date, boolean, boolean\) FROM PUBLIC, anon, service_role;/,
  'Expected REVOKE ALL from PUBLIC, anon, service_role',
)
assert.match(
  migration,
  /GRANT EXECUTE ON FUNCTION public\.cxp_recognize_bsale_service_invoice\(bigint, text, date, boolean, boolean\) TO authenticated;/,
  'Expected GRANT EXECUTE only to authenticated',
)
assert.match(
  migration,
  /pg_advisory_xact_lock/,
  'Expected advisory transaction lock to avoid concurrent duplicate obligations',
)
assert.match(
  migration,
  /SUPPLIER_NOT_FOUND:/,
  'Expected explicit SUPPLIER_NOT_FOUND error instead of auto-creating suppliers',
)
assert.match(
  migration,
  /historical_paid_excel_records[\s\S]*?historical_pending_excel_records/,
  'Expected exclusion of historical Excel paid and pending records',
)
assert.match(
  migration,
  /logistica\.purchase_receipts[\s\S]*?NOT IN \('CANCELLED', 'VOIDED', 'ANULADA'\)/,
  'Expected exclusion of documents with active or partial warehouse receipts',
)
assert.match(
  migration,
  /v_doc\.sii_status <@ ARRAY\['ERM', 'ACD'\]::text\[\] AND 'ERM' = ANY\(v_doc\.sii_status\)/,
  'Expected RPC to whitelist only eligible SII statuses (ERM / ACD ERM) and reject unknown statuses',
)
assert.match(
  migration,
  /v_doc\.sii_status IS NULL OR cardinality\(v_doc\.sii_status\) = 0/,
  'Expected RPC to reject NULL or empty SII status array consistently with UI',
)
assert.match(
  migration,
  /code_sii IN \('61', '56'\)[\s\S]*?coalesce\(n\.canceled, 0\) = 0[\s\S]*?= v_doc\.code_sii/,
  'Expected NC (61) / ND (56) linking to exclude canceled docs and match exact DTE code_sii',
)

// 2. Server action contract checks
assert.match(
  actions,
  /export async function recognizeBsaleServiceInvoice\(/,
  'Expected exported recognizeBsaleServiceInvoice server action',
)
assert.match(
  actions,
  /db\.rpc\('cxp_recognize_bsale_service_invoice'/,
  'Expected server action to call cxp_recognize_bsale_service_invoice RPC',
)
assert.match(
  actions,
  /SUPPLIER_NOT_FOUND/,
  'Expected server action to propagate SUPPLIER_NOT_FOUND code',
)
assert.match(
  actions,
  /revalidatePath\('\/dashboard\/cuentas-por-pagar'\)/,
  'Expected revalidatePath after recognition',
)

// 3. Detail panel UI contract checks
assert.match(
  detailPanel,
  /Reconocer como servicio/,
  'Expected "Reconocer como servicio" button in detail panel',
)
assert.match(
  detailPanel,
  /QuickSupplierModal/,
  'Expected QuickSupplierModal reuse when supplier is missing',
)
assert.match(
  detailPanel,
  /confirmServiceDelivered[\s\S]*?confirmUnpaid/,
  'Expected dual explicit confirmation checkboxes (delivered + unpaid)',
)
assert.match(
  detailPanel,
  /serviceRecognitionInFlightRef/,
  'Expected double-submit guard on service recognition',
)
assert.match(
  detailPanel,
  /effectiveFinancial\?\.dueDateInfo\.suggestedDueDate/,
  'Expected due date preload only from existing evidence without inventing dates',
)

console.log('OK: All 18 CxP-06B service recognition contract checks passed.')
