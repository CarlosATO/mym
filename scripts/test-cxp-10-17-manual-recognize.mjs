import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

const migrationSql = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261209140000_cxp_manual_recognize_obligations.sql'),
  'utf8',
)
const actionTs = fs.readFileSync(
  path.join(ROOT, 'src/app/actions/cuentas-por-pagar.ts'),
  'utf8',
)
const modalTs = fs.readFileSync(
  path.join(ROOT, 'src/modules/cuentas-por-pagar/recognize-debt-modal.tsx'),
  'utf8',
)
const detailPanelTs = fs.readFileSync(
  path.join(ROOT, 'src/modules/cuentas-por-pagar/bsale-reconciliation-detail-panel.tsx'),
  'utf8',
)
const inboxTs = fs.readFileSync(
  path.join(ROOT, 'src/modules/cuentas-por-pagar/invoice-inbox.tsx'),
  'utf8',
)

// 1. SQL migration contract
assert.match(
  migrationSql,
  /CREATE FUNCTION public\.cxp_recognize_manual_obligations\(\s*p_bsale_document_ids bigint\[\]\s*\)/s,
  'Must define cxp_recognize_manual_obligations(bigint[])',
)
assert.match(
  migrationSql,
  /cuentas_por_pagar\.ensure_sii_obligation_recognized\(\s*v_company,\s*v_bsale_id,\s*'MANUAL_RECOGNITION'\s*\)/s,
  'Must reuse ensure_sii_obligation_recognized',
)
assert.match(
  migrationSql,
  /INSERT INTO cuentas_por_pagar\.auto_recognition_events/,
  'Must record user, timestamp and source in auto_recognition_events',
)
assert.match(
  migrationSql,
  /ORDER BY id ASC/,
  'Must lock Bsale IDs in deterministic ascending order',
)

// 2. Server action & UI confirmation modal
assert.match(
  actionTs,
  /export async function recognizeManualDebts\(/,
  'Server action recognizeManualDebts must exist',
)
assert.match(
  modalTs,
  /Confirmar reconocimiento de deuda/,
  'RecognizeDebtModal must show confirmation dialog',
)
assert.match(
  modalTs,
  /Facturas a reconocer/,
  'RecognizeDebtModal must show count and total amount',
)
assert.match(
  detailPanelTs,
  /Reconocer deuda/,
  'Detail panel must expose Reconocer deuda action',
)
assert.match(
  inboxTs,
  /selectedRecognizableTargets\.length > 0/,
  'Selection bar must expose Reconocer deuda for multi-selection including across suppliers',
)

console.log('test-cxp-10-17-manual-recognize: all assertions passed')
