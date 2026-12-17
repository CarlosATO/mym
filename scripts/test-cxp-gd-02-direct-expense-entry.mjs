import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const candidate = path.resolve(
        path.dirname(fileURLToPath(context.parentURL)),
        `${specifier}.ts`,
      )
      if (fs.existsSync(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context)
      }
    }
    return nextResolve(specifier, context)
  },
})

const {
  buildDirectExpenseEntrySignature,
  formatDirectExpenseAmountDisplay,
  normalizeDirectExpenseEntryStatus,
  validateDirectExpenseEntryDraft,
} = await import('../src/modules/cuentas-por-pagar/direct-expense-entry-model.ts')
const { resolveOperationIdForAttempt } = await import(
  '../src/modules/cuentas-por-pagar/financial-detail-model.ts'
)
const { buildDirectExpenseReconciliationItem } = await import(
  '../src/modules/cuentas-por-pagar/direct-expense-utils.ts'
)

const ROOT = process.cwd()
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'
const SUPPLIER_ID = '30000000-0000-0000-0000-000000000011'
const ACCOUNT_ID = '40000000-0000-0000-0000-000000000021'
const ATTACHMENT = {
  name: 'comprobante.pdf',
  size: 120000,
  type: 'application/pdf',
  lastModified: 1760000000000,
}

function baseDraft(overrides = {}) {
  return {
    status: 'PENDING',
    issueDate: '2026-12-17',
    dueDate: '',
    expenseCategory: 'ARRIENDO',
    concept: 'Arriendo bodega diciembre',
    totalAmount: '150000',
    beneficiaryName: '',
    supplierId: '',
    notes: '',
    confirmUnpaid: true,
    paymentDate: '',
    originAccountId: '',
    paymentMethod: '',
    ...overrides,
  }
}

const VALIDATE_OPTIONS = { todaySantiago: '2026-12-17' }

test('CXP-GD-02 Pendiente: exige fecha, categoría, descripción, monto y confirmación; vencimiento opcional', () => {
  const withoutDue = validateDirectExpenseEntryDraft(baseDraft(), VALIDATE_OPTIONS)
  assert.equal(withoutDue.ok, true)
  if (withoutDue.ok) {
    assert.equal(withoutDue.data.status, 'PENDING')
    assert.equal(withoutDue.data.dueDate, null)
    assert.equal(withoutDue.data.totalAmount, 150000)
    assert.equal(withoutDue.data.confirmUnpaid, true)
    assert.equal(withoutDue.data.paymentDate, null)
    assert.equal(withoutDue.data.originAccountId, null)
    assert.equal(withoutDue.data.paymentMethod, null)
    assert.equal(withoutDue.data.beneficiaryName, null)
    assert.equal(withoutDue.data.supplierId, null)
  }

  const withDue = validateDirectExpenseEntryDraft(
    baseDraft({ dueDate: '2026-12-31', beneficiaryName: '  Juan Pérez  ' }),
    VALIDATE_OPTIONS,
  )
  assert.equal(withDue.ok, true)
  if (withDue.ok) {
    assert.equal(withDue.data.dueDate, '2026-12-31')
    assert.equal(withDue.data.beneficiaryName, 'Juan Pérez')
  }

  const optionalSupplier = validateDirectExpenseEntryDraft(
    baseDraft({ supplierId: SUPPLIER_ID, notes: 'Pago programado' }),
    VALIDATE_OPTIONS,
  )
  assert.equal(optionalSupplier.ok, true)
  if (optionalSupplier.ok) {
    assert.equal(optionalSupplier.data.supplierId, SUPPLIER_ID)
    assert.equal(optionalSupplier.data.notes, 'Pago programado')
  }

  assert.equal(normalizeDirectExpenseEntryStatus('pendiente'), 'PENDING')
  assert.equal(normalizeDirectExpenseEntryStatus('PAGADO'), 'PAID')
  assert.equal(normalizeDirectExpenseEntryStatus('otro'), null)
})

test('CXP-GD-02 Pendiente: errores de confirmación, vencimiento, obligatorios y opcionales', () => {
  const noConfirm = validateDirectExpenseEntryDraft(
    baseDraft({ confirmUnpaid: false }),
    VALIDATE_OPTIONS,
  )
  assert.equal(noConfirm.ok, false)
  if (!noConfirm.ok) assert.match(noConfirm.error, /deuda pendiente de pago/)

  const badDue = validateDirectExpenseEntryDraft(
    baseDraft({ dueDate: '2026-12-16' }),
    VALIDATE_OPTIONS,
  )
  assert.equal(badDue.ok, false)
  if (!badDue.ok) assert.match(badDue.error, /vencimiento/)

  const invalidDue = validateDirectExpenseEntryDraft(
    baseDraft({ dueDate: '2026-02-31' }),
    VALIDATE_OPTIONS,
  )
  assert.equal(invalidDue.ok, false)
  if (!invalidDue.ok) assert.match(invalidDue.error, /vencimiento válido/)

  const badCases = [
    [{ concept: 'ab' }, /descripción/],
    [{ expenseCategory: 'NO_EXISTE' }, /categoría/],
    [{ issueDate: '2026-13-40' }, /fecha de gasto/],
    [{ totalAmount: '0' }, /monto en CLP/],
    [{ totalAmount: '-100' }, /monto en CLP/],
    [{ totalAmount: '100,5' }, /monto en CLP/],
    [{ beneficiaryName: 'x'.repeat(201) }, /beneficiario/],
    [{ supplierId: 'no-uuid' }, /proveedor válido/],
    [{ notes: 'x'.repeat(1001) }, /observaciones/],
    [{ status: 'OTRO' }, /Pendiente o Pagado/],
  ]
  for (const [overrides, pattern] of badCases) {
    const result = validateDirectExpenseEntryDraft(
      baseDraft(overrides),
      VALIDATE_OPTIONS,
    )
    assert.equal(result.ok, false, JSON.stringify(overrides))
    if (!result.ok) assert.match(result.error, pattern)
  }
})

test('CXP-GD-02 Pagado: exige fecha de pago, cuenta de origen y medio de pago; ignora vencimiento', () => {
  const paid = validateDirectExpenseEntryDraft(
    baseDraft({
      status: 'PAID',
      dueDate: '2026-12-31',
      confirmUnpaid: false,
      paymentDate: '2026-12-17',
      originAccountId: ACCOUNT_ID,
      paymentMethod: 'cash',
    }),
    VALIDATE_OPTIONS,
  )
  assert.equal(paid.ok, true)
  if (paid.ok) {
    assert.equal(paid.data.status, 'PAID')
    assert.equal(paid.data.dueDate, null)
    assert.equal(paid.data.confirmUnpaid, false)
    assert.equal(paid.data.paymentDate, '2026-12-17')
    assert.equal(paid.data.originAccountId, ACCOUNT_ID)
    assert.equal(paid.data.paymentMethod, 'CASH')
  }

  const badPaidCases = [
    [{ paymentDate: '' }, /fecha de pago válida/],
    [{ paymentDate: '2026-12-18' }, /no puede ser futura/],
    [{ originAccountId: '' }, /cuenta de origen/],
    [{ originAccountId: 'no-uuid' }, /cuenta de origen/],
    [{ paymentMethod: '' }, /medio de pago válido/],
    [{ paymentMethod: 'CRYPTO' }, /medio de pago válido/],
  ]
  for (const [overrides, pattern] of badPaidCases) {
    const result = validateDirectExpenseEntryDraft(
      baseDraft({
        status: 'PAID',
        paymentDate: '2026-12-17',
        originAccountId: ACCOUNT_ID,
        paymentMethod: 'TRANSFER',
        confirmUnpaid: false,
        ...overrides,
      }),
      VALIDATE_OPTIONS,
    )
    assert.equal(result.ok, false, JSON.stringify(overrides))
    if (!result.ok) assert.match(result.error, pattern)
  }
})

test('CXP-GD-02 idempotencia: misma carga reutiliza operationId; cambios de parámetros generan uno nuevo', () => {
  const pending = validateDirectExpenseEntryDraft(baseDraft(), VALIDATE_OPTIONS)
  const paid = validateDirectExpenseEntryDraft(
    baseDraft({
      status: 'PAID',
      confirmUnpaid: false,
      paymentDate: '2026-12-17',
      originAccountId: ACCOUNT_ID,
      paymentMethod: 'TRANSFER',
    }),
    VALIDATE_OPTIONS,
  )
  assert.equal(pending.ok, true)
  assert.equal(paid.ok, true)
  if (!pending.ok || !paid.ok) return

  const pendingSig = buildDirectExpenseEntrySignature(pending.data, null)
  assert.equal(
    pendingSig,
    buildDirectExpenseEntrySignature(pending.data, null),
    'La firma debe ser determinística',
  )

  const paidSig = buildDirectExpenseEntrySignature(paid.data, ATTACHMENT)
  const paidVariants = [
    { ...paid.data, status: 'PENDING' },
    { ...paid.data, issueDate: '2026-12-16' },
    { ...paid.data, expenseCategory: 'OTROS' },
    { ...paid.data, concept: 'Otro concepto' },
    { ...paid.data, totalAmount: 150001 },
    { ...paid.data, beneficiaryName: 'Otro beneficiario' },
    { ...paid.data, supplierId: SUPPLIER_ID },
    { ...paid.data, notes: 'Otra nota' },
    { ...paid.data, paymentDate: '2026-12-16' },
    { ...paid.data, originAccountId: '40000000-0000-0000-0000-000000000022' },
    { ...paid.data, paymentMethod: 'CASH' },
  ]
  for (const variant of paidVariants) {
    assert.notEqual(
      buildDirectExpenseEntrySignature(variant, ATTACHMENT),
      paidSig,
    )
  }
  assert.notEqual(
    buildDirectExpenseEntrySignature(paid.data, {
      ...ATTACHMENT,
      size: ATTACHMENT.size + 1,
    }),
    paidSig,
  )
  assert.notEqual(
    buildDirectExpenseEntrySignature(paid.data, {
      ...ATTACHMENT,
      name: 'otro.pdf',
    }),
    paidSig,
  )

  let counter = 0
  const generate = () => `op-${++counter}`
  const first = resolveOperationIdForAttempt(null, pendingSig, generate)
  const retry = resolveOperationIdForAttempt(
    first,
    buildDirectExpenseEntrySignature(pending.data, null),
    generate,
  )
  assert.equal(retry.operationId, first.operationId)
  const edited = resolveOperationIdForAttempt(
    retry,
    buildDirectExpenseEntrySignature(
      { ...pending.data, totalAmount: 150001 },
      null,
    ),
    generate,
  )
  assert.notEqual(edited.operationId, first.operationId)
  assert.equal(counter, 2)

  // Pagado usa un único operationId para gasto y pago.
  const paidFirst = resolveOperationIdForAttempt(null, paidSig, generate)
  assert.equal(paidFirst.operationId, 'op-3')
  assert.equal(
    resolveOperationIdForAttempt(
      paidFirst,
      buildDirectExpenseEntrySignature(paid.data, ATTACHMENT),
      generate,
    ).operationId,
    paidFirst.operationId,
  )
})

test('CXP-GD-02 contrato UI/action: pantalla simplificada, selector Pendiente/Pagado, sin RUT ni folio y envío único', () => {
  const form = read('src/modules/cuentas-por-pagar/service-invoice-form.tsx')
  const page = read('src/app/dashboard/cuentas-por-pagar/ingreso-servicios/page.tsx')
  const modal = read('src/modules/cuentas-por-pagar/direct-expense-modal.tsx')
  const actions = read('src/app/actions/cuentas-por-pagar.ts')

  assert.match(page, /DirectExpenseEntryForm/)
  assert.doesNotMatch(page, /getServiceSuppliers/)
  assert.doesNotMatch(page, /ServiceInvoiceForm/)
  assert.match(page, /AccessDenied/)

  assert.doesNotMatch(form, /QuickSupplierModal/)
  assert.doesNotMatch(form, /InvoicePaymentForm/)
  assert.doesNotMatch(form, /\bRUT\b/i)
  assert.doesNotMatch(form, /\bfolio\b/i)
  assert.doesNotMatch(form, /Documento de respaldo/)
  assert.doesNotMatch(form, /Número de documento/)
  assert.match(form, /Fecha <span/)
  assert.match(form, /Categoría <span/)
  assert.match(form, /Descripción <span/)
  assert.match(form, /Monto CLP <span/)
  assert.match(form, /Datos opcionales/)
  assert.match(form, /Beneficiario/)
  assert.match(form, /Proveedor/)
  assert.match(form, /Observaciones/)
  assert.match(form, /Comprobante/)
  assert.match(form, /DIRECT_EXPENSE_ENTRY_STATUS_OPTIONS/)
  assert.match(form, /Vencimiento \(opcional\)/)
  assert.match(form, /Confirmo que este gasto se registra como una deuda\s+pendiente de pago/)
  assert.match(form, /Fecha de pago <span/)
  assert.match(form, /Cuenta de origen <span/)
  assert.match(form, /Medio de pago <span/)
  assert.match(form, /getCxpPaymentOriginAccounts/)
  assert.match(form, /CXP_PAYMENT_METHOD_OPTIONS/)
  assert.match(form, /createDirectExpense\(formData\)/)
  assert.match(form, /resolveOperationIdForAttempt/)
  assert.match(form, /buildDirectExpenseEntrySignature/)
  assert.equal((form.match(/type="submit"/g) ?? []).length, 1)
  assert.match(form, /validated\.status === 'PAID'/)
  assert.match(form, /formData\.set\('totalAmount', String\(validated\.totalAmount\)\)/)
  assert.match(form, /formData\.set\('paymentMethod'/)

  assert.match(modal, /DirectExpenseEntryForm/)
  assert.doesNotMatch(modal, /QuickSupplierModal/)
  assert.doesNotMatch(modal, /InvoicePaymentForm/)
  assert.doesNotMatch(modal, /createDirectExpense/)

  const start = actions.indexOf('export async function createDirectExpense(')
  const end = actions.indexOf('export async function recognizeBsaleServiceInvoice(', start)
  assert.ok(start >= 0 && end > start)
  const actionFn = actions.slice(start, end)
  assert.match(actionFn, /validateDirectExpenseEntryDraft/)
  assert.match(actionFn, /p_document_type: 'SIN_DOCUMENTO'/)
  assert.match(actionFn, /p_document_folio: null/)
  assert.match(actionFn, /p_beneficiary_name: validated\.beneficiaryName/)
  assert.match(actionFn, /p_status: validated\.status/)
  assert.match(actionFn, /p_payment_date: validated\.paymentDate/)
  assert.match(actionFn, /p_origin_account_id: validated\.originAccountId/)
  assert.match(actionFn, /p_payment_method: validated\.paymentMethod/)
  assert.match(
    actionFn,
    /p_payment_operation_id:\s*validated\.status === 'PAID' \? operationId : null/,
  )
  assert.match(actionFn, /p_confirm_unpaid: validated\.status === 'PENDING'/)
  assert.equal(
    (actionFn.match(/db\.rpc\('cxp_create_direct_expense'/g) ?? []).length,
    1,
  )
  assert.match(actionFn, /revalidatePath\('\/dashboard\/cuentas-por-pagar'\)/)
  assert.doesNotMatch(actionFn, /cxp_create_service_invoice/)
  assert.doesNotMatch(actionFn, /cxp_register_invoice_payment/)
  assert.doesNotMatch(actionFn, /cxp_create_service_supplier/)
  assert.doesNotMatch(actionFn, /INSERT INTO adquisiciones\.suppliers/i)
})

test('CXP-GD-02 bandeja y detalle: refleja beneficiario sin proveedor y ambos modos sin duplicar deuda', () => {
  const row = {
    id: '99999999-9999-9999-9999-999999999992',
    company_id: COMPANY_ID,
    supplier_id: null,
    issuer_rut: null,
    beneficiary_name: 'Arrendador Particular',
    document_type: 'SIN_DOCUMENTO',
    document_folio: null,
    issue_date: '2026-12-17',
    due_date: null,
    total_amount: 150000,
    validation_status: 'VALIDATED',
    service_description: 'Arriendo bodega diciembre',
    expense_category: 'ARRIENDO',
    expense_notes: null,
    attachment_storage_path: null,
    validated_at: '2026-12-17T12:00:00Z',
  }
  const pending = buildDirectExpenseReconciliationItem({
    row,
    supplierName: null,
  })
  assert.equal(pending.entry.issuerRutNormalized, null)
  assert.equal(pending.entry.supplierId, null)
  assert.equal(pending.entry.bodegaSupplierName, 'Arrendador Particular')
  assert.equal(pending.entry.directExpense?.beneficiaryName, 'Arrendador Particular')
  assert.equal(
    pending.overlay.financialBalance.accreditationStatus,
    'ACCREDITED_OPEN_BALANCE',
  )
  assert.equal(pending.overlay.financialBalance.currentBalanceClp, 150000)

  const paid = buildDirectExpenseReconciliationItem({
    row,
    supplierName: null,
    paymentsHistory: {
      invoice_id: row.id,
      company_id: COMPANY_ID,
      validation_status: 'VALIDATED',
      prior_payment_status: 'NO_PRIOR_PAYMENTS',
      total_amount: 150000,
      credit_note_amount_clp: 0,
      debit_note_amount_clp: 0,
      net_payable_amount: 150000,
      initial_balance: 150000,
      prior_paid_amount: 0,
      module_paid_amount: 150000,
      total_paid_amount: 150000,
      current_balance: 0,
      payment_count: 1,
      reversed_payment_count: 0,
      reversed_amount: 0,
      is_fully_paid: true,
      can_register_payment: false,
      historical_initial_balance: null,
      historical_balance_cutoff_date: null,
      payments: [],
    },
  })
  assert.equal(paid.overlay.financialBalance.accreditationStatus, 'ACCREDITED_PAID')
  assert.equal(paid.overlay.financialBalance.isFullyPaid, true)
  assert.equal(paid.overlay.financialBalance.currentBalanceClp, 0)
  assert.equal(paid.overlay.paymentBlock.canRegisterPayment, false)

  const actions = read('src/app/actions/cuentas-por-pagar.ts')
  assert.match(actions, /beneficiary_name/)
  assert.match(actions, /raw\.supplier_id[\s\S]*?supplierNameById\.get\(raw\.supplier_id\)/)
  const detailPanel = read(
    'src/modules/cuentas-por-pagar/bsale-reconciliation-detail-panel.tsx',
  )
  assert.match(detailPanel, /requireOriginAccount=\{Boolean\(entry\.directExpense\)\}/)
  const paymentForm = read('src/modules/cuentas-por-pagar/invoice-payment-form.tsx')
  assert.match(paymentForm, /requireOriginAccount/)
  assert.match(paymentForm, /originAccountId,\n\s*paymentMethod,/)
  const paymentService = read('src/modules/cuentas-por-pagar/payment-service.ts')
  assert.match(paymentService, /rpcArgs\.p_origin_account_id = trimmedOriginAccountId/)
  assert.match(paymentService, /rpcArgs\.p_payment_method = trimmedPaymentMethod/)
})


test('CXP-GD-02 revisión visual: formato CLP exacto, título, filas compactas, selector compacto y opcionales cerrados', () => {
  assert.equal(formatDirectExpenseAmountDisplay(150000), '$ 150.000')
  assert.equal(formatDirectExpenseAmountDisplay(1234567), '$ 1.234.567')
  assert.equal(formatDirectExpenseAmountDisplay(0), '$ 0')
  assert.equal(formatDirectExpenseAmountDisplay(null), '')
  assert.equal(formatDirectExpenseAmountDisplay(undefined), '')
  assert.equal(formatDirectExpenseAmountDisplay(-1), '')
  assert.equal(formatDirectExpenseAmountDisplay(Number.NaN), '')

  const formatted = validateDirectExpenseEntryDraft(
    baseDraft({ totalAmount: '$ 150.000' }),
    VALIDATE_OPTIONS,
  )
  assert.equal(formatted.ok, true)
  if (formatted.ok) {
    assert.equal(formatted.data.totalAmount, 150000)
    assert.equal(typeof formatted.data.totalAmount, 'number')
    assert.equal(String(formatted.data.totalAmount), '150000')
  }
  const invalidFormatted = validateDirectExpenseEntryDraft(
    baseDraft({ totalAmount: '$ 150.00.0' }),
    VALIDATE_OPTIONS,
  )
  assert.equal(invalidFormatted.ok, false)

  const form = read('src/modules/cuentas-por-pagar/service-invoice-form.tsx')
  const nav = read('src/modules/cuentas-por-pagar/navigation.ts')
  assert.match(form, /<h1[^>]*>\s*Ingreso de gastos\s*<\/h1>/)
  assert.doesNotMatch(form, /Ingreso de Servicios/)
  assert.doesNotMatch(nav, /Ingreso de Servicios/)
  assert.match(nav, /Ingreso de gastos/)

  const descIndex = form.indexOf('id="cxp-gd-concept"')
  const amountIndex = form.indexOf('id="cxp-gd-amount"')
  const dateIndex = form.indexOf('id="cxp-gd-issue-date"')
  const categoryIndex = form.indexOf('id="cxp-gd-category"')
  assert.ok(descIndex >= 0 && amountIndex > descIndex)
  assert.ok(dateIndex > amountIndex && categoryIndex > dateIndex)
  assert.match(form, /sm:grid-cols-\[minmax\(0,1fr\)_160px\]/)
  assert.match(form, /sm:grid-cols-\[150px_minmax\(0,1fr\)\]/)

  assert.match(form, /<ClpAmountInput/)
  assert.match(form, /formatValue=\{formatDirectExpenseAmountDisplay\}/)
  assert.match(form, /placeholder="\$ 0"/)

  assert.match(form, /role="group"\s+aria-label="Pendiente o Pagado"/)
  assert.match(form, /aria-pressed=\{active\}/)
  assert.match(form, /onClick=\{\(\) => handleSelectStatus\(option\.value\)\}/)
  assert.doesNotMatch(form, /option\.hint\)\}/)
  assert.match(form, /\{isPaid \? \(\s*<div className="rounded-lg border border-emerald-500\/25/)
  assert.match(form, /\) : \(\s*<div className="flex flex-wrap items-center gap-x-3/)
  assert.match(form, /Vencimiento \(opcional\)/)
  assert.match(form, /Confirmo que este gasto se registra como una deuda\s+pendiente de pago/)
  assert.match(form, /Fecha de pago <span/)
  assert.match(form, /Cuenta de origen <span/)
  assert.match(form, /Medio de pago <span/)

  assert.match(form, /useState\(false\)/)
  assert.match(form, /aria-expanded=\{optionalOpen\}/)
  assert.match(form, /aria-controls="cxp-gd-optional-fields"/)
  assert.match(form, /onClick=\{\(\) => setOptionalOpen\(prev => !prev\)\}/)
  assert.match(form, /\{optionalOpen && \(/)
  assert.ok(form.indexOf('Datos opcionales') < form.lastIndexOf('id="cxp-gd-optional-fields"'))
  const optionalSection = form.slice(
    form.indexOf('id="cxp-gd-optional-fields"'),
    form.indexOf('{submitError && ('),
  )
  assert.match(optionalSection, /cxp-gd-beneficiary/)
  assert.match(optionalSection, /LocalCombobox/)
  assert.match(optionalSection, /cxp-gd-notes/)
  assert.match(optionalSection, /cxp-gd-attachment/)

  assert.match(form, /lg:grid-cols-\[minmax\(0,1fr\)_250px\]/)
  const aside = form.slice(form.indexOf('<aside'))
  assert.match(aside, />\s*Resumen\s*</)
  assert.match(aside, />\s*Concepto\s*</)
  assert.match(aside, />\s*Monto\s*</)
  assert.match(aside, /\{statusLabel\}/)
  assert.doesNotMatch(aside, /Categoría/)
  assert.doesNotMatch(aside, /Beneficiario/)
  assert.doesNotMatch(aside, /Proveedor/)
  assert.doesNotMatch(aside, /Sin impacto en Bodega/)
  assert.doesNotMatch(aside, /proveedores ficticios/)
  assert.match(form, /\{showSummaryDetails && \(/)
})

test('CXP-GD-02 revisión visual: cambio Pendiente/Pagado alterna campos y conserva envío único idempotente', () => {
  const pending = validateDirectExpenseEntryDraft(baseDraft(), VALIDATE_OPTIONS)
  const paid = validateDirectExpenseEntryDraft(
    baseDraft({
      status: 'PAID',
      dueDate: '2026-12-31',
      confirmUnpaid: false,
      paymentDate: '2026-12-17',
      originAccountId: ACCOUNT_ID,
      paymentMethod: 'TRANSFER',
    }),
    VALIDATE_OPTIONS,
  )
  assert.equal(pending.ok, true)
  assert.equal(paid.ok, true)
  if (!pending.ok || !paid.ok) return
  assert.equal(pending.data.status, 'PENDING')
  assert.equal(pending.data.dueDate, null)
  assert.equal(pending.data.paymentDate, null)
  assert.equal(pending.data.originAccountId, null)
  assert.equal(paid.data.status, 'PAID')
  assert.equal(paid.data.dueDate, null)
  assert.equal(paid.data.paymentDate, '2026-12-17')
  assert.equal(paid.data.originAccountId, ACCOUNT_ID)
  assert.equal(paid.data.paymentMethod, 'TRANSFER')
  assert.notEqual(
    buildDirectExpenseEntrySignature(pending.data, null),
    buildDirectExpenseEntrySignature(paid.data, null),
  )

  const form = read('src/modules/cuentas-por-pagar/service-invoice-form.tsx')
  const actions = read('src/app/actions/cuentas-por-pagar.ts')
  assert.equal((form.match(/createDirectExpense\(formData\)/g) ?? []).length, 1)
  assert.equal((form.match(/type="submit"/g) ?? []).length, 1)
  assert.match(form, /setStatus\(nextStatus\)/)
  assert.match(form, /setConfirmUnpaid\(false\)/)
  assert.match(form, /validated\.status === 'PAID'/)
  assert.match(form, /formData\.set\('totalAmount', String\(validated\.totalAmount\)\)/)
  assert.match(form, /formData\.set\(\s*'confirmUnpaid'/)
  assert.match(form, /formData\.set\('paymentDate'/)
  assert.match(form, /formData\.set\('originAccountId'/)
  assert.match(form, /formData\.set\('paymentMethod'/)

  const start = actions.indexOf('export async function createDirectExpense(')
  const end = actions.indexOf('export async function recognizeBsaleServiceInvoice(', start)
  const actionFn = actions.slice(start, end)
  assert.match(actionFn, /p_status: validated\.status/)
  assert.match(actionFn, /p_confirm_unpaid: validated\.status === 'PENDING'/)
  assert.match(actionFn, /p_payment_date: validated\.paymentDate/)
  assert.match(actionFn, /p_origin_account_id: validated\.originAccountId/)
  assert.match(actionFn, /p_payment_method: validated\.paymentMethod/)
  assert.equal((actionFn.match(/db\.rpc\('cxp_create_direct_expense'/g) ?? []).length, 1)
})
