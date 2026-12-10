import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

const migrationSql = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261209120000_cxp_manual_due_date_all_pending.sql'),
  'utf8',
)
const actionTs = fs.readFileSync(
  path.join(ROOT, 'src/app/actions/cuentas-por-pagar.ts'),
  'utf8',
)
const viewModelTs = fs.readFileSync(
  path.join(ROOT, 'src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'),
  'utf8',
)
const modalTs = fs.readFileSync(
  path.join(ROOT, 'src/modules/cuentas-por-pagar/due-date-edit-modal.tsx'),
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

// 1. SQL migration CxP-10.12B contract checks
assert.match(
  migrationSql,
  /cuentas_por_pagar\.ensure_sii_obligation_recognized\(\s*v_company,\s*p_bsale_document_id,\s*'MANUAL_DUE_DATE'\s*\)/s,
  'cxp_set_due_date must reuse ensure_sii_obligation_recognized for transactional recognition',
)
assert.match(
  migrationSql,
  /ALTER TABLE cuentas_por_pagar\.due_date_audit\s+ADD COLUMN IF NOT EXISTS source text/s,
  'due_date_audit must add source column',
)
assert.match(
  migrationSql,
  /p_due_date < v_invoice\.issue_date/,
  'cxp_set_due_date must reject due dates earlier than issue_date',
)
assert.doesNotMatch(
  migrationSql,
  /ALTER TABLE cuentas_por_pagar\.pending_due_dates/,
  'cxp_set_due_date migration should not alter pending_due_dates schema unnecessarily',
)

// 2. Server loader & view-model checks
assert.doesNotMatch(
  actionTs,
  /hasCandidate && hasInvoice/,
  'setInvoiceDueDate must allow passing both candidateId and invoiceId for incorporated receipt invoices',
)
assert.doesNotMatch(
  actionTs,
  /\.from\('pending_due_dates'\)/,
  'No redundant direct pending_due_dates query needed once recognition materializes invoices row',
)
assert.match(
  viewModelTs,
  /confirmedExcelDueDate/,
  'Historical Excel debts with confirmed due dates must integrate overdueDebtTotalClp',
)

// 3. Shared modal & direct table pencil icon checks
assert.match(
  modalTs,
  /id="due-date-modal-title"/,
  'DueDateEditModal must render compact due date edit modal',
)
assert.match(
  modalTs,
  /Confirmar fecha/,
  'DueDateEditModal must allow confirming a referential date without changing its date',
)
assert.match(
  detailPanelTs,
  /<DueDateEditModal/,
  'Detail panel must reuse shared DueDateEditModal',
)
assert.match(
  inboxTs,
  /onMouseDown=\{e => e\.stopPropagation\(\)\}[\s\S]*?onClick=\{e => \{\s*e\.stopPropagation\(\)/,
  'Table pencil icon must stop propagation so it never opens detail panel or selects row',
)
assert.match(
  inboxTs,
  /<DueDateEditModal/,
  'InvoiceInbox must render shared DueDateEditModal directly from table',
)

console.log('test-cxp-10-12-manual-due-date: all assertions passed')
