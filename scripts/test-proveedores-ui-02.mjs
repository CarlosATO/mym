import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('utilidad se controla localmente y no altera el KPI ni las bandas', async () => {
  const source = await readFile(new URL('../src/modules/proveedores/components/purchases-stock-panel.tsx', import.meta.url), 'utf8')
  assert.match(source, /\[showProfit, setShowProfit\] = useState\(false\)/)
  assert.match(source, /aria-pressed=\{showProfit\}/)
  assert.match(source, /showProfit && profitSegments\.map/)
  assert.match(source, /showProfit && m\.profitNet !== null/)
  assert.match(source, /visibleTotals\.profitNet/)
  assert.match(source, /plottedBands\.map/)
})

test('mapa precede los indicadores y conserva selección y limpieza de comuna', async () => {
  const source = await readFile(new URL('../src/modules/proveedores/components/growth-panel.tsx', import.meta.url), 'utf8')
  assert.ok(source.indexOf('<GrowthTerritoryMap') < source.indexOf('["Ventas netas", data ?'))
  assert.match(source, /minmax\(0,43fr\)_minmax\(0,57fr\)/)
  assert.ok(source.indexOf('aria-label="Indicadores comerciales"') < source.indexOf('<GrowthCommercialCards data='))
  assert.match(source, /onSelectCommune=/)
  assert.match(source, /onClick=\{\(\) => setSelection\(null\)\}/)
})
