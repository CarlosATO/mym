const CLP_NUMBER_FORMATTER = new Intl.NumberFormat('es-CL', {
  maximumFractionDigits: 0,
  minimumFractionDigits: 0,
})

function toClpInteger(value: number | string | null | undefined): number {
  const numeric = Number(value ?? 0)
  if (!Number.isFinite(numeric)) return 0
  return Math.round(numeric)
}

/** Formatea un valor CLP como $6.000.000 (o -$6.000.000 si es negativo). */
export function formatClp(value: number | string | null | undefined): string {
  const numeric = toClpInteger(value)
  if (numeric < 0) {
    return `-$${CLP_NUMBER_FORMATTER.format(Math.abs(numeric))}`
  }
  return `$${CLP_NUMBER_FORMATTER.format(numeric)}`
}

/** Variante para diferencias/movimientos: +$6.000.000, -$6.000.000 o $0. */
export function formatClpSigned(
  value: number | string | null | undefined,
  showPlus = true,
): string {
  const numeric = toClpInteger(value)
  if (numeric === 0) return '$0'
  if (numeric < 0) {
    return `-$${CLP_NUMBER_FORMATTER.format(Math.abs(numeric))}`
  }
  return `${showPlus ? '+' : ''}$${CLP_NUMBER_FORMATTER.format(numeric)}`
}

/**
 * Limpia lo escrito por el usuario y devuelve dígitos crudos, con signo
 * negativo inicial solo si allowNegative=true. Preserva "-" aislado mientras
 * el usuario está escribiendo un saldo negativo.
 */
export function sanitizeClpDigits(
  rawValue: string,
  allowNegative = false,
): string {
  const raw = String(rawValue ?? '')
  const negative = allowNegative && raw.includes('-')
  const digits = raw.replace(/\D/g, '').replace(/^0+(?=\d)/, '')
  if (!digits) return negative ? '-' : ''
  return `${negative ? '-' : ''}${digits}`
}

/** Convierte dígitos crudos (con posible "-") a texto de input con $ y miles. */
export function formatClpInput(digits: string): string {
  const raw = String(digits ?? '')
  if (!raw) return ''
  const negative = raw.startsWith('-')
  const cleanDigits = raw.replace(/\D/g, '')
  if (!cleanDigits) return negative ? '-' : ''
  const formatted = CLP_NUMBER_FORMATTER.format(Number(cleanDigits))
  return negative ? `-$${formatted}` : `$${formatted}`
}

/** Parsea un input CLP formateado (o dígitos crudos) a entero; null si vacío/inválido. */
export function parseClpInput(rawValue: string): number | null {
  const raw = String(rawValue ?? '').trim()
  if (!raw) return null
  const negative = raw.includes('-')
  const digits = raw.replace(/\D/g, '')
  if (!digits) return null
  const parsed = Number(digits)
  if (!Number.isSafeInteger(parsed)) return null
  return negative ? -parsed : parsed
}
