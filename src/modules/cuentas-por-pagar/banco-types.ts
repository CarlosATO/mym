export interface BankAccountSummary {
  id: string
  bank_name: string
  account_type: string
  account_number: string
  masked_account_number: string
  currency: string
  balance: number
  balance_date: string | null
  period_year: number | null
  period_month: number | null
  period_status: 'OPEN' | 'CLOSED' | null
  opening_balance: number | null
  total_credits: number | null
  total_debits: number | null
  closing_balance: number | null
  current_balance: number | null
  movement_count: number
  cash_deposits_total: number
}

export interface BankConsolidatedSummary {
  accounts_count: number
  balance: number
  total_credits: number
  total_debits: number
  movement_count: number
}

export interface BankBsaleIncomeSinTipo {
  count: number
  amount: number
}

export interface BankBsaleIncomeSummary {
  valid_count: number
  valid_amount: number
  bank_count: number
  bank_amount: number
  cash_count: number
  cash_amount: number
  unknown_count: number
  unknown_amount: number
  sin_tipo: BankBsaleIncomeSinTipo
}

export type BankConfigurationStatus = 'PENDING_CONFIGURATION' | 'READY'

export interface BankOverview {
  company_id: string
  generated_at: string
  accounts: BankAccountSummary[]
  consolidated: BankConsolidatedSummary
  bsale_income: BankBsaleIncomeSummary
  sin_tipo: BankBsaleIncomeSinTipo
  configuration_status?: BankConfigurationStatus
  configuration_message?: string | null
}

export interface BankMovementRow {
  id: string
  bank_account_id: string
  bank_name: string
  masked_account_number: string
  transaction_date: string
  operation_description: string
  document_number: string | null
  transaction_number: string | null
  credit_amount: number
  debit_amount: number
  direction: 'HABER' | 'DEBE' | 'MIXTO' | null
  balance_after: number
  review_status: string | null
  import_source_type: string | null
  is_cash_deposit: boolean
  deposit_id: string | null
}

export interface BankMovementPage {
  total: number
  limit: number
  offset: number
  rows: BankMovementRow[]
  configuration_status?: BankConfigurationStatus
  configuration_message?: string | null
}

export type BankDirectCategoryKind = 'EXPENSE' | 'INCOME'

export interface BankDirectCategory {
  kind: BankDirectCategoryKind
  code: string
  label: string
}

export interface BankDirectCategories {
  expenses: BankDirectCategory[]
  incomes: BankDirectCategory[]
}

export type BankCashPaymentSource =
  | 'ROUTE_SETTLEMENT_PAYMENT'
  | 'POST_SETTLEMENT_PAYMENT'

export interface PendingBankCashPayment {
  source_type: BankCashPaymentSource
  payment_id: string
  invoice_number: string
  customer_name: string
  customer_bsale_id: number | null
  received_at: string
  amount: number
  reference_number: string | null
  custody_user_id: string | null
  guide_number: string | null
  settlement_number: string | null
  settlement_date: string | null
  status: 'PENDING_DEPOSIT'
}

export interface RegisterBankCashDepositInput {
  paymentIds: string[]
  bankAccountId: string
  depositDate: string
  referenceNumber?: string | null
  authorizedExpenseAmount?: number
  authorizedExpenseNote?: string | null
  depositedAmount: number
  differenceNote?: string | null
  voucherStoragePath?: string | null
}

export interface BankCashDepositResult {
  deposit_id: string
  company_id: string
  bank_account_id: string
  deposit_date: string
  reference_number: string | null
  expected_amount: number
  authorized_expense_amount: number
  authorized_expense_note: string | null
  deposited_amount: number
  difference_amount: number
  difference_type: 'NONE' | 'FALTANTE' | 'SOBRANTE'
  difference_note: string | null
  status: 'ACTIVE' | 'VOIDED'
  payment_count: number
  bank_movement_id: string
  statement_period_id: string
  new_bank_balance: number
}

export interface BankReconciliationPeriod {
  id: string
  bank_account_id: string
  bank_name: string
  year: number
  month: number
  status: 'OPEN' | 'CLOSED'
  opening_balance: number
  total_credits: number
  total_debits: number
  closing_balance: number | null
  current_balance: number
  book_balance: number
  statement_balance: number
  balance_difference: number
  coverage_through: string
  first_transaction_date: string
  last_transaction_date: string
  movement_count: number
}

export interface BankReconciliationDifference {
  id: string
  bank_account_id: string
  bank_name: string
  statement_period_id: string
  period_year: number | null
  period_month: number | null
  financial_date: string
  amount_signed: number
  expected_balance: number
  reported_balance: number
  status: string
  reason_type: string | null
  counterparty: string | null
  note: string | null
  created_at: string
}

export interface BankAccountReconciliation {
  id: string
  bank_name: string
  masked_account_number: string
  currency: string
  current_balance: number
  balance_date: string | null
  periods: BankReconciliationPeriod[]
  differences: BankReconciliationDifference[]
  pending_differences_count: number
  resolved_differences_count: number
}

export interface BankReconciliationView {
  company_id: string
  generated_at: string
  accounts: BankAccountReconciliation[]
  configuration_status?: BankConfigurationStatus
  configuration_message?: string | null
}

export interface BankBsaleCashDocument {
  bsale_document_id: number
  document_type_id: number
  document_type: 'Factura' | 'Boleta'
  folio: string
  emission_date: string
  client_name: string
  total_amount: number
  is_cash: boolean
  deposit_status: 'PENDING' | 'DEPOSITED' | null
  marked_at: string | null
}

export interface BankBsaleCashDocumentsSummary {
  pending_cash_count: number
  pending_cash_total: number
}

export interface BankBsaleCashDocumentsPage {
  total: number
  limit: number
  offset: number
  documents: BankBsaleCashDocument[]
  summary: BankBsaleCashDocumentsSummary
}

export interface BankDocumentCashToggleResult {
  bsale_document_id: number
  is_cash: boolean
  deposit_status: 'PENDING' | 'DEPOSITED'
  marked_by: string | null
  marked_at: string | null
  updated_at: string | null
}

export interface BankDestinationAccount {
  id: string
  code: string
  name: string
  account_kind: string
  sort_order: number
}

export interface BankDocumentDepositDocument {
  bsale_document_id: number
  document_type: 'Factura' | 'Boleta'
  folio: string
  emission_date: string
  client_name: string
  document_amount: number
}

export interface BankDocumentDeposit {
  id: string
  company_id?: string
  origin_account_id: string
  origin_account_name: string
  deposit_date: string
  reference_number: string | null
  expected_amount: number
  authorized_expense_amount: number
  authorized_expense_note: string | null
  deposited_amount: number
  difference_amount: number
  difference_type: 'NONE' | 'FALTANTE' | 'SOBRANTE'
  difference_note: string | null
  status: 'ACTIVE' | 'VOIDED'
  voided_at: string | null
  void_reason: string | null
  created_at: string
  documents: BankDocumentDepositDocument[]
}

export interface RegisterBankDocumentDepositInput {
  originAccountId: string
  depositDate: string
  bsaleDocumentIds: number[]
  depositedAmount: number
  referenceNumber?: string | null
  authorizedExpenseAmount?: number
  authorizedExpenseNote?: string | null
  differenceNote?: string | null
}

export interface BankDocumentDepositVoidResult {
  deposit_id: string
  status: 'VOIDED'
  voided_at: string
  void_reason: string
  released_documents_count: number
  released_document_ids: number[]
}

export type BankDirectIncomeCategoryCode =
  | 'APORTE_CAPITAL'
  | 'DEVOLUCION_PROVEEDOR'
  | 'REEMBOLSO_SEGURO'
  | 'INTERES_BANCARIO'
  | 'PRESTAMO_DESEMBOLSO'
  | 'OTRO_INGRESO'

export interface BankDirectIncome {
  id: string
  company_id?: string
  origin_account_id: string
  origin_account_name: string
  income_date: string
  category_code: BankDirectIncomeCategoryCode
  category_label: string
  amount: number
  description: string
  reference_number: string | null
  status: 'ACTIVE' | 'VOIDED'
  voided_at: string | null
  voided_by?: string | null
  void_reason: string | null
  created_by?: string | null
  created_at: string
}

export interface CreateBankDirectIncomeInput {
  originAccountId: string
  incomeDate: string
  categoryCode: BankDirectIncomeCategoryCode
  amount: number
  description: string
  referenceNumber?: string | null
}

export interface BankDirectIncomeVoidResult {
  income_id: string
  status: 'VOIDED'
  voided_at: string
  void_reason: string
}

export interface BankBalanceAccount {
  origin_account_id: string
  account_name: string
  opening_configured: boolean
  opening_date: string | null
  opening_balance: number
  total_inflows: number
  total_outflows: number
  current_balance: number
}

export interface BankBalanceConsolidated {
  total_inflows: number
  total_outflows: number
  current_balance: number
}

export type BankMovementSourceType =
  | 'BSALE'
  | 'CASH_DEPOSIT'
  | 'DIRECT_INCOME'
  | 'CXP_PAYMENT'

export interface BankBalanceMovement {
  id: string
  movement_date: string
  origin_account_id: string
  account_name: string
  direction: 'IN' | 'OUT'
  source_type: BankMovementSourceType
  description: string
  reference: string | null
  amount: number
}

export interface BankBalancesAndMovements {
  generated_at: string
  accounts: BankBalanceAccount[]
  consolidated: BankBalanceConsolidated
  sin_tipo: { count: number; amount: number }
  movements: BankBalanceMovement[]
}

export interface UpsertBankOpeningBalanceInput {
  originAccountId: string
  openingDate: string
  openingBalance: number
  notes?: string | null
}

export interface BankOpeningBalanceResult {
  origin_account_id: string
  origin_account_name: string
  opening_date: string
  opening_balance: number
  notes: string | null
  updated_at: string
}
