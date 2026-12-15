import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('growth-territory integra las 4 RPCs especializadas desactivadas por defecto (opt-in)', async () => {
  const actionSource = await readFile(
    new URL('../src/app/actions/proveedores/growth-territory.ts', import.meta.url),
    'utf8',
  )

  assert.ok(actionSource.includes('admin.schema("public").rpc("proveedores_growth_customer_v1"'))
  assert.ok(actionSource.includes('admin.schema("public").rpc("proveedores_growth_comparison_v1"'))
  assert.ok(actionSource.includes('admin.schema("public").rpc("proveedores_growth_commune_analysis_v1"'))
  assert.ok(actionSource.includes('admin.schema("public").rpc("proveedores_growth_overview_v1"'))

  // Desactivada por defecto hasta aplicar y verificar la migración
  assert.ok(actionSource.includes('process.env.PROVEEDORES_GROWTH_SQL === "1"'))

  // Permisos comerciales y de proveedores intactos
  assert.ok(actionSource.includes('adquisiciones.suppliers.view'))
  assert.ok(actionSource.includes('module.analisis-comercial.view'))
  assert.ok(actionSource.includes('module.comercial.view'))
})

test('migración SQL y pre-migración de índices concurrentes cumplen seguridad y no bloqueo', async () => {
  const sql = await readFile(
    new URL('../supabase/migrations/20261215100000_proveedores_growth_specialized_v1.sql', import.meta.url),
    'utf8',
  )
  const idxSql = await readFile(
    new URL('../scripts/pre-migration-proveedores-growth-indexes.sql', import.meta.url),
    'utf8',
  )

  // La migración transaccional no debe ejecutar CREATE INDEX bloqueante sobre tablas compartidas
  assert.equal(sql.includes('CREATE INDEX'), false)
  assert.ok(idxSql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bsale_detail_variant_id'))
  assert.ok(idxSql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bsale_docs_company_client_active'))
  assert.ok(idxSql.includes("SET lock_timeout = '3s'"))

  for (const fn of [
    'proveedores_norm_key',
    'proveedores_canonical_rut',
    'proveedores_classify_commune',
    'proveedores_growth_overview_v1',
    'proveedores_growth_commune_analysis_v1',
    'proveedores_growth_comparison_v1',
    'proveedores_growth_customer_v1',
  ]) {
    assert.ok(sql.includes(`CREATE OR REPLACE FUNCTION public.${fn}`), `Falta función ${fn}`)
    assert.ok(
      sql.includes(`REVOKE ALL ON FUNCTION public.${fn}`) &&
        sql.includes(`GRANT EXECUTE ON FUNCTION public.${fn}`),
      `Faltan permisos estrictos en ${fn}`,
    )
  }
})
