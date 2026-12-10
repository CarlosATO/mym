import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const tsPath = path.resolve(parentDir, `${specifier}.ts`)
      if (fs.existsSync(tsPath)) {
        return { shortCircuit: true, url: pathToFileURL(tsPath).href }
      }
    }
    return nextResolve(specifier, context)
  },
})

const repoRoot = process.cwd()
const resolverUrl = pathToFileURL(
  path.join(repoRoot, 'src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'),
).href
const { buildBsaleBodegaFinancialReconciliationView } = await import(resolverUrl)

const migrationSql = fs.readFileSync(
  path.join(repoRoot, 'supabase/migrations/20261207103000_cxp_auto_recognition_obligations.sql'),
  'utf8',
)

function makeEntry(overrides = {}) {
  return {
    reconciliationKey: overrides.reconciliationKey ?? '33:761234567:100',
    category: overrides.category ?? 'EXACT_MATCH',
    bsaleDocumentId: overrides.bsaleDocumentId ?? 1001,
    codeSii: overrides.codeSii ?? '33',
    documentTypeLabel: 'Factura Electrónica',
    documentFolio: overrides.documentFolio ?? '100',
    issuerRutNormalized: overrides.issuerRutNormalized ?? '761234567',
    bsaleSupplierName: 'PROVEEDOR TEST SPA',
    bodegaSupplierName: 'PROVEEDOR TEST SPA',
    bodegaDocumentType: 'FA',
    isHistoricalPreErpReceipts: false,
    receiptCount: overrides.receiptCount ?? 1,
    receiptIds: overrides.receiptIds ?? ['r-1'],
    receptionStatus: overrides.receptionStatus ?? 'RECEIPT_MATCHED',
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    dates: {
      siiEmissionDate: '2026-12-08',
      siiExpirationDate: '2027-01-08',
      receiptDocumentDates: ['2026-12-08'],
      receiptReceivedDates: ['2026-12-08'],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
    },
    monetary: {
      siiTotalAmountClp: 100000,
      receivedGrossAmountClp: 100000,
      differenceClp: 0,
      absDifferenceClp: 0,
      status: 'EXACT_MATCH',
      ...(overrides.monetary ?? {}),
    },
  }
}

test('Contrato SQL estático: configuración segura por defecto, elegibilidad, concurrencia y recuperación de fallos', () => {
  assert.match(migrationSql, /enabled boolean NOT NULL DEFAULT false/)
  assert.match(migrationSql, /monetary_tolerance_clp numeric\(18,2\) NOT NULL DEFAULT 500/)
  assert.match(migrationSql, /btrim\(coalesce\(v_doc\.sii_status, ''\)\) IN \('\[ERM\]', '\[ACD ERM\]'\)/)
  assert.match(migrationSql, /coalesce\(v_doc\.sii_status, ''\) ~ '\(PAG\|RCD\|RFP\|RFT\)'/)
  assert.match(migrationSql, /p\.receipt_status <> 'RECEPCION_TOTAL'/)
  assert.match(migrationSql, /coalesce\(ri\.condition, ''\) <> 'CONFORME'/)
  assert.match(migrationSql, /coalesce\(ri\.quantity_rejected, 0\) > 0/)
  assert.match(migrationSql, /coalesce\(ri\.quantity_missing, 0\) > 0/)
  assert.match(migrationSql, /coalesce\(ri\.quantity_pending_after, 0\) > 0/)
  assert.match(migrationSql, /v_diff > v_settings\.monetary_tolerance_clp/)
  assert.match(migrationSql, /pg_advisory_xact_lock\(/)
  assert.match(migrationSql, /v_existing\.reopened_at IS NOT NULL/)
  assert.match(migrationSql, /FLAGGED_POST_CHANGE/)
  assert.match(migrationSql, /POST_RECOGNITION_MONETARY_CHANGE/)
  assert.match(migrationSql, /auto_recognition_capabilities/)
  assert.match(migrationSql, /resolved_at IS NULL/)
  assert.match(migrationSql, /EXCEPTION WHEN OTHERS THEN/)
  assert.match(migrationSql, /NEW\.validated_by := CASE WHEN v_is_auto_ctx THEN NULL ELSE v_actor END/)
  assert.doesNotMatch(migrationSql, /set_config\('cuentas_por_pagar\.auto_recognition_context'/)
})

test('Resolver financiero: diferencias monetarias en factura validada se advierten sin bloquear pago', () => {
  const cases = [
    { diff: 0, status: 'EXACT_MATCH', expectedBlocked: false },
    { diff: 499, status: 'AMOUNT_DIFFERENCE', expectedBlocked: false },
    { diff: 500, status: 'AMOUNT_DIFFERENCE', expectedBlocked: false },
    { diff: 501, status: 'AMOUNT_DIFFERENCE', expectedBlocked: false },
  ]

  for (const c of cases) {
    const entry = makeEntry({
      reconciliationKey: `33:761234567:${100 + c.diff}`,
      bsaleDocumentId: 100 + c.diff,
      documentFolio: String(100 + c.diff),
      monetary: {
        siiTotalAmountClp: 100000,
        receivedGrossAmountClp: 100000 - c.diff,
        differenceClp: c.diff,
        absDifferenceClp: c.diff,
        status: c.status,
      },
    })
    const view = buildBsaleBodegaFinancialReconciliationView({
      report: { entries: [entry] },
      cxpCandidates: [{ candidate_id: 'c-1', invoice_id: 'inv-1', issuer_rut: '761234567', document_type: '33', document_folio: String(100 + c.diff), purchase_type: 'GOODS' }],
      cxpSummaries: [{
        id: 'inv-1',
        issuer_rut: '761234567',
        document_type: '33',
        document_folio: String(100 + c.diff),
        validation_status: 'VALIDATED',
        issue_date: '2026-12-08',
        due_date: '2027-01-08',
        net_amount: 84034,
        tax_amount: 15966,
        total_amount: 100000,
        credit_note_amount_clp: 0,
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        discrepancy_status: c.diff === 0 ? 'NONE' : (c.diff <= 500 ? 'RESOLVED' : 'NONE'),
        validated_at: '2026-12-08T10:00:00Z',
      }],
      monetaryToleranceClp: 500,
    })

    const overlay = view.financialByKey[entry.reconciliationKey]
    assert.equal(overlay.paymentBlock.isBlocked, c.expectedBlocked, `diff=${c.diff}`)
    assert.equal(overlay.paymentBlock.canRegisterPayment, !c.expectedBlocked, `diff=${c.diff}`)
  }
})

test('Resolver financiero: cambio posterior al reconocimiento (PENDING + UNRESOLVED) bloquea nuevos pagos preservando historial', () => {
  const entry = makeEntry({
    reconciliationKey: '33:761234567:777',
    bsaleDocumentId: 777,
    documentFolio: '777',
  })
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry] },
    cxpCandidates: [{ candidate_id: 'c-777', invoice_id: 'inv-777', issuer_rut: '761234567', document_type: '33', document_folio: '777', purchase_type: 'GOODS' }],
    cxpSummaries: [{
      id: 'inv-777',
      issuer_rut: '761234567',
      document_type: '33',
      document_folio: '777',
      validation_status: 'PENDING',
      issue_date: '2026-12-08',
      due_date: '2027-01-08',
      net_amount: 84034,
      tax_amount: 15966,
      total_amount: 100000,
      credit_note_amount_clp: 0,
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      discrepancy_status: 'UNRESOLVED',
      validated_at: null,
    }],
    cxpPaymentsByInvoiceId: {
      'inv-777': {
        invoice_id: 'inv-777',
        total_amount: 100000,
        initial_balance: 100000,
        prior_paid_amount: 0,
        module_paid_amount: 25000,
        total_paid_amount: 25000,
        current_balance: 75000,
        is_fully_paid: false,
        can_register_payment: false,
        payment_count: 1,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [{ id: 'p-1', invoice_id: 'inv-777', payment_date: '2026-12-08', amount: 25000, reference: null, notes: null, is_reversed: false, reversed_at: null, reversal_reason: null, created_at: '2026-12-08T10:00:00Z' }],
      },
    },
  })

  const overlay = view.financialByKey[entry.reconciliationKey]
  assert.equal(overlay.paymentBlock.canRegisterPayment, false)
  assert.equal(overlay.paymentBlock.isBlocked, true)
  assert.equal(overlay.financialBalance.paymentsHistory.length, 1)

  const missingHistory = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry] },
    cxpCandidates: [{ candidate_id: 'c-777', invoice_id: 'inv-777', issuer_rut: '761234567', document_type: '33', document_folio: '777' }],
    cxpSummaries: [{ id: 'inv-777', issuer_rut: '761234567', document_type: '33', document_folio: '777', validation_status: 'PENDING', total_amount: 100000, prior_payment_status: 'NO_PRIOR_PAYMENTS', discrepancy_status: 'UNRESOLVED' }],
  }).financialByKey[entry.reconciliationKey]
  assert.equal(missingHistory.paymentBlock.canRegisterPayment, false, 'No asumir ausencia de pagos si falló la carga de historial')
})
