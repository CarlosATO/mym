import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const migrationSql = fs.readFileSync(
  path.join(
    process.cwd(),
    'supabase/migrations/20261209150000_cxp_auto_recognition_bsale_accepted_or_erp_received.sql',
  ),
  'utf8',
)

// 1. Estados tributarios documentados por Bsale (ACD, ERM, PAG) y bloqueo RFX; sin ARP
assert.match(
  migrationSql,
  /v_is_bsale_accepted := NOT v_has_sii_claim AND \(v_sii_tokens && ARRAY\['ACD', 'ERM', 'PAG'\]::text\[\]\)/,
  'Must check ACD, ERM, PAG without SII claim for Bsale acceptance',
)
assert.match(
  migrationSql,
  /ARRAY\['RCD', 'RFP', 'RFT', 'RFX', 'ANU', 'REC', 'RECHAZADO', 'ANULADO'\]/,
  'Must include RFX in blocking SII claims',
)
assert.doesNotMatch(
  migrationSql,
  /'ARP'/,
  'Must NOT use undocumented ARP status',
)
assert.doesNotMatch(
  migrationSql,
  /v_has_sii_claim\s*:=\s*\(v_sii_tokens\s*&&\s*ARRAY\[[^\]]*'PAG'/,
  'PAG must NOT block auto-recognition or be treated as effective payment',
)

// 2. Recepción completada en ERP aunque esté pendiente en Bsale
assert.match(
  migrationSql,
  /IF NOT \(v_is_bsale_accepted OR v_has_erp_completed_receipt\) THEN/,
  'Must require either Bsale tributary evidence OR completed ERP receipt',
)

// 3. No sobreescribir facturas ya reconocidas manualmente / con pagos / programaciones
assert.match(
  migrationSql,
  /v_existing\.validation_status <> 'PENDING'/,
  'Must not overwrite manually recognized/validated invoices',
)
assert.match(
  migrationSql,
  /invoice_payment_schedules/,
  'Must guard invoices with existing payment schedules',
)

// 4. Corte histórico y permisos
assert.match(
  migrationSql,
  /v_doc\.emission_date <= v_settings\.activation_cutoff_date/,
  'Must respect activation_cutoff_date',
)
assert.match(
  migrationSql,
  /GRANT EXECUTE ON FUNCTION cuentas_por_pagar\.try_auto_recognize_invoices\(uuid, bigint\[\], uuid, text\) TO service_role/,
  'Must keep execution restricted to service_role',
)

console.log('test-cxp-10-18-auto-recognition: all assertions passed')
