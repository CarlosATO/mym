import test from 'node:test'
import assert from 'node:assert/strict'
import { createGrowthPerf } from '../src/modules/proveedores/lib/growth-perf.ts'

test('instrumentación cuenta páginas y no registra contenido de clientes', async () => {
  const perf = createGrowthPerf(true, 'overview')
  const source = [{ name: 'DATOS-SENSIBLES' }, { name: 'OTRO' }]
  const rows = await perf.fetchAll({ range: (from, to) => Promise.resolve({ data: source.slice(from, to + 1), error: null }) }, 2)
  assert.deepEqual(rows, source)
  let line = ''
  const original = console.info
  try { console.info = (...args) => { line = args.join(' ') }; perf.finish() } finally { console.info = original }
  assert.equal(line.includes('DATOS-SENSIBLES'), false)
  const metrics = JSON.parse(line.slice(line.indexOf('{')))
  assert.equal(metrics.batches, 1)
  assert.equal(metrics.pages, 2)
  assert.equal(metrics.measuredCallsIncludingAuth, 2)
  assert.equal(metrics.rows, 2)
  assert.ok(metrics.estimatedPageJsonBytes > 0)
})
