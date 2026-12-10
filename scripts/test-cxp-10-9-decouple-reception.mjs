import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  buildBsaleBodegaFinancialReconciliationView,
  resolveEffectiveOperableBalanceClp,
} = await import(
  '../src/modules/cuentas-por-pagar/bsale-financial-balance-resolver.ts'
)
const {
  hasRegisteredReception,
  resolveFinancialInboxGroup,
  resolveOperationalInboxTab,
  summarizeFinancialInboxGroups,
} = await import(
  '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
)
const { executeRegisterInvoicePayment } = await import(
  '../src/modules/cuentas-por-pagar/payment-service.ts'
)

function makeEntry(overrides = {}) {
  return {
    reconciliationKey: 'bsale:900164860',
    category: 'BSALE_INVOICE_WITHOUT_RECEIPT_OPERATIONAL',
    receptionStatus: 'NO_RECEIPT',
    isHistoricalPreErpReceipts: false,
    hasAdministrativeServiceReception: false,
    bsaleDocumentId: 900164860,
    bsaleSupplierId: null,
    bodegaSupplierId: null,
    supplierId: '11111111-1111-4111-8111-111111111111',
    issuerRutNormalized: '76123456K',
    codeSii: '33',
    documentFolio: '164860',
    bsaleSupplierName: 'Marben Pets',
    bodegaSupplierName: null,
    siiStatus: null,
    purchaseOrderCount: 0,
    purchaseOrderIds: [],
    purchaseOrderCorrelatives: [],
    receiptCount: 0,
    receiptIds: [],
    receipts: [],
    monetary: {
      status: 'NO_RECEIPT',
      siiTotalAmountClp: 959051,
      siiSpecificTaxAmount: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      hasSubPesoRoundingOnly: false,
    },
    dates: {
      siiEmissionDate: '2026-12-07',
      siiExpirationDate: '2026-12-22',
      receiptDocumentDates: [],
      receiptReceivedDates: [],
      hasDocumentDateMismatch: false,
      hasInconsistentReceiptDates: false,
    },
    ambiguityReason: null,
    directExpense: null,
    ...overrides,
  }
}

function buildOverlay(entry, extra = {}) {
  const view = buildBsaleBodegaFinancialReconciliationView({
    report: {
      entries: [entry],
      bodegaIncidents: [],
    },
    cxpCandidates: [],
    cxpSummaries: extra.cxpSummaries ?? [],
    cxpPaymentsByInvoiceId: extra.paymentsByInvoiceId ?? {},
    historicalPaidExcelMatches: extra.historicalExcelMatches ?? [],
    historicalPendingExcelMatches: extra.historicalPendingExcelMatches ?? [],
    thirdPartyAdjustmentLinks: [],
    paymentSchedules: extra.paymentSchedules ?? [],
  })
  return view.financialByKey[entry.reconciliationKey]
}

test('1. Factura sin recepción y sin obligación previa (caso Marben Pets 164860) es operable sin bloqueo', () => {
  const entry = makeEntry()
  const overlay = buildOverlay(entry)

  assert.equal(overlay.paymentBlock.canRegisterPayment, true)
  assert.equal(overlay.paymentBlock.isBlocked, false)
  assert.notEqual(overlay.paymentBlock.primaryReasonCode, 'NO_WAREHOUSE_RECEIPT')
  assert.ok(!overlay.paymentBlock.primaryReasonLabel.includes('Pago bloqueado'))
  assert.ok(
    overlay.paymentBlock.reasons.some(r => r.includes('sin recepción')),
  )

  assert.equal(resolveFinancialInboxGroup(overlay), 'UNCLASSIFIED')
  assert.equal(resolveOperationalInboxTab(entry, overlay), 'SII_NO_RECEIPT')

  const summary = summarizeFinancialInboxGroups([entry], {
    [entry.reconciliationKey]: overlay,
  })
  assert.equal(summary.siiNoReceiptCount, 1)
  assert.equal(summary.siiNoReceiptUnclassifiedCount, 1)
  assert.equal(summary.siiNoReceiptUnclassifiedTotalClp, 959051)
  assert.equal(summary.recognizedDebtCount, 0)
})

test('2. Factura reconocida sin recepción habilita pago y se suma en Deuda reconocida', () => {
  const entry = makeEntry()
  const overlay = buildOverlay(entry, {
    cxpSummaries: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        supplier_id: entry.supplierId,
        issuer_rut: entry.issuerRutNormalized,
        document_type: '33',
        document_folio: '164860',
        issue_date: '2026-12-07',
        due_date: '2026-12-22',
        total_amount: 959051,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-09T12:00:00Z',
        source_bsale_document_id: 900164860,
      },
    ],
  })

  assert.equal(overlay.paymentBlock.canRegisterPayment, true)
  assert.equal(overlay.paymentBlock.isBlocked, false)
  assert.equal(overlay.financialBalance.currentBalanceClp, 959051)
  assert.equal(resolveFinancialInboxGroup(overlay), 'CONFIRMED_DEBT')
  assert.equal(resolveOperationalInboxTab(entry, overlay), 'TO_PAY')

  const summary = summarizeFinancialInboxGroups([entry], {
    [entry.reconciliationKey]: overlay,
  })
  assert.equal(summary.recognizedDebtCount, 1)
  assert.equal(summary.recognizedDebtTotalClp, 959051)
  assert.equal(summary.toPayCount, 1)
  assert.equal(summary.toPayTotalClp, 959051)
  assert.equal(summary.siiNoReceiptRecognizedCount, 0)
  assert.equal(summary.siiNoReceiptRecognizedTotalClp, 0)
})

test('3. Programación total y parcial mueve a Programados sin duplicar y conserva Deuda reconocida', () => {
  const entry = makeEntry()
  const overlay = buildOverlay(entry, {
    cxpSummaries: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        supplier_id: entry.supplierId,
        issuer_rut: entry.issuerRutNormalized,
        document_type: '33',
        document_folio: '164860',
        issue_date: '2026-12-07',
        due_date: '2026-12-22',
        total_amount: 959051,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'NONE',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-09T12:00:00Z',
        source_bsale_document_id: 900164860,
      },
    ],
    paymentSchedules: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        company_id: 'd1000000-0000-0000-0000-000000000001',
        invoice_id: '22222222-2222-4222-8222-222222222222',
        bsale_document_id: 900164860,
        scheduled_payment_date: '2026-12-15',
        scheduled_amount: 400000,
        paid_amount: 0,
        status: 'ACTIVE',
      },
    ],
  })

  assert.equal(resolveOperationalInboxTab(entry, overlay), 'SCHEDULED')
  assert.equal(overlay.paymentSchedule.totalScheduledClp, 400000)
  assert.equal(overlay.paymentSchedule.availableToScheduleClp, 559051)

  const summary = summarizeFinancialInboxGroups([entry], {
    [entry.reconciliationKey]: overlay,
  })
  assert.equal(summary.scheduledCount, 1)
  assert.equal(summary.siiNoReceiptCount, 0)
  assert.equal(summary.toPayCount, 0)
  assert.equal(summary.recognizedDebtTotalClp, 959051)
  assert.equal(summary.scheduledAmountTotalClp, 400000)
  assert.equal(summary.scheduledUnscheduledTotalClp, 559051)
})

test('4 y 5. Abonos reducen saldo pendiente sin duplicar y pago completo sin recepción pasa a Pagadas', () => {
  const entry = makeEntry()
  const invSummary = {
    id: '22222222-2222-4222-8222-222222222222',
    supplier_id: entry.supplierId,
    issuer_rut: entry.issuerRutNormalized,
    document_type: '33',
    document_folio: '164860',
    issue_date: '2026-12-07',
    due_date: '2026-12-22',
    total_amount: 959051,
    credit_note_amount_clp: 0,
    debit_note_amount_clp: 0,
    validation_status: 'VALIDATED',
    discrepancy_status: 'NONE',
    prior_payment_status: 'NO_PRIOR_PAYMENTS',
    historical_initial_balance: null,
    historical_balance_cutoff_date: null,
    validated_at: '2026-12-09T12:00:00Z',
    source_bsale_document_id: 900164860,
  }

  // Abono parcial de $300.000
  const partialOverlay = buildOverlay(entry, {
    cxpSummaries: [invSummary],
    paymentsByInvoiceId: {
      [invSummary.id]: {
        module_paid_amount: 300000,
        total_paid_amount: 300000,
        current_balance: 659051,
        payment_count: 1,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            payment_date: '2026-12-09',
            amount: 300000,
            reference: 'Abono 1',
            operation_id: '55555555-5555-4555-8555-555555555555',
            created_at: '2026-12-09T12:10:00Z',
            is_reversed: false,
          },
        ],
      },
    },
  })

  assert.equal(partialOverlay.financialBalance.currentBalanceClp, 659051)
  assert.equal(resolveOperationalInboxTab(entry, partialOverlay), 'TO_PAY')
  const partialSummary = summarizeFinancialInboxGroups([entry], {
    [entry.reconciliationKey]: partialOverlay,
  })
  assert.equal(partialSummary.recognizedDebtTotalClp, 659051)
  assert.equal(partialSummary.paidCount, 0)

  // Pago completo sin recepción
  const paidOverlay = buildOverlay(entry, {
    cxpSummaries: [invSummary],
    paymentsByInvoiceId: {
      [invSummary.id]: {
        module_paid_amount: 959051,
        total_paid_amount: 959051,
        current_balance: 0,
        payment_count: 2,
        reversed_payment_count: 0,
        reversed_amount: 0,
        payments: [],
      },
    },
  })

  assert.equal(paidOverlay.financialBalance.isFullyPaid, true)
  assert.equal(paidOverlay.financialBalance.currentBalanceClp, 0)
  assert.equal(paidOverlay.paymentBlock.canRegisterPayment, false)
  assert.equal(resolveOperationalInboxTab(entry, paidOverlay), 'PAID')
  assert.equal(hasRegisteredReception(entry), false)
})

test('6 y 7. Recepción parcial y diferencias > $30.000 no bloquean operaciones', () => {
  const partialDiffEntry = makeEntry({
    reconciliationKey: 'bsale:900164861',
    bsaleDocumentId: 900164861,
    documentFolio: '164861',
    category: 'MATCHED_AMOUNT_DIFFERENCE',
    receptionStatus: 'PARTIAL',
    receiptCount: 1,
    monetary: {
      status: 'AMOUNT_DIFFERENCE',
      siiTotalAmountClp: 500000,
      siiSpecificTaxAmount: null,
      receivedGrossAmountClp: 420000,
      differenceClp: 80000,
      hasSubPesoRoundingOnly: false,
    },
  })

  const overlay = buildOverlay(partialDiffEntry)
  assert.equal(overlay.paymentBlock.canRegisterPayment, true)
  assert.equal(overlay.paymentBlock.isBlocked, false)
  assert.ok(
    overlay.paymentBlock.reasons.some(r =>
      r.includes('Diferencia monetaria entre SII y Bodega'),
    ),
  )

  const recognizedOverlay = buildOverlay(partialDiffEntry, {
    cxpSummaries: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        supplier_id: partialDiffEntry.supplierId,
        issuer_rut: partialDiffEntry.issuerRutNormalized,
        document_type: '33',
        document_folio: '164861',
        issue_date: '2026-12-07',
        due_date: '2026-12-22',
        total_amount: 500000,
        credit_note_amount_clp: 0,
        debit_note_amount_clp: 0,
        validation_status: 'VALIDATED',
        discrepancy_status: 'UNRESOLVED',
        prior_payment_status: 'NO_PRIOR_PAYMENTS',
        historical_initial_balance: null,
        historical_balance_cutoff_date: null,
        validated_at: '2026-12-09T12:00:00Z',
        source_bsale_document_id: 900164861,
      },
    ],
  })
  assert.equal(recognizedOverlay.paymentBlock.canRegisterPayment, true)
  assert.equal(resolveOperationalInboxTab(partialDiffEntry, recognizedOverlay), 'TO_PAY')
})

test('8 y 10. executeRegisterInvoicePayment soporta reconocimiento transaccional, idempotencia y rechazo de sobrepago', async () => {
  const rpcCalls = []
  const opId = '77777777-7777-4777-8777-777777777777'
  const createdInvoiceId = '88888888-8888-4888-8888-888888888888'

  const db = {
    async rpc(fnName, params) {
      rpcCalls.push({ fnName, params })
      if (params.p_amount > 959051) {
        return {
          data: null,
          error: { code: 'P0001', message: 'El monto del pago supera el saldo pendiente' },
        }
      }
      return {
        data: {
          idempotent_replay: rpcCalls.length > 1,
          payment: {
            id: '99999999-9999-4999-8999-999999999999',
            company_id: 'd1000000-0000-0000-0000-000000000001',
            invoice_id: createdInvoiceId,
            payment_date: params.p_payment_date,
            amount: params.p_amount,
            reference: params.p_reference,
            operation_id: params.p_operation_id,
            created_at: '2026-12-09T12:15:00Z',
            created_by: 'user-1',
            is_reversed: false,
            status: 'ACTIVE',
          },
          balance: {
            total_amount: 959051,
            credit_note_amount_clp: 0,
            initial_balance: 959051,
            prior_paid_amount: 0,
            module_paid_amount: params.p_amount,
            total_paid_amount: params.p_amount,
            current_balance: 959051 - params.p_amount,
            is_fully_paid: params.p_amount === 959051,
            can_register_payment: params.p_amount < 959051,
          },
        },
        error: null,
      }
    },
  }

  // Sobrepago rechazado
  const overpay = await executeRegisterInvoicePayment(db, {
    invoiceId: '',
    bsaleDocumentId: 900164860,
    paymentDate: '2026-12-09',
    amount: 1000000,
    operationId: opId,
  })
  assert.equal(overpay.ok, false)
  assert.equal(overpay.code, 'OVERPAYMENT')

  // Pago directo sin invoiceId previo: envía p_invoice_id=null y p_bsale_document_id en 1 sola RPC
  const okPay = await executeRegisterInvoicePayment(db, {
    invoiceId: '',
    bsaleDocumentId: 900164860,
    paymentDate: '2026-12-09',
    amount: 959051,
    operationId: opId,
  })
  assert.equal(okPay.ok, true)
  assert.equal(okPay.payment.invoice_id, createdInvoiceId)
  assert.equal(rpcCalls[1].fnName, 'cxp_register_invoice_payment')
  assert.equal(rpcCalls[1].params.p_invoice_id, null)
  assert.equal(rpcCalls[1].params.p_bsale_document_id, 900164860)

  // Reintento idempotente con el mismo operationId
  const replay = await executeRegisterInvoicePayment(db, {
    invoiceId: '',
    bsaleDocumentId: 900164860,
    paymentDate: '2026-12-09',
    amount: 959051,
    operationId: opId,
  })
  assert.equal(replay.ok, true)
  assert.equal(replay.idempotentReplay, true)
})

test('9. Orden de pestañas en invoice-inbox.tsx y contrato de migración SQL sin activar CxP-05', () => {
  const inboxSrc = fs.readFileSync(
    path.resolve('src/modules/cuentas-por-pagar/invoice-inbox.tsx'),
    'utf8',
  )
  const tabOrderMatch = inboxSrc.match(
    /id: 'SII_NO_RECEIPT'[\s\S]*?id: 'TO_PAY'[\s\S]*?id: 'SCHEDULED'[\s\S]*?id: 'PAID'[\s\S]*?id: 'INCIDENTS'[\s\S]*?id: 'ALL'/,
  )
  assert.ok(tabOrderMatch, 'Las 6 pestañas deben respetar el orden solicitado')

  const sql = fs.readFileSync(
    path.resolve(
      'supabase/migrations/20261209100000_cxp_decouple_reception_from_financial_ops.sql',
    ),
    'utf8',
  )
  assert.ok(sql.includes('ensure_sii_obligation_recognized'))
  assert.ok(sql.includes('resolve_schedulable_obligation'))
  assert.ok(sql.includes('cxp_register_invoice_payment'))
  assert.ok(sql.includes('cxp_register_grouped_payment'))
  assert.ok(
    !sql.includes('auto_recognition_settings') || !sql.includes('enabled = true'),
    'No debe activar CxP-05',
  )
})

test('10. Estado SII PAG no bloquea factura válida operable, pero sí se conserva bloqueo de pago histórico Excel', () => {
  const pagEntry = makeEntry({
    reconciliationKey: 'bsale:900164870',
    bsaleDocumentId: 900164870,
    documentFolio: '164870',
    siiStatus: ['PAG'],
  })
  const pagOverlay = buildOverlay(pagEntry)
  assert.equal(pagOverlay.paymentBlock.canRegisterPayment, true)
  assert.equal(pagOverlay.paymentBlock.isBlocked, false)

  const histPaidOverlay = buildOverlay(pagEntry, {
    historicalExcelMatches: [
      {
        sii_document_id: 900164870,
        sii_match_status: 'EXACT',
        sii_matches: 1,
        issuer_rut_normalized: pagEntry.issuerRutNormalized,
        document_folio: '164870',
        declared_payment_status: 'FULLY_PAID_PRIOR',
        declared_pending_balance_clp: 0,
        payment_date_basis: 'EXCEL_COLUMN_H',
        reference_payment_date: '2026-11-15',
        batch_id: 'batch-1',
        source_row: 12,
        excel_observation: null,
      },
    ],
  })
  assert.equal(histPaidOverlay.paymentBlock.canRegisterPayment, false)
  assert.equal(histPaidOverlay.financialBalance.isFullyPaid, true)
})

test('11. Monto operable descuenta NC (61) y suma ND (56) evitando mostrar saldo superior al efectivo', () => {
  const entry = makeEntry({
    reconciliationKey: 'bsale:900164871',
    bsaleDocumentId: 900164871,
    documentFolio: '164871',
    monetary: {
      status: 'NO_RECEIPT',
      siiTotalAmountClp: 300000,
      siiSpecificTaxAmount: null,
      receivedGrossAmountClp: null,
      differenceClp: null,
      hasSubPesoRoundingOnly: false,
    },
  })

  const viewWithNc = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry], bodegaIncidents: [] },
    thirdPartyAdjustmentLinks: [
      {
        id: 'adj-1',
        company_id: 'd1000000-0000-0000-0000-000000000001',
        target_bsale_document_id: 900164871,
        adjustment_bsale_document_id: 900164872,
        adjustment_code_sii: '61',
        adjustment_folio: '100',
        adjustment_emission_date: '2026-12-08',
        adjustment_amount_clp: 50000,
        allocation_amount_clp: 50000,
        evidence_status: 'VERIFIED_TAX_REFERENCE',
      },
    ],
  })
  const overlayNc = viewWithNc.financialByKey[entry.reconciliationKey]
  assert.equal(overlayNc.paymentBlock.canRegisterPayment, true)
  assert.equal(overlayNc.paymentBlock.operableBalanceClp, 250000)

  // NC por el 100% no debe quedar operable
  const viewFullNc = buildBsaleBodegaFinancialReconciliationView({
    report: { entries: [entry], bodegaIncidents: [] },
    thirdPartyAdjustmentLinks: [
      {
        id: 'adj-2',
        company_id: 'd1000000-0000-0000-0000-000000000001',
        target_bsale_document_id: 900164871,
        adjustment_bsale_document_id: 900164873,
        adjustment_code_sii: '61',
        adjustment_folio: '101',
        adjustment_emission_date: '2026-12-08',
        adjustment_amount_clp: 300000,
        allocation_amount_clp: 300000,
        evidence_status: 'VERIFIED_TAX_REFERENCE',
      },
    ],
  })
  const overlayFullNc = viewFullNc.financialByKey[entry.reconciliationKey]
  assert.equal(overlayFullNc.paymentBlock.canRegisterPayment, false)
  assert.equal(overlayFullNc.paymentBlock.operableBalanceClp, 0)
})

test('12. CxP-10.9C: resolveEffectiveOperableBalanceClp unifica elegibilidad de detalle y tabla, y modal de programación fuera de sección colapsable', () => {
  const marbenEntry = makeEntry()
  const marbenOverlay = buildOverlay(marbenEntry)
  assert.equal(resolveEffectiveOperableBalanceClp(marbenOverlay), 959051)

  const panelSrc = fs.readFileSync(
    path.resolve('src/modules/cuentas-por-pagar/bsale-reconciliation-detail-panel.tsx'),
    'utf8',
  )
  const collapsibleStart = panelSrc.indexOf('title="Programaciones"')
  const collapsibleEnd = panelSrc.indexOf('</CollapsibleDetailSection>', collapsibleStart)
  const modalIdx = panelSrc.indexOf('<ObligationScheduleModal')
  assert.ok(modalIdx > collapsibleEnd, 'ObligationScheduleModal debe renderizarse fuera de CollapsibleDetailSection')
})
