import { createClient } from '@supabase/supabase-js'

const CAYLO_COMPANY_ID = 'd1000000-0000-0000-0000-000000000001'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !serviceRoleKey) {
  console.error('Faltan NEXT_PUBLIC_SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en .env.local')
  process.exit(1)
}

const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
})

const integ = (table) => admin.schema('integraciones').from(table)
const adq = (table) => admin.schema('adquisiciones').from(table)

async function getTableBounds(table, dateCol) {
  const [{ count, error: countErr }, { data: minRow, error: minErr }, { data: maxRow, error: maxErr }] =
    await Promise.all([
      integ(table).select(dateCol, { count: 'exact', head: true }).eq('company_id', CAYLO_COMPANY_ID),
      integ(table).select(dateCol).eq('company_id', CAYLO_COMPANY_ID).order(dateCol, { ascending: true }).limit(1),
      integ(table).select(dateCol).eq('company_id', CAYLO_COMPANY_ID).order(dateCol, { ascending: false }).limit(1),
    ])

  if (countErr || minErr || maxErr) {
    return { error: (countErr || minErr || maxErr)?.message ?? 'Error desconocido' }
  }
  return {
    count: count ?? 0,
    minDate: minRow?.[0]?.[dateCol] ?? null,
    maxDate: maxRow?.[0]?.[dateCol] ?? null,
  }
}

async function main() {
  console.log('=== DIAGNÓSTICO SOLO LECTURA — FUENTES HISTÓRICAS DE STOCK (CAYLO) ===')

  const [kardexBounds, snapshotBounds, currentBounds, intervals60dBounds] = await Promise.all([
    getTableBounds('bsale_stock_kardex_events', 'event_date'),
    getTableBounds('bsale_stock_daily_snapshots', 'snapshot_date'),
    getTableBounds('bsale_stock_current', 'synced_at'),
    getTableBounds('bsale_stock_break_intervals_60d', 'start_date'),
  ])

  console.log('\n1. Cobertura temporal y volumen:')
  console.log('  - bsale_stock_kardex_events:', kardexBounds)
  console.log('  - bsale_stock_daily_snapshots:', snapshotBounds)
  console.log('  - bsale_stock_current:', currentBounds)
  console.log('  - bsale_stock_break_intervals_60d:', intervals60dBounds)

  // Tipos de eventos en Kardex
  const sourceTypes = ['RECEPTION', 'CONSUMPTION', 'SHIPPING', 'RETURN']
  const typeCounts = {}
  for (const st of sourceTypes) {
    const { count } = await integ('bsale_stock_kardex_events')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('source_type', st)
    typeCounts[st] = count ?? 0
  }
  console.log('\n2. Movimientos en bsale_stock_kardex_events por source_type:', typeCounts)

  // Oficinas distintas en stock_current, snapshots y kardex (muestra)
  const [{ data: currentOffices }, { data: snapDates }] = await Promise.all([
    integ('bsale_stock_current')
      .select('office_id, variant_id')
      .eq('company_id', CAYLO_COMPANY_ID)
      .limit(5000),
    integ('bsale_stock_daily_snapshots')
      .select('snapshot_date, office_id')
      .eq('company_id', CAYLO_COMPANY_ID)
      .order('snapshot_date', { ascending: false })
      .limit(5000),
  ])

  const officesCurrent = new Set((currentOffices ?? []).map((r) => r.office_id))
  const variantsCurrent = new Set((currentOffices ?? []).map((r) => r.variant_id))
  const distinctSnapDates = new Set((snapDates ?? []).map((r) => r.snapshot_date))
  const officesSnap = new Set((snapDates ?? []).map((r) => r.office_id))

  console.log('\n3. Cobertura por oficina y variante (hasta 5000 filas):')
  console.log('  - bsale_stock_current -> oficinas:', [...officesCurrent], 'variantes distintas:', variantsCurrent.size)
  console.log('  - bsale_stock_daily_snapshots -> oficinas:', [...officesSnap], 'fechas distintas en muestra:', distinctSnapDates.size, 'últimas 5:', [...distinctSnapDates].slice(0, 5))

  // Prueba de conciliación con ATOMPET (incluyendo pseudoproveedores hijos activos)
  const { data: atompet } = await adq('suppliers')
    .select('id, business_name')
    .eq('company_id', CAYLO_COMPANY_ID)
    .ilike('business_name', '%ATOMPET%')
    .limit(1)
    .maybeSingle()

  if (atompet) {
    const { data: children } = await adq('suppliers')
      .select('id')
      .eq('company_id', CAYLO_COMPANY_ID)
      .eq('parent_supplier_id', atompet.id)
      .eq('is_active', true)
    const supplierIds = [atompet.id, ...(children ?? []).map((c) => c.id)]

    const { data: mappings } = await adq('product_supplier_mappings')
      .select('sku')
      .eq('company_id', CAYLO_COMPANY_ID)
      .in('supplier_id', supplierIds)
      .eq('is_active', true)

    const skus = [...new Set((mappings ?? []).map((m) => m.sku).filter(Boolean))]
    const { data: products } = await adq('products')
      .select('sku, bsale_variant_id')
      .eq('company_id', CAYLO_COMPANY_ID)
      .in('sku', skus.slice(0, 200))

    const variantIds = [...new Set((products ?? []).map((p) => p.bsale_variant_id).filter(Boolean))]
    const sampleVariants = variantIds.slice(0, 15)

    const [{ data: curRows }, { data: kdxRows }, { data: snapRows }] = await Promise.all([
      integ('bsale_stock_current')
        .select('variant_id, office_id, quantity, quantity_reserved, quantity_available')
        .eq('company_id', CAYLO_COMPANY_ID)
        .in('variant_id', sampleVariants),
      integ('bsale_stock_kardex_events')
        .select('variant_id, office_id, event_date, source_type, quantity_delta, variant_stock_after')
        .eq('company_id', CAYLO_COMPANY_ID)
        .in('variant_id', sampleVariants)
        .order('event_date', { ascending: false })
        .limit(100),
      integ('bsale_stock_daily_snapshots')
        .select('variant_id, office_id, snapshot_date, quantity, quantity_available')
        .eq('company_id', CAYLO_COMPANY_ID)
        .in('variant_id', sampleVariants)
        .order('snapshot_date', { ascending: false })
        .limit(100),
    ])

    console.log(`\n4. Muestra proveedor ${atompet.business_name} (+${(children ?? []).length} hijos):`)
    console.log('  - SKUs activos:', skus.length, 'Variantes con ID:', variantIds.length)
    console.log('  - Filas en bsale_stock_current (15 variantes):', curRows?.length ?? 0)
    console.log('  - Eventos Kardex encontrados (15 variantes, máx 100):', kdxRows?.length ?? 0)
    console.log('  - Snapshots diarios encontrados (15 variantes, máx 100):', snapRows?.length ?? 0)
    if (snapRows && snapRows.length > 0) {
      const zeroSnaps = snapRows.filter((r) => Number(r.quantity_available ?? r.quantity) <= 0)
      console.log('  - Snapshots con stock <= 0 en muestra:', zeroSnaps.length, zeroSnaps.slice(0, 3))
    }
    if (kdxRows && kdxRows.length > 0) {
      const zeroKdx = kdxRows.filter((r) => Number(r.variant_stock_after) <= 0)
      console.log('  - Eventos Kardex con variant_stock_after <= 0 en muestra:', zeroKdx.length, zeroKdx.slice(0, 3))
    }
  }
}

main().catch((err) => {
  console.error('Error en diagnóstico:', err)
  process.exit(1)
})
