import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

if (process.env.CXP_12_3_CONFIRM_ROLLBACK !== '1') throw new Error('Se requiere CXP_12_3_CONFIRM_ROLLBACK=1')
const env = await readFile('.env.supabase.local', 'utf8')
const password = env.match(/^SUPABASE_DB_PASSWORD=(.+)$/m)?.[1].trim()
if (!password) throw new Error('Falta acceso PostgreSQL de validación')
const connectionString = `postgresql://postgres.oekmztbfasmildyuajji:${encodeURIComponent(password)}@aws-1-us-east-2.pooler.supabase.com:6543/postgres`
const transaction = new pg.Client({ connectionString })
const observer = new pg.Client({ connectionString })
const migrations = [
  '20261209160000_cxp_tributary_xml_reference_evidence.sql',
  '20261209170000_cxp_tributary_financial_application.sql',
  '20261209180000_cxp_nc_nd_schedules_overpayments.sql',
  '20261209190000_cxp_10_24_1_sql_versioning.sql',
  '20261209200000_cxp_tributary_operational_queue.sql',
]
const snapshotSql = `SELECT
  (SELECT coalesce(jsonb_agg(jsonb_build_array(n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),md5(pg_get_functiondef(p.oid))) ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)), '[]'::jsonb)
   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE (n.nspname='cuentas_por_pagar' AND p.proname IN ('prepare_invoice','compute_invoice_balance','resolve_schedulable_obligation','apply_tributary_financial_adjustment','trigger_tributary_financial_application','record_tributary_xml_post_evidence_incident','record_bsale_post_application_incident','reduce_payment_schedules_to_balance','guard_invoice_payment_balance'))
      OR (n.nspname='public' AND p.proname IN ('cxp_reverse_invoice_payment','cxp_persist_tributary_xml_evidence','cxp_claim_tributary_xml_work','cxp_finish_tributary_xml_work','cxp_retry_tributary_pending'))) AS functions,
  (SELECT coalesce(jsonb_agg(jsonb_build_array(t.tgname,md5(pg_get_triggerdef(t.oid))) ORDER BY t.tgname),'[]'::jsonb) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname IN ('tributary_financial_application_after_reference','tributary_financial_incident_after_xml_processing','tributary_financial_incident_after_bsale_update','invoice_payments_guard_balance')) AS triggers,
  (SELECT coalesce(jsonb_agg(c.relname ORDER BY c.relname),'[]'::jsonb) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='cuentas_por_pagar' AND c.relname IN ('tributary_xml_processing','tributary_xml_references','tributary_financial_application_settings','tributary_financial_adjustment_applications','tributary_financial_application_incidents','tributary_adjustment_capabilities','payment_schedule_balance_adjustments','tributary_xml_work')) AS objects,
  (SELECT enabled FROM cuentas_por_pagar.auto_recognition_settings WHERE company_id='d1000000-0000-0000-0000-000000000001') AS cxp05,
  (SELECT count(*) FROM integraciones.bsale_third_party_documents WHERE bsale_document_id BETWEEN 9981234501 AND 9981234599) AS fixtures,
  (SELECT count(*) FROM cuentas_por_pagar.invoices WHERE company_id='d1000000-0000-0000-0000-000000000001' AND document_folio='9981234510') AS fixture_invoices`
let baseline
let failure
try {
  await observer.connect()
  baseline = (await observer.query(snapshotSql)).rows[0]
  assert.equal(baseline.cxp05, true, 'CxP-05 debe estar activo antes de la prueba')
  assert.equal(Number(baseline.fixtures), 0, 'IDs sintéticos ya existen')
  assert.equal(Number(baseline.fixture_invoices), 0, 'Factura sintética ya existe')
  assert.equal(baseline.objects.length, 0, 'Los objetos pendientes no deben existir antes de la prueba')
  await transaction.connect()
  await transaction.query('BEGIN')
  await transaction.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '30s'; SET LOCAL idle_in_transaction_session_timeout = '60s'")
  for (const file of migrations) {
    const sql = await readFile(`supabase/migrations/${file}`, 'utf8')
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql)) throw new Error(`Control transaccional inesperado en ${file}`)
    await transaction.query(sql)
    console.log(`Migración temporal OK: ${file}`)
  }
  for (const role of ['anon', 'authenticated']) {
    await transaction.query('SAVEPOINT permission_test')
    await transaction.query(`SET LOCAL ROLE ${role}`)
    let denied = false
    try { await transaction.query("SELECT public.cxp_claim_tributary_xml_work('d1000000-0000-0000-0000-000000000001',0)") } catch (error) { denied = error.code === '42501' }
    await transaction.query('ROLLBACK TO SAVEPOINT permission_test')
    assert.ok(denied, `${role} no fue rechazado por PostgreSQL`)
  }
  await transaction.query('SAVEPOINT permission_test')
  await transaction.query('SET LOCAL ROLE service_role')
  const authorized = await transaction.query("SELECT public.cxp_claim_tributary_xml_work('d1000000-0000-0000-0000-000000000001',0) AS result")
  assert.deepEqual(authorized.rows[0].result, [])
  await transaction.query('ROLLBACK TO SAVEPOINT permission_test')
  await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended('cxp-12-3-fixture-only',0))")
  const lock = await observer.query("SELECT pg_try_advisory_xact_lock(hashtextextended('cxp-12-3-fixture-only',0)) AS acquired")
  assert.equal(lock.rows[0].acquired, false, 'Exclusión advisory no verificada')
  console.log('Permisos efectivos y exclusión advisory sintética: OK')
  const fixture = await readFile('scripts/test-cxp-12-3-fixtures.sql', 'utf8')
  await transaction.query(fixture)
  await transaction.query('SET CONSTRAINTS ALL IMMEDIATE')
  const postTriggers = await transaction.query("SELECT credit_note_amount_clp::numeric, debit_note_amount_clp::numeric FROM cuentas_por_pagar.invoices WHERE company_id='d1000000-0000-0000-0000-000000000001' AND document_folio='9981234510'")
  assert.equal(Number(postTriggers.rows[0]?.credit_note_amount_clp), 100000)
  assert.equal(Number(postTriggers.rows[0]?.debit_note_amount_clp), 50000)
  console.log('Fixtures SQL y permisos: OK')
} catch (error) {
  failure = error
} finally {
  try { if (transaction._connected) await transaction.query('ROLLBACK') } catch (error) { failure ??= error }
  try { await transaction.end() } catch (error) { failure ??= error }
  try {
    if (baseline) {
      const after = (await observer.query(snapshotSql)).rows[0]
      assert.deepEqual(after, baseline, 'La segunda conexión detectó cambios tras ROLLBACK')
      console.log('Segunda conexión: objetos, funciones, CxP-05 y fixtures restaurados')
    }
  } catch (error) { failure ??= error }
  try { await observer.end() } catch (error) { failure ??= error }
}
if (failure) throw failure
