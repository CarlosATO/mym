import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

if (process.env.CXP_REC_04B_CONFIRM !== '1') {
  throw new Error('Se requiere CXP_REC_04B_CONFIRM=1 para ejecutar la validacion')
}

const projectRef = 'oekmztbfasmildyuajji'
let connectionString = process.env.DATABASE_URL
if (!connectionString) {
  const envFile = await readFile('.env.supabase.local', 'utf8')
  const password = envFile.match(/^SUPABASE_DB_PASSWORD=(.+)$/m)?.[1].trim()
  if (!password) throw new Error('Falta DATABASE_URL y SUPABASE_DB_PASSWORD')
  connectionString = `postgresql://postgres.${projectRef}:${encodeURIComponent(password)}@aws-1-us-east-2.pooler.supabase.com:6543/postgres?sslmode=require`
}
const url = new URL(connectionString)
if (!url.username.includes(projectRef) && !url.hostname.includes(projectRef)) {
  throw new Error('DATABASE_URL no corresponde al project ref autorizado')
}
const sslMode = url.searchParams.get('sslmode')
if (!['require', 'verify-ca', 'verify-full'].includes(sslMode)) {
  throw new Error('DATABASE_URL debe declarar sslmode=require, verify-ca o verify-full')
}
const pgUrl = new URL(connectionString)
pgUrl.searchParams.delete('sslmode')
pgUrl.searchParams.delete('uselibpqcompat')

const clientOptions = {
  connectionString: pgUrl.toString(),
  ssl: { rejectUnauthorized: sslMode !== 'require' },
}
const observer = new pg.Client(clientOptions)
const migrationVersion = '20261210100000'
const fixtureIds = [
  '74000000-0000-0000-0000-000000000001',
  '74000000-0000-0000-0000-000000000002',
  '74000000-0000-0000-0000-000000000003',
  '75000000-0000-0000-0000-000000000001',
  '75000000-0000-0000-0000-000000000002',
]
const snapshotSql = `
SELECT
  (SELECT coalesce(jsonb_agg(jsonb_build_array(n.nspname, p.proname,
      pg_get_function_identity_arguments(p.oid), md5(pg_get_functiondef(p.oid)), p.proacl)
      ORDER BY n.nspname, p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'logistica'
     AND p.proname = 'search_receivable_purchase_orders') AS function_snapshot,
  CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL THEN false
       ELSE EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = $1)
  END AS migration_version_present,
  (SELECT count(*) FROM logistica.purchase_receipts WHERE id = ANY($2::uuid[])) AS receipt_fixtures,
  (SELECT count(*) FROM logistica.receipt_documents WHERE id = ANY($2::uuid[])) AS document_fixtures,
  (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.company_id), '[]'::jsonb)
     FROM cuentas_por_pagar.auto_recognition_settings s) AS cxp05_snapshot
`

let baseline
let failure
let child
try {
  await observer.connect()
  const destination = (await observer.query(`
    SELECT current_database() AS database_name,
           current_user AS database_user,
           EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl IS TRUE) AS tls
  `)).rows[0]
  assert.equal(observer.connection.stream.encrypted, true, 'El socket cliente no está usando TLS')
  console.log(`Destino verificado: mym-distribuidora-prod / ${projectRef} (${destination.database_name})`)
  baseline = (await observer.query(snapshotSql, [migrationVersion, fixtureIds])).rows[0]
  assert.equal(baseline.migration_version_present, false, 'La versión de migración ya existe en destino')
  assert.deepEqual(baseline.function_snapshot, [], 'La RPC ya existe en destino')
  assert.equal(Number(baseline.receipt_fixtures), 0, 'Los fixtures de recepción ya existen')
  assert.equal(Number(baseline.document_fixtures), 0, 'Los fixtures documentales ya existen')

  child = spawn('psql', [
    '--no-psqlrc',
    '--set=CXP_REC_04B_EXECUTOR=1',
    '--file=scripts/run-cxp-rec-04b-2-controlled-validation.sql',
    connectionString,
  ], { stdio: 'inherit', env: { ...process.env, DATABASE_URL: connectionString } })
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
  })
  assert.equal(exitCode, 0, `El ejecutor SQL terminó con código ${exitCode}`)
} catch (error) {
  failure = error
} finally {
  if (child?.exitCode === null) child.kill('SIGTERM')
  try {
    if (baseline) {
      const after = (await observer.query(snapshotSql, [migrationVersion, fixtureIds])).rows[0]
      assert.deepEqual(after, baseline, 'La segunda conexión detectó cambios tras ROLLBACK')
      console.log('Preflight y segunda conexión: función, versión, ACL, CxP-05 y fixtures sin cambios')
    }
  } catch (error) {
    failure ??= error
  }
  try { await observer.end() } catch (error) { failure ??= error }
}
if (failure) throw failure
