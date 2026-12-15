/**
 * Backfill histórico acotado, idempotente e incremental para integraciones.bsale_stock_break_intervals_12m.
 * No consulta Bsale. Por defecto corre en modo dry-run; requiere --execute para invocar la RPC.
 *
 * Uso:
 *   node scripts/backfill-proveedores-stock-break-12m.mjs --company-id=<uuid> --from=2026-01-05 --to=2026-12-15 [--chunk-days=30] [--execute]
 */
import { createClient } from '@supabase/supabase-js'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseArgs(argv) {
  const args = new Map()
  let execute = false
  for (const token of argv) {
    if (token === '--execute') {
      execute = true
    } else if (token.startsWith('--')) {
      const [key, value = ''] = token.slice(2).split('=')
      args.set(key, value)
    }
  }
  return {
    companyId: args.get('company-id') ?? '',
    from: args.get('from') ?? '',
    to: args.get('to') ?? '',
    chunkDays: Math.max(1, Math.min(90, Number(args.get('chunk-days') ?? 30) || 30)),
    officeIds: (args.get('office-ids') ?? '1')
      .split(',')
      .map((n) => Number(n.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
    execute,
  }
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function diffDays(from, to) {
  return Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86_400_000)
}

export function buildDateChunks(from, to, chunkDays) {
  const chunks = []
  let cursor = from
  while (cursor <= to) {
    const candidateEnd = addDays(cursor, chunkDays - 1)
    const end = candidateEnd < to ? candidateEnd : to
    chunks.push({ from: cursor, to: end })
    cursor = addDays(end, 1)
  }
  return chunks
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!UUID_RE.test(opts.companyId) || !ISO_DATE.test(opts.from) || !ISO_DATE.test(opts.to) || opts.from > opts.to) {
    console.error('Parámetros inválidos. Requiere --company-id=<uuid> --from=YYYY-MM-DD --to=YYYY-MM-DD')
    process.exit(1)
  }
  if (diffDays(opts.from, opts.to) > 365) {
    console.error('Ventana máxima permitida: 365 días.')
    process.exit(1)
  }
  if (opts.officeIds.length === 0) {
    console.error('Debe indicar al menos una oficina válida en --office-ids.')
    process.exit(1)
  }

  const chunks = buildDateChunks(opts.from, opts.to, opts.chunkDays)
  console.log(JSON.stringify({ mode: opts.execute ? 'EXECUTE' : 'DRY_RUN', ...opts, chunksCount: chunks.length, chunks }, null, 2))

  if (!opts.execute) {
    console.log('Modo dry-run: no se invocó Supabase. Agregue --execute para ejecutar el backfill incremental.')
    return
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !serviceRoleKey) {
    console.error('Faltan NEXT_PUBLIC_SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY.')
    process.exit(1)
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  for (const chunk of chunks) {
    const startedAt = Date.now()
    const { data, error } = await admin.schema('public').rpc('proveedores_refresh_stock_break_intervals_12m_v1', {
      p_company_id: opts.companyId,
      p_from: chunk.from,
      p_to: chunk.to,
      p_office_ids: opts.officeIds,
      p_since_ingested_at: null,
      p_enable_reconstruction: false,
    })
    if (error) {
      console.error(`Error en chunk ${chunk.from}..${chunk.to}:`, error.message)
      process.exit(1)
    }
    console.log(JSON.stringify({ chunk, durationMs: Date.now() - startedAt, result: data }))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
