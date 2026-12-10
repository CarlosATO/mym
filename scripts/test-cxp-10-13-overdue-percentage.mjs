import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'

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

const { calculateOverdueDebtPercentage, formatChileanPercentage } =
  await import(
    '../src/modules/cuentas-por-pagar/bsale-reconciliation-view-model.ts'
  )

test('CxP-10.13: calcula y formatea porcentaje de deuda atrasada en formato chileno', () => {
  // Caso de referencia producción: $35.956.095 / $160.959.497 = 22,3386...% -> 22,34%
  const pct = calculateOverdueDebtPercentage(35_956_095, 160_959_497)
  assert.equal(formatChileanPercentage(pct), '22,34%')

  // Caso deuda total 0 -> 0,00%
  assert.equal(calculateOverdueDebtPercentage(0, 0), 0)
  assert.equal(
    formatChileanPercentage(calculateOverdueDebtPercentage(500_000, 0)),
    '0,00%',
  )

  // Caso 100% atrasada
  assert.equal(
    formatChileanPercentage(calculateOverdueDebtPercentage(1000, 1000)),
    '100,00%',
  )
})

test('CxP-10.13: barra de progreso roja y cálculo en cabecera de invoice-inbox.tsx', () => {
  const inboxTs = fs.readFileSync(
    path.join(process.cwd(), 'src/modules/cuentas-por-pagar/invoice-inbox.tsx'),
    'utf8',
  )
  assert.match(inboxTs, /% atrasada:/)
  assert.match(inboxTs, /role="progressbar"/)
  assert.match(inboxTs, /bg-red-600/)
  assert.match(inboxTs, /formatChileanPercentage\(pct\)/)
})
