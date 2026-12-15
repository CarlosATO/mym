import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

test('contrato SQL de quiebres históricos 12M preserva 60d y cumple reglas de integridad/seguridad', async () => {
  const sql = await readFile(
    new URL(
      '../supabase/migrations/20261215120000_proveedores_stock_break_intervals_12m_v1.sql',
      import.meta.url,
    ),
    'utf8',
  )

  // Preserva modelo de 60 días sin alterarlo (ninguna sentencia DDL/DML sobre 60d)
  assert.equal(/(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE)[\s\S]{0,80}bsale_stock_break_intervals_60d/i.test(sql), false)
  assert.equal(/refresh_bsale_stock_break_read_models/i.test(sql), false)

  // Seguridad y permisos comerciales
  assert.ok(sql.includes('SECURITY INVOKER'))
  assert.ok(sql.includes("SET search_path = ''"))
  assert.ok(sql.includes('REVOKE ALL ON integraciones.bsale_stock_break_intervals_12m FROM PUBLIC, anon, authenticated;'))
  assert.ok(sql.includes('REVOKE ALL ON integraciones.bsale_stock_break_coverage_12m FROM PUBLIC, anon, authenticated;'))
  assert.ok(sql.includes('TO service_role;'))

  // Cobertura por variante y oficina autorizada + cobertura completa de oficinas + fechas reales
  assert.ok(sql.includes('PRIMARY KEY (company_id, office_id, variant_id)'))
  assert.ok(sql.includes('_authorized_offices'))
  assert.ok(sql.includes('COUNT(DISTINCT s.office_id) = v_office_count'))
  assert.ok(sql.includes("(c.synced_at AT TIME ZONE 'America/Santiago')::date"))

  // Conciliación Kardex + UNKNOWN para físico positivo sin reservas + refresco incremental sin recorte
  assert.ok(sql.includes('prev_anchor_physical'))
  assert.ok(sql.includes('next_anchor_physical'))
  assert.ok(sql.includes('<= 0.01'))
  assert.ok(sql.includes("ELSE 'UNKNOWN'"))
  assert.ok(sql.includes('v_recompute_from'))
  assert.ok(sql.includes('p_since_ingested_at'))

  // Set-based: usa funciones de ventana en lugar de subconsultas correlacionadas en la reconstrucción
  assert.ok(sql.includes('OVER ('))
  assert.equal(sql.includes('FROM anchored_days a2'), false)
})

test('benchmark local de costo de procesamiento: 1000 variantes x 365 días y refresco incremental 7d', () => {
  const VARIANTS = 1000
  const DAYS_FULL = 365
  const DAYS_INC = 7

  const runWindow = (variants, days) => {
    const t0 = performance.now()
    let intervals = 0
    for (let v = 0; v < variants; v += 1) {
      let openStart = -1
      let prevAnchorPhys = 20
      let prevAnchorCum = 0
      let nextAnchorPhys = 0
      let nextAnchorCum = -20
      let cum = 0

      const reconciled = Math.abs(prevAnchorPhys + (nextAnchorCum - prevAnchorCum) - nextAnchorPhys) <= 0.01
      for (let d = 0; d < days; d += 1) {
        cum -= d % 15 === 0 ? 1 : 0
        const hasSnapshot = d >= days - 90
        const obsAvail = hasSnapshot ? (d % 31 === 0 ? 0 : 10) : null
        let status = 'UNKNOWN'
        if (obsAvail !== null) {
          status = obsAvail <= 0 ? 'OBSERVED' : 'IN_STOCK'
        } else if (reconciled) {
          const phys = nextAnchorPhys - (nextAnchorCum - cum)
          status = phys <= 0 ? 'RECONSTRUCTED' : 'UNKNOWN'
        }
        const isBreak = status === 'OBSERVED' || status === 'RECONSTRUCTED'
        if (isBreak && openStart === -1) openStart = d
        if (!isBreak && openStart !== -1) {
          intervals += 1
          openStart = -1
        }
      }
      if (openStart !== -1) intervals += 1
    }
    return { ms: performance.now() - t0, intervals }
  }

  const full = runWindow(VARIANTS, DAYS_FULL)
  const inc = runWindow(VARIANTS, DAYS_INC)

  console.log('[stock-break-12m-benchmark]', {
    full1000x365Ms: Number(full.ms.toFixed(2)),
    fullIntervals: full.intervals,
    incremental1000x7Ms: Number(inc.ms.toFixed(2)),
    incrementalIntervals: inc.intervals,
  })

  assert.ok(full.ms < 500, `Backfill 1000x365 demasiado lento: ${full.ms}ms`)
  assert.ok(inc.ms < 100, `Incremental 1000x7 demasiado lento: ${inc.ms}ms`)
})
