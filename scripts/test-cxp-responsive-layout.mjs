import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  CXP_BSALE_COLUMNS,
  DEFAULT_TAB_COLUMNS,
  computeFluidColumnPercentages,
  filterAndRankSupplierOptions,
  isOverdueRecognizedEntry,
  resolveSectionDividerColumnIds,
  resolveVisibleCxpColumns,
  splitHighlightSegments,
} from '../src/modules/cuentas-por-pagar/inbox-table-layout.ts'

const ROOT = process.cwd()

const ALL_TABS = [
  'SII_NO_RECEIPT',
  'TO_PAY',
  'SCHEDULED',
  'PAID',
  'INCIDENTS',
  'ALL',
]

test('resolveVisibleCxpColumns cubre las 6 pestañas, búsqueda global, modo all y custom', () => {
  for (const tab of ALL_TABS) {
    const autoCols = resolveVisibleCxpColumns({
      activeTab: tab,
      isGlobalSearchActive: false,
      columnMode: 'auto',
      customVisibleIds: [],
    })
    assert.deepEqual(
      autoCols.map(c => c.id),
      DEFAULT_TAB_COLUMNS[tab],
      `auto mode debe usar DEFAULT_TAB_COLUMNS.${tab}`,
    )
  }

  const globalCols = resolveVisibleCxpColumns({
    activeTab: 'TO_PAY',
    isGlobalSearchActive: true,
    columnMode: 'auto',
    customVisibleIds: [],
  })
  assert.deepEqual(
    globalCols.map(c => c.id),
    DEFAULT_TAB_COLUMNS.ALL,
    'búsqueda global en modo auto debe usar columnas ALL',
  )

  const allCols = resolveVisibleCxpColumns({
    activeTab: 'SII_NO_RECEIPT',
    isGlobalSearchActive: false,
    columnMode: 'all',
    customVisibleIds: [],
  })
  assert.equal(allCols.length, 17, 'modo all debe incluir las 17 columnas')
  assert.deepEqual(
    allCols.map(c => c.id),
    CXP_BSALE_COLUMNS.map(c => c.id),
  )

  const customCols = resolveVisibleCxpColumns({
    activeTab: 'TO_PAY',
    isGlobalSearchActive: false,
    columnMode: 'custom',
    customVisibleIds: ['pendingBalance', 'supplier', 'emissionDate'],
  })
  assert.deepEqual(
    customCols.map(c => c.id),
    ['select', 'emissionDate', 'supplier', 'pendingBalance'],
    'modo custom debe preservar select y el orden canónico',
  )
})

test('los conjuntos auto por pestaña caben fluidamente en monitores pequeños sin scroll lateral', () => {
  const defaultWidths = Object.fromEntries(
    CXP_BSALE_COLUMNS.map(c => [c.id, c.defaultWidth]),
  )

  for (const tab of ALL_TABS) {
    const cols = resolveVisibleCxpColumns({
      activeTab: tab,
      isGlobalSearchActive: false,
      columnMode: 'auto',
      customVisibleIds: [],
    })
    const layout = computeFluidColumnPercentages(cols, defaultWidths, 'auto')
    assert.ok(
      layout.totalWidthPx <= 1100,
      `${tab}: suma de anchos default (${layout.totalWidthPx}px) debe ser <= 1100px`,
    )
    assert.ok(
      layout.minTableWidthPx <= 920,
      `${tab}: minTableWidthPx (${layout.minTableWidthPx}px) debe ser <= 920px`,
    )

    const pctSum = Object.values(layout.percentages).reduce((acc, v) => acc + v, 0)
    assert.ok(
      Math.abs(pctSum - 100) < 0.001,
      `${tab}: suma de porcentajes (${pctSum}) debe ser 100%`,
    )
  }

  const allCols = resolveVisibleCxpColumns({
    activeTab: 'TO_PAY',
    isGlobalSearchActive: false,
    columnMode: 'all',
    customVisibleIds: [],
  })
  const allLayout = computeFluidColumnPercentages(allCols, defaultWidths, 'all')
  assert.ok(
    allLayout.minTableWidthPx >= 1200,
    'modo all con 17 columnas debe usar minTableWidthPx >= 1200px para no aplastar celdas',
  )
})

test('resolveSectionDividerColumnIds ubica separadores según las columnas visibles', () => {
  const toPayCols = resolveVisibleCxpColumns({
    activeTab: 'TO_PAY',
    isGlobalSearchActive: false,
    columnMode: 'auto',
    customVisibleIds: [],
  })
  assert.deepEqual(
    Array.from(resolveSectionDividerColumnIds(toPayCols)).sort(),
    ['dueDate', 'pendingBalance'],
  )

  const paidCols = resolveVisibleCxpColumns({
    activeTab: 'PAID',
    isGlobalSearchActive: false,
    columnMode: 'auto',
    customVisibleIds: [],
  })
  assert.deepEqual(
    Array.from(resolveSectionDividerColumnIds(paidCols)).sort(),
    ['difference', 'folio'],
  )

  const detailsOnlyCols = resolveVisibleCxpColumns({
    activeTab: 'TO_PAY',
    isGlobalSearchActive: false,
    columnMode: 'custom',
    customVisibleIds: ['emissionDate', 'supplier'],
  })
  assert.equal(resolveSectionDividerColumnIds(detailsOnlyCols).size, 0)
})

test('contrato de integración UI: portal en breadcrumb, key table-v6 y sin w-full con -mx-*', () => {
  const layoutClient = fs.readFileSync(
    path.join(
      ROOT,
      'src/app/dashboard/cuentas-por-pagar/cuentas-por-pagar-layout-client.tsx',
    ),
    'utf8',
  )
  const inbox = fs.readFileSync(
    path.join(ROOT, 'src/modules/cuentas-por-pagar/invoice-inbox.tsx'),
    'utf8',
  )

  assert.match(layoutClient, /CXP_BREADCRUMB_ACCESSORY_ID/)
  assert.match(layoutClient, /breadcrumbAccessoryId=/)
  assert.match(inbox, /createPortal\(headerActionsContent,\s*breadcrumbTarget\)/)
  assert.match(inbox, /mym:cxp-bsale-reconciliation:table-v6/)
  assert.doesNotMatch(inbox, /mym:cxp-bsale-reconciliation:table-v5/)
  assert.doesNotMatch(inbox, /className="[^"]*w-full[^"]*-mx-/)
  assert.doesNotMatch(inbox, /className="[^"]*-mx-[^"]*w-full/)
  assert.match(inbox, /Columnas/)
  assert.match(inbox, /Auto por pestaña/)
  assert.match(inbox, /Todas \(17\)/)
})

test('isOverdueRecognizedEntry coincide con el criterio del KPI Deuda atrasada', () => {
  const today = '2026-12-21'
  const makeOverlay = ({
    accreditationStatus = 'ACCREDITED_OPEN_BALANCE',
    isBalanceAccredited = true,
    isFullyPaid = false,
    currentBalanceClp = 100000,
    historicalPendingBalanceClp = null,
    dueDate = '2026-12-10',
    dueSource = 'SAVED',
  } = {}) => ({
    financialBalance: {
      accreditationStatus,
      isBalanceAccredited,
      isFullyPaid,
      currentBalanceClp,
      historicalPendingExcelEvidence:
        historicalPendingBalanceClp === null
          ? null
          : { pendingBalanceClp: historicalPendingBalanceClp },
    },
    dueDateInfo: {
      dueDate,
      source: dueSource,
    },
  })

  // Confirmada vencida -> true
  assert.equal(isOverdueRecognizedEntry(makeOverlay(), today), true)
  // Excel pendiente con fecha manual vencida -> true
  assert.equal(
    isOverdueRecognizedEntry(
      makeOverlay({
        accreditationStatus: 'HISTORICAL_EXCEL_PENDING',
        isBalanceAccredited: false,
        currentBalanceClp: null,
        historicalPendingBalanceClp: 50000,
        dueDate: '2026-11-30',
        dueSource: 'MANUAL',
      }),
      today,
    ),
    true,
  )
  // Vence hoy -> false
  assert.equal(
    isOverdueRecognizedEntry(makeOverlay({ dueDate: today }), today),
    false,
  )
  // Futura -> false
  assert.equal(
    isOverdueRecognizedEntry(makeOverlay({ dueDate: '2027-01-15' }), today),
    false,
  )
  // Fecha referencial no confirmada -> false
  assert.equal(
    isOverdueRecognizedEntry(
      makeOverlay({ dueSource: 'ESTIMATED_30_DAYS' }),
      today,
    ),
    false,
  )
  // Pagada -> false
  assert.equal(
    isOverdueRecognizedEntry(
      makeOverlay({ accreditationStatus: 'ACCREDITED_PAID', isFullyPaid: true, currentBalanceClp: 0 }),
      today,
    ),
    false,
  )
  // Sin clasificar -> false
  assert.equal(
    isOverdueRecognizedEntry(
      makeOverlay({ accreditationStatus: 'UNCLASSIFIED', isBalanceAccredited: false }),
      today,
    ),
    false,
  )
  assert.equal(isOverdueRecognizedEntry(undefined, today), false)
})

test('contrato de interacción: Deuda atrasada clickable, barra flex-nowrap y Filtros como popover', () => {
  const inbox = fs.readFileSync(
    path.join(ROOT, 'src/modules/cuentas-por-pagar/invoice-inbox.tsx'),
    'utf8',
  )

  // Deuda atrasada es un botón que activa overdueOnly, va a TO_PAY y ordena dueDate asc
  assert.match(inbox, /onClick=\{toggleOverdueFilter\}/)
  assert.match(inbox, /aria-pressed=\{overdueOnly\}/)
  assert.match(inbox, /setActiveTab\('TO_PAY'\)/)
  assert.match(inbox, /setSortColumn\('dueDate'\)/)
  assert.match(inbox, /setSortDirection\('asc'\)/)
  assert.match(inbox, /isOverdueRecognizedEntry\(/)

  // Barra de pestañas y filtros siempre en una sola fila sin wrap
  assert.match(
    inbox,
    /relative z-30 shrink-0 flex flex-nowrap items-center justify-between/,
  )
  assert.match(inbox, /flex shrink-0 flex-nowrap items-center gap-1 py-0\.5/)

  // Filtros avanzados como popover flotante
  assert.match(inbox, /ref=\{filtersPopoverRef\}/)
  assert.match(
    inbox,
    /role="dialog"[\s\S]*?aria-label="Filtros avanzados"[\s\S]*?absolute right-0 top-full/,
  )
})

test('filterAndRankSupplierOptions y splitHighlightSegments: búsqueda inteligente tipo Google', () => {
  const options = [
    {
      rutNormalized: '966429801',
      rutFormatted: '96.642.980-1',
      supplierName: 'SERVICIOS FINANCIEROS Y MERCADOTECNIA S.A.',
      invoiceCount: 15,
    },
    {
      rutNormalized: '76123456K',
      rutFormatted: '76.123.456-K',
      supplierName: 'ANIMAL CARE - ACWS S.A.',
      invoiceCount: 19,
    },
    {
      rutNormalized: '778889990',
      rutFormatted: '77.888.999-0',
      supplierName: 'CHILEAN ANIMAL FOOD COMPANY SPA',
      invoiceCount: 24,
    },
    {
      rutNormalized: '991112223',
      rutFormatted: '99.111.222-3',
      supplierName: 'Asesorías Vallejos Garay Limitada',
      invoiceCount: 1,
    },
    {
      rutNormalized: '882223334',
      rutFormatted: '88.222.333-4',
      supplierName: 'Comercial Carepet Ltda',
      invoiceCount: 30,
    },
  ]

  // Consulta vacía -> ordena por frecuencia descendente
  const emptyRes = filterAndRankSupplierOptions(options, '   ')
  assert.deepEqual(
    emptyRes.map(o => o.rutNormalized),
    ['882223334', '778889990', '76123456K', '966429801', '991112223'],
  )

  // Multi-token en distinto orden
  const multiToken = filterAndRankSupplierOptions(options, 'care animal')
  assert.deepEqual(
    multiToken.map(o => o.rutNormalized),
    ['76123456K'],
  )

  // Sin tildes
  const accentInsensitive = filterAndRankSupplierOptions(options, 'asesorias')
  assert.deepEqual(
    accentInsensitive.map(o => o.rutNormalized),
    ['991112223'],
  )

  // RUT con puntos y guión
  const byRutFormatted = filterAndRankSupplierOptions(options, '96.642.980-1')
  assert.deepEqual(
    byRutFormatted.map(o => o.rutNormalized),
    ['966429801'],
  )

  // RUT parcial sin puntos
  const byRutPartial = filterAndRankSupplierOptions(options, '76123456k')
  assert.deepEqual(
    byRutPartial.map(o => o.rutNormalized),
    ['76123456K'],
  )

  // Prioridad: inicio de palabra ("acws") vs substring ("care")
  const careRes = filterAndRankSupplierOptions(options, 'care')
  // Ambos coinciden como inicio de palabra -> desempata por frecuencia (30 > 19)
  assert.deepEqual(
    careRes.map(o => o.rutNormalized),
    ['882223334', '76123456K'],
  )

  // Prioridad: prefijo exacto del nombre gana sobre frecuencia más alta
  const prefixRes = filterAndRankSupplierOptions(options, 'animal')
  assert.deepEqual(
    prefixRes.map(o => o.rutNormalized),
    ['76123456K', '778889990'],
  )

  // splitHighlightSegments preserva texto original y resalta sin tildes
  const segs = splitHighlightSegments('Asesorías Vallejos', 'asesorias val')
  assert.deepEqual(segs, [
    { text: 'Asesorías', match: true },
    { text: ' ', match: false },
    { text: 'Val', match: true },
    { text: 'lejos', match: false },
  ])
})

test('contrato UI: invoice-inbox usa SupplierSmartCombobox y no <select> nativo de proveedor', () => {
  const inbox = fs.readFileSync(
    path.join(ROOT, 'src/modules/cuentas-por-pagar/invoice-inbox.tsx'),
    'utf8',
  )
  const combobox = fs.readFileSync(
    path.join(ROOT, 'src/modules/cuentas-por-pagar/supplier-smart-combobox.tsx'),
    'utf8',
  )

  assert.match(inbox, /<SupplierSmartCombobox/)
  assert.doesNotMatch(inbox, /aria-label="Filtrar por proveedor"/)
  assert.match(combobox, /role="combobox"/)
  assert.match(combobox, /filterAndRankSupplierOptions/)
  assert.match(combobox, /splitHighlightSegments/)
  assert.match(combobox, /ArrowDown/)
  assert.match(combobox, /Escape/)
})
