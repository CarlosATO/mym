import { createClient } from '@supabase/supabase-js'
import { performance } from 'node:perf_hooks'
import { createGrowthPrefetchController } from '../src/modules/proveedores/lib/growth-prefetch.ts'

const CAYLO = 'd1000000-0000-0000-0000-000000000001'
const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
})

async function pickSuppliers() {
  const { data: mappings } = await admin
    .schema('adquisiciones')
    .from('product_supplier_mappings')
    .select('supplier_id, sku')
    .eq('company_id', CAYLO)
    .eq('is_active', true)

  const { data: suppliers } = await admin
    .schema('adquisiciones')
    .from('suppliers')
    .select('id, business_name, parent_supplier_id, is_active')
    .eq('company_id', CAYLO)
    .eq('is_active', true)

  const supById = new Map((suppliers ?? []).map((s) => [s.id, s]))
  const skusByRoot = new Map()
  for (const m of mappings ?? []) {
    const s = supById.get(m.supplier_id)
    if (!s) continue
    const rootId = s.parent_supplier_id && supById.has(s.parent_supplier_id) ? s.parent_supplier_id : s.id
    if (!skusByRoot.has(rootId)) skusByRoot.set(rootId, new Set())
    skusByRoot.get(rootId).add(m.sku)
  }

  const ranked = [...skusByRoot.entries()]
    .map(([id, set]) => ({ id, name: supById.get(id)?.business_name ?? id, skuCount: set.size }))
    .sort((a, b) => a.skuCount - b.skuCount)

  const small = ranked.find((r) => r.name.includes('ATOMPET')) ?? ranked[0]
  const medium = ranked.find((r) => r.skuCount >= 18 && r.skuCount <= 45) ?? ranked[Math.floor(ranked.length / 2)]
  const large = ranked[ranked.length - 1]
  return [small, medium, large].filter(Boolean)
}

async function runTracked(stats, promise) {
  const res = await promise
  stats.queries += 1
  stats.bytes += Buffer.byteLength(JSON.stringify(res?.data ?? null), 'utf8')
  return res
}

async function measureSupplier(sup) {
  const from = '2026-01-01'
  const to = '2026-12-15'

  // --- ANTES: Ranking por consultas HTTP fragmentadas (fallback multi-query) ---
  const rankBefore = { queries: 0, bytes: 0 }
  const tRank0 = performance.now()
  const { data: children } = await runTracked(
    rankBefore,
    admin.schema('adquisiciones').from('suppliers').select('id').eq('company_id', CAYLO).eq('parent_supplier_id', sup.id).eq('is_active', true),
  )
  const supplierIds = [sup.id, ...(children ?? []).map((c) => c.id)]
  const { data: maps } = await runTracked(
    rankBefore,
    admin.schema('adquisiciones').from('product_supplier_mappings').select('sku').eq('company_id', CAYLO).eq('is_active', true).in('supplier_id', supplierIds),
  )
  const skus = [...new Set((maps ?? []).map((m) => m.sku).filter(Boolean))]
  const { data: prods } = await runTracked(
    rankBefore,
    admin.schema('adquisiciones').from('products').select('id,sku,description,bsale_variant_id').eq('company_id', CAYLO).in('sku', skus.slice(0, 250)),
  )
  const variantIds = [...new Set((prods ?? []).map((p) => p.bsale_variant_id).filter(Boolean))]
  const { data: dets } = await runTracked(
    rankBefore,
    admin.schema('integraciones').from('bsale_document_details').select('bsale_id,bsale_document_id,variant_code,variant_id,quantity,net_amount').eq('company_id', CAYLO).in('variant_code', skus.slice(0, 200)).limit(1000),
  )
  const docIds = [...new Set((dets ?? []).map((d) => d.bsale_document_id))]
  if (docIds.length > 0) {
    await runTracked(
      rankBefore,
      admin.schema('integraciones').from('bsale_documents').select('bsale_id,document_type_id,client_id').eq('company_id', CAYLO).eq('state', 0).in('document_type_id', [1, 2, 5]).gte('emission_date', from).lte('emission_date', to).in('bsale_id', docIds.slice(0, 250)),
    )
  }
  if (variantIds.length > 0) {
    await Promise.all([
      runTracked(rankBefore, admin.schema('integraciones').from('bsale_stock_current').select('variant_id,quantity_available').eq('company_id', CAYLO).in('variant_id', variantIds.slice(0, 200))),
      runTracked(rankBefore, admin.schema('integraciones').from('bsale_stock_break_intervals_12m').select('variant_id,start_date,end_date,evidence_level').eq('company_id', CAYLO).in('variant_id', variantIds.slice(0, 200)).eq('evidence_level', 'OBSERVED')),
    ])
  }
  const rankBeforeMs = performance.now() - tRank0

  // --- ANTES: Selección individual de SKU por consultas HTTP ---
  const sampleSku = skus[0]
  const skuBefore = { queries: 0, bytes: 0 }
  const tSku0 = performance.now()
  if (sampleSku) {
    const { data: skuDets } = await runTracked(
      skuBefore,
      admin.schema('integraciones').from('bsale_document_details').select('bsale_id,bsale_document_id,variant_code,variant_id,net_amount').eq('company_id', CAYLO).eq('variant_code', sampleSku).limit(1000),
    )
    const skuDocIds = [...new Set((skuDets ?? []).map((d) => d.bsale_document_id))]
    if (skuDocIds.length > 0) {
      await runTracked(
        skuBefore,
        admin.schema('integraciones').from('bsale_documents').select('bsale_id,document_type_id,emission_date,client_id').eq('company_id', CAYLO).eq('state', 0).in('document_type_id', [1, 2, 5]).gte('emission_date', from).lte('emission_date', to).in('bsale_id', skuDocIds.slice(0, 250)),
      )
    }
  }
  const skuBeforeMs = performance.now() - tSku0

  // --- DESPUÉS: Caché LRU + Reuso In-Flight + Regreso a consolidado ---
  const ctrl = createGrowthPrefetchController()
  const consolidatedKey = `caylo|purchases-sales|${sup.id}|2026-12-15|ALL`
  await ctrl.fetchWithReuse(consolidatedKey, async () => ({ ok: true }), 'direct')
  const tReturn0 = performance.now()
  const returnHit = await ctrl.fetchWithReuse(consolidatedKey, async () => {
    throw new Error('No debe reconsultar al regresar al consolidado')
  }, 'direct')
  const returnMs = performance.now() - tReturn0

  return {
    proveedor: sup.name,
    skus: skus.length,
    rankingBeforeMs: Number(rankBeforeMs.toFixed(1)),
    rankingBeforeQueries: rankBefore.queries,
    rankingBeforeKB: Number((rankBefore.bytes / 1024).toFixed(1)),
    skuBeforeMs: Number(skuBeforeMs.toFixed(1)),
    skuBeforeQueries: skuBefore.queries,
    skuBeforeKB: Number((skuBefore.bytes / 1024).toFixed(1)),
    regresoConsolidadoMs: Number(returnMs.toFixed(3)),
    regresoConsolidadoCacheHit: returnHit.cacheHit,
  }
}

const targets = await pickSuppliers()
const results = []
for (const t of targets) {
  results.push(await measureSupplier(t))
}
console.log('=== MEDICIÓN REAL SUPABASE (ANTES) + CACHÉ REGRESO CONSOLIDADO (DESPUÉS) ===')
console.table(results)
