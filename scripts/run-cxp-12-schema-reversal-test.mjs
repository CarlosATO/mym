import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

if (process.env.CXP_SCHEMA_REVERSAL_ROLLBACK !== '1') throw new Error('Se requiere CXP_SCHEMA_REVERSAL_ROLLBACK=1')
const env = await readFile('.env.supabase.local', 'utf8')
const password = env.match(/^SUPABASE_DB_PASSWORD=(.+)$/m)?.[1].trim()
if (!password) throw new Error('Falta acceso PostgreSQL')
const url = `postgresql://postgres.oekmztbfasmildyuajji:${encodeURIComponent(password)}@aws-1-us-east-2.pooler.supabase.com:6543/postgres`
const tx = new pg.Client({ connectionString: url })
const observer = new pg.Client({ connectionString: url })
const migrations = [
  '20261209160000_cxp_tributary_xml_reference_evidence.sql',
  '20261209170000_cxp_tributary_financial_application.sql',
  '20261209180000_cxp_nc_nd_schedules_overpayments.sql',
  '20261209190000_cxp_10_24_1_sql_versioning.sql',
  '20261209200000_cxp_tributary_operational_queue.sql',
]
const signatures = [
  'cuentas_por_pagar.prepare_invoice()',
  'cuentas_por_pagar.compute_invoice_balance(cuentas_por_pagar.invoices,numeric)',
  'cuentas_por_pagar.resolve_schedulable_obligation(uuid,uuid,bigint)',
  'public.cxp_reverse_invoice_payment(uuid,uuid,text)',
]
const snapshot = `SELECT
 (SELECT coalesce(jsonb_agg(jsonb_build_array(n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),md5(pg_get_functiondef(p.oid)),pg_get_userbyid(p.proowner),p.proacl::text) ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),'[]'::jsonb)
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE (n.nspname='cuentas_por_pagar' AND p.proname IN ('prepare_invoice','compute_invoice_balance','resolve_schedulable_obligation','apply_tributary_financial_adjustment','trigger_tributary_financial_application','record_tributary_xml_post_evidence_incident','record_bsale_post_application_incident','reduce_payment_schedules_to_balance','guard_invoice_payment_balance','try_auto_recognize_invoices'))
 OR (n.nspname='public' AND p.proname IN ('cxp_reverse_invoice_payment','cxp_persist_tributary_xml_evidence','cxp_claim_tributary_xml_work','cxp_finish_tributary_xml_work','cxp_retry_tributary_pending'))) functions,
 (SELECT coalesce(jsonb_agg(jsonb_build_array(n.nspname,c.relname,t.tgname,pg_get_triggerdef(t.oid),t.tgenabled) ORDER BY n.nspname,c.relname,t.tgname),'[]'::jsonb)
 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE NOT t.tgisinternal AND ((n.nspname='cuentas_por_pagar' AND c.relname IN ('invoices','invoice_payments','tributary_xml_processing','tributary_xml_references')) OR (n.nspname='integraciones' AND c.relname='bsale_third_party_documents'))) triggers,
 (SELECT coalesce(jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.relkind::text) ORDER BY n.nspname,c.relname),'[]'::jsonb)
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='cuentas_por_pagar' AND (c.relname LIKE 'tributary_%' OR c.relname LIKE 'payment_schedule_balance_adjustments%')) objects,
 (SELECT enabled FROM cuentas_por_pagar.auto_recognition_settings WHERE company_id='d1000000-0000-0000-0000-000000000001') cxp05,
 (SELECT coalesce(jsonb_agg(version ORDER BY version),'[]'::jsonb) FROM supabase_migrations.schema_migrations WHERE version BETWEEN '20261209160000' AND '20261209200000') versions`
let baseline, failure, connected = false
try {
  await observer.connect()
  baseline = (await observer.query(snapshot)).rows[0]
  assert.equal(baseline.cxp05, true)
  assert.deepEqual(baseline.versions, [])
  assert.deepEqual(baseline.objects, [])
  await tx.connect(); connected = true
  await tx.query('BEGIN')
  await tx.query("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='60s'")
  await tx.query('CREATE TEMP TABLE cxp_rollback_before (signature text PRIMARY KEY, definition text NOT NULL, owner_name text NOT NULL, acl text) ON COMMIT DROP')
  const captured = await tx.query(`INSERT INTO pg_temp.cxp_rollback_before SELECT s.signature,pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner),p.proacl::text FROM unnest($1::text[]) s(signature) JOIN pg_proc p ON p.oid=to_regprocedure(s.signature) RETURNING signature`, [signatures])
  assert.equal(captured.rowCount, 4, 'Faltan funciones predespliegue')
  for (const name of migrations) {
    const sql = await readFile(`supabase/migrations/${name}`, 'utf8')
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql)) throw new Error(`Control transaccional inesperado: ${name}`)
    await tx.query(sql)
  }
  const disabled = await tx.query("SELECT enabled FROM cuentas_por_pagar.tributary_financial_application_settings WHERE company_id='d1000000-0000-0000-0000-000000000001'")
  assert.equal(disabled.rows[0].enabled, false)
  const rollback = await readFile('supabase/rollback/20261209200000_cxp_12_schema_rollback.sql', 'utf8')
  await tx.query('SAVEPOINT guard_enabled')
  await tx.query("UPDATE cuentas_por_pagar.tributary_financial_application_settings SET enabled=true,activation_cutoff_date='2099-01-01' WHERE company_id='d1000000-0000-0000-0000-000000000001'")
  let enabledRejected = false
  try { await tx.query(rollback) } catch (error) { enabledRejected = /NC\/ND activo o con datos/.test(error.message) }
  await tx.query('ROLLBACK TO SAVEPOINT guard_enabled')
  assert.ok(enabledRejected, 'La reversión debe rechazar NC/ND activo')
  await tx.query('SAVEPOINT guard_data')
  await tx.query("INSERT INTO cuentas_por_pagar.tributary_xml_work(company_id,bsale_document_id,source_fingerprint,status,attempts) VALUES('d1000000-0000-0000-0000-000000000001',9981234599,'synthetic','FAILED',1)")
  let rejected = false
  try { await tx.query(rollback) } catch (error) { rejected = /NC\/ND activo o con datos/.test(error.message) }
  await tx.query('ROLLBACK TO SAVEPOINT guard_data')
  assert.ok(rejected, 'La reversión debe rechazar datos tributarios')
  await tx.query(rollback)
  assert.deepEqual((await tx.query(snapshot)).rows[0], baseline, 'Reversión no restauró el estado exacto')
  console.log('Cinco migraciones revertidas: funciones, propietarios, permisos, triggers, objetos y CxP-05 coinciden')
  console.log('Guardias de desactivación y preservación de datos: OK')
} catch (error) { failure = error }
finally {
  try { if (connected) await tx.query('ROLLBACK') } catch (error) { failure ??= error }
  try { await tx.end() } catch (error) { failure ??= error }
  try {
    if (baseline) {
      assert.deepEqual((await observer.query(snapshot)).rows[0], baseline, 'Segunda conexión detectó diferencias tras ROLLBACK')
      console.log('Segunda conexión confirma estado original y CxP-05 activo')
    }
  } catch (error) { failure ??= error }
  try { await observer.end() } catch (error) { failure ??= error }
}
if (failure) throw failure
