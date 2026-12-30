import type { BankDirectIncomeCategoryCode } from '../banco-types'

export const BANK_DIRECT_INCOME_CATEGORY_OPTIONS: Array<{
  value: BankDirectIncomeCategoryCode
  label: string
}> = [
  { value: 'APORTE_CAPITAL', label: 'Aporte de capital' },
  { value: 'DEVOLUCION_PROVEEDOR', label: 'Devolución de proveedor' },
  { value: 'REEMBOLSO_SEGURO', label: 'Reembolso de seguro' },
  { value: 'INTERES_BANCARIO', label: 'Interés bancario' },
  { value: 'PRESTAMO_DESEMBOLSO', label: 'Desembolso de préstamo' },
  { value: 'OTRO_INGRESO', label: 'Otro ingreso' },
]
