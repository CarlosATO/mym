import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { computeInvoiceFinancialBreakdown } from '../src/modules/cuentas-por-pagar/payment-service.ts'

const migration = await readFile(new URL('../supabase/migrations/20261209170000_cxp_tributary_financial_application.sql', import.meta.url), 'utf8')

const base = {
  totalAmount: 1_000_000,
  priorPaymentStatus: 'NO_PRIOR_PAYMENTS',
  modulePaidAmount: 0,
}

test('NC disminuye y ND aumenta la deuda', () => {
  const result = computeInvoiceFinancialBreakdown({
    ...base,
    creditNoteAmountClp: 100_000,
    debitNoteAmountClp: 50_000,
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.data.netPayableAmountClp, 950_000)
    assert.equal(result.data.debitNoteAmountClp, 50_000)
    assert.equal(result.data.currentBalanceClp, 950_000)
  }
})

test('ND sola aumenta el saldo y conserva pagos existentes', () => {
  const result = computeInvoiceFinancialBreakdown({
    ...base,
    debitNoteAmountClp: 100_000,
    modulePaidAmount: 250_000,
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.data.netPayableAmountClp, 1_100_000)
    assert.equal(result.data.totalPaidAmountClp, 250_000)
    assert.equal(result.data.currentBalanceClp, 850_000)
  }
})

test('rechaza NC que supera el total ajustado y montos negativos', () => {
  assert.equal(computeInvoiceFinancialBreakdown({ ...base, creditNoteAmountClp: 1_100_001 }).ok, false)
  assert.equal(computeInvoiceFinancialBreakdown({ ...base, debitNoteAmountClp: -1 }).ok, false)
})

test('el SQL mantiene aplicación desactivada, prospectiva e idempotente', () => {
  assert.match(migration, /enabled boolean NOT NULL DEFAULT false/)
  assert.match(migration, /activation_cutoff_date date/)
  assert.match(migration, /source_processing_id uuid NOT NULL UNIQUE/)
  assert.match(migration, /source_bsale_document_id\)\n  WHERE application_status = 'APPLIED'/)
  assert.match(migration, /apply_tributary_financial_adjustment\(/)
  assert.match(migration, /DEFERRABLE INITIALLY DEFERRED/)
  assert.match(migration, /processing_status <> 'VALIDATED'/)
  assert.match(migration, /discrepancy_status <> 'NONE'/)
  assert.match(migration, /SKIPPED_HISTORICAL_EXCEL/)
  assert.match(migration, /BLOCKED_ACTIVE_PAYMENTS/)
  assert.match(migration, /v_net numeric.*v_total - v_nc \+ v_nd/)
  assert.equal(migration.includes('pg_cron'), false)
})

test('CxP-10.23E.1: identifica factura objetivo por empresa, RUT normalizado, tipo DTE, folio e identidad Bsale y garantiza idempotencia tributaria', () => {
  assert.match(migration, /source_emitter_rut text NOT NULL CHECK \(source_emitter_rut ~/)
  assert.match(migration, /tributary_financial_application_tributary_applied_idx[\s\S]*company_id,\s*source_emitter_rut,\s*source_document_type,\s*source_document_folio/)
  assert.match(migration, /a\.source_bsale_document_id = v_processing\.bsale_document_id[\s\S]*a\.source_emitter_rut = v_source_emitter_rut/)
  assert.match(migration, /d\.issuer_rut_normalized = v_source_emitter_rut[\s\S]*d\.code_sii = v_target\.document_type::text/)
  assert.match(migration, /i\.source_bsale_document_id IS NOT NULL[\s\S]*i\.source_bsale_document_id <> v_target_bsale_document_id/)
  assert.match(migration, /i\.document_type = v_target\.document_type::text/)
})

test('CxP-10.23E.1: bloquea contradicciones en cualquier evidencia válida y comparte bloqueo transaccional XML', () => {
  assert.match(migration, /PERFORM pg_advisory_xact_lock\(hashtextextended\(v_processing\.company_id::text \|\| ':' \|\| v_processing\.bsale_document_id::text, 0\)\)/)
  assert.match(migration, /p2\.processing_status IN \('VALIDATED', 'NO_REFERENCES'\)[\s\S]*p2\.discrepancy_status <> 'NONE'/)
  assert.match(migration, /r2\.discrepancy_status <> 'NONE'/)
  assert.match(migration, /r1\.reference_fingerprint = r2\.reference_fingerprint/)
})

test('CxP-10.23E.1: permite reintentos acotados sin duplicar aplicaciones ni registrar $0,01 ficticios', () => {
  assert.equal(migration.includes('0.01'), false)
  assert.match(migration, /'PENDING_TARGET_INVOICE'/)
  assert.match(migration, /attempt_count integer NOT NULL DEFAULT 1 CHECK \(attempt_count >= 1\)/)
  assert.match(migration, /v_max_attempts CONSTANT integer := 5/)
  assert.match(migration, /IF v_existing\.attempt_count >= v_max_attempts THEN/)
  assert.match(migration, /WHERE cuentas_por_pagar\.tributary_financial_adjustment_applications\.application_status = 'PENDING_TARGET_INVOICE'/)
})

test('CxP-10.23E.1: valida vigencia tributaria, cancelaciones, CodRef y registra incidencias ante cambios posteriores', () => {
  assert.match(migration, /coalesce\(v_source\.canceled, 0\) <> 0/)
  assert.match(migration, /coalesce\(v_target_doc\.canceled, 0\) <> 0/)
  assert.match(migration, /ARRAY\['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO'\]::text\[\]/)
  assert.match(migration, /'SKIPPED_NON_FINANCIAL'/)
  assert.match(migration, /IF v_target\.reference_code = '2' THEN/)
  assert.match(migration, /v_target\.reference_code NOT IN \('1', '3'\)/)
  assert.match(migration, /CREATE TABLE IF NOT EXISTS cuentas_por_pagar\.tributary_financial_application_incidents/)
  assert.match(migration, /tributary_financial_incident_after_xml_processing/)
  assert.match(migration, /tributary_financial_incident_after_bsale_update/)
})
