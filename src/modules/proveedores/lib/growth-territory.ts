export type GrowthZone = "NORTE" | "SUR" | "AMBOS";

/** Efecto monetario y comercial según tipo Bsale y referencia tributaria. */
export function commercialDocumentEffect(
  type: number,
  referenceCode?: string | null,
): {
  amountSign: 1 | -1;
  unitsSign: -1 | 0 | 1;
  unitsUncertain: boolean;
} | null {
  if (type === 1 || type === 5)
    return { amountSign: 1, unitsSign: 1, unitsUncertain: false };
  if (type === 2) {
    const code = referenceCode?.trim();
    if (code === "1")
      return { amountSign: -1, unitsSign: -1, unitsUncertain: false };
    if (code === "2" || code === "3")
      return { amountSign: -1, unitsSign: 0, unitsUncertain: false };
    return { amountSign: -1, unitsSign: 0, unitsUncertain: true };
  }
  return null;
}

/** Compatibilidad semántica para el signo monetario usado por crecimiento. */
export function growthDocumentSign(type: number): 1 | -1 | null {
  return commercialDocumentEffect(type)?.amountSign ?? null;
}

export interface GrowthMovement {
  date: string;
  zone: "NORTE" | "SUR" | "GERENCIA" | "SIN_CLASIFICAR";
  communeKey: string;
  commune: string;
  buyerKey: string | null;
  clientName: string;
  sku: string;
  productName?: string;
  net: number;
  units: number;
  commercialUnitsUncertain?: boolean;
  purchase: boolean;
}

export interface GrowthWindow {
  from: string;
  to: string;
  days: number;
}

export interface GrowthWindows {
  firstSemester: GrowthWindow;
  secondSemester: GrowthWindow;
  recent: GrowthWindow;
}

export interface GrowthClientSummary {
  buyerKey: string;
  name: string;
  commune: string;
  net: number;
  units: number;
  isRecent: boolean;
}

export interface GrowthPeriodClientSummary extends GrowthClientSummary {
  monthlyEquivalent: number;
}

export interface GrowthComparisonPeriod {
  key: "firstSemester" | "secondSemester" | "recent";
  title: string;
  from: string;
  to: string;
  days: number;
  buyers: number;
  net: number;
  units: number;
  monthlyEquivalent: number;
  clients: GrowthPeriodClientSummary[];
  matched?: number;
}

export interface GrowthTotalPage {
  period: GrowthComparisonPeriod["key"];
  clients: GrowthPeriodClientSummary[];
  matched: number;
}

export interface GrowthCommuneComparison {
  communeKey: string;
  commune: string;
  historyNote: string;
  periods: [
    GrowthComparisonPeriod,
    GrowthComparisonPeriod,
    GrowthComparisonPeriod,
  ];
}

export interface GrowthCustomerProduct {
  sku: string;
  name: string;
  periods: [
    { units: number; net: number },
    { units: number; net: number },
    { units: number; net: number },
  ];
  units: number;
  net: number;
}

export interface GrowthCustomerDetail {
  buyerKey: string;
  name: string;
  commune: string;
  recent: boolean;
  units: number;
  net: number;
  skuCount: number;
  products: GrowthCustomerProduct[];
}

function formatCivilDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function civilDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function inclusiveDays(from: string, to: string): number {
  return (
    Math.round(
      (civilDate(to).getTime() - civilDate(from).getTime()) / 86400000,
    ) + 1
  );
}

function previousDay(value: string): string {
  const date = civilDate(value);
  date.setUTCDate(date.getUTCDate() - 1);
  return formatCivilDate(date);
}

function nextDay(value: string): string {
  const date = civilDate(value);
  date.setUTCDate(date.getUTCDate() + 1);
  return formatCivilDate(date);
}

function addCivilDays(value: string, days: number): string {
  const date = civilDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return formatCivilDate(date);
}

function shiftCivilMonths(value: string, months: number): string {
  const source = civilDate(value);
  const targetMonth = new Date(
    Date.UTC(source.getUTCFullYear(), source.getUTCMonth() + months, 1),
  );
  const lastDay = new Date(
    Date.UTC(targetMonth.getUTCFullYear(), targetMonth.getUTCMonth() + 1, 0),
  ).getUTCDate();
  targetMonth.setUTCDate(Math.min(source.getUTCDate(), lastDay));
  return formatCivilDate(targetMonth);
}

/**
 * Ventanas para el rango explícito Desde/Hasta:
 * - primera y segunda mitad contiguas del rango seleccionado;
 * - recientes: últimos 3 meses calendario recortados al inicio del rango.
 */
export function getGrowthWindowsForRange(
  from: string,
  to: string,
): GrowthWindows {
  if (!validGrowthDate(from) || !validGrowthDate(to) || from > to) {
    throw new Error("Rango de fechas inválido.");
  }
  const recentStartRaw = nextDay(shiftCivilMonths(to, -3));
  const recentFrom = recentStartRaw < from ? from : recentStartRaw;
  const totalDays = inclusiveDays(from, to);
  const offset = Math.max(1, Math.floor(totalDays / 2));
  let secondFrom = addCivilDays(from, offset);
  if (secondFrom > to) secondFrom = to;
  let firstTo = previousDay(secondFrom);
  if (firstTo < from) {
    firstTo = from;
    secondFrom = to;
  }
  if (firstTo >= secondFrom) {
    firstTo = addCivilDays(to, -1);
    if (firstTo < from) firstTo = from;
    secondFrom = to;
  }
  return {
    firstSemester: {
      from,
      to: firstTo,
      days: inclusiveDays(from, firstTo),
    },
    secondSemester: {
      from: secondFrom,
      to,
      days: inclusiveDays(secondFrom, to),
    },
    recent: {
      from: recentFrom,
      to,
      days: inclusiveDays(recentFrom, to),
    },
  };
}

/** Mobile 12-month window expressed as civil dates in America/Santiago. */
export function getGrowthWindows(cutoff: string): GrowthWindows {
  const firstFrom = shiftCivilMonths(cutoff, -12);
  const secondFrom = shiftCivilMonths(cutoff, -6);
  const recentFrom = shiftCivilMonths(cutoff, -3);
  const firstStart = civilDate(firstFrom);
  const secondStart = civilDate(secondFrom);
  const recentStart = civilDate(recentFrom);
  firstStart.setUTCDate(firstStart.getUTCDate() + 1);
  secondStart.setUTCDate(secondStart.getUTCDate() + 1);
  recentStart.setUTCDate(recentStart.getUTCDate() + 1);
  const normalizedFirstFrom = formatCivilDate(firstStart);
  const normalizedSecondFrom = formatCivilDate(secondStart);
  const normalizedRecentFrom = formatCivilDate(recentStart);
  const firstTo = previousDay(normalizedSecondFrom);
  return {
    firstSemester: {
      from: normalizedFirstFrom,
      to: firstTo,
      days: inclusiveDays(normalizedFirstFrom, firstTo),
    },
    secondSemester: {
      from: normalizedSecondFrom,
      to: cutoff,
      days: inclusiveDays(normalizedSecondFrom, cutoff),
    },
    recent: {
      from: normalizedRecentFrom,
      to: cutoff,
      days: inclusiveDays(normalizedRecentFrom, cutoff),
    },
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function periodSummary(
  key: GrowthComparisonPeriod["key"],
  title: string,
  window: GrowthWindow,
  rows: GrowthMovement[],
  firstPurchaseByBuyer: Map<string, string>,
  communeKey: string,
  recentFrom: string,
): GrowthComparisonPeriod {
  const inPeriod = rows.filter(
    (row) =>
      row.communeKey === communeKey &&
      row.date >= window.from &&
      row.date <= window.to,
  );
  const buyers = new Set(
    inPeriod
      .filter((row) => row.purchase && row.buyerKey)
      .map((row) => row.buyerKey as string),
  );
  const grouped = new Map<string, GrowthPeriodClientSummary>();
  for (const row of inPeriod) {
    if (!row.buyerKey || !buyers.has(row.buyerKey)) continue;
    const current = grouped.get(row.buyerKey) ?? {
      buyerKey: row.buyerKey,
      name: row.clientName,
      commune: row.commune,
      net: 0,
      units: 0,
      isRecent:
        (firstPurchaseByBuyer.get(row.buyerKey) ?? "") >= recentFrom,
      monthlyEquivalent: 0,
    };
    current.net += row.net;
    current.units += row.units;
    grouped.set(row.buyerKey, current);
  }
  const clients = [...grouped.values()]
    .map((client) => ({
      ...client,
      monthlyEquivalent: round2(((client.net / window.days) * 365) / 12),
    }))
    .sort((a, b) => b.net - a.net || a.name.localeCompare(b.name, "es"));
  const net = inPeriod.reduce(
    (sum, row) => sum + (buyers.has(row.buyerKey ?? "") ? row.net : 0),
    0,
  );
  const units = inPeriod.reduce(
    (sum, row) => sum + (buyers.has(row.buyerKey ?? "") ? row.units : 0),
    0,
  );
  return {
    key,
    title,
    from: window.from,
    to: window.to,
    days: window.days,
    buyers: buyers.size,
    net,
    units,
    monthlyEquivalent: round2(((net / window.days) * 365) / 12),
    clients,
  };
}

export function aggregateGrowthCommuneComparison(
  movements: GrowthMovement[],
  windows: GrowthWindows,
  communeKey: string,
): GrowthCommuneComparison | null {
  const communeRows = movements.filter((row) => row.communeKey === communeKey);
  if (!communeRows.length) return null;
  const firstPurchaseByBuyer = new Map<string, string>();
  for (const row of movements) {
    if (!row.purchase || !row.buyerKey) continue;
    const previous = firstPurchaseByBuyer.get(row.buyerKey);
    if (!previous || row.date < previous)
      firstPurchaseByBuyer.set(row.buyerKey, row.date);
  }
  const first = periodSummary(
    "firstSemester",
    "Primera mitad",
    windows.firstSemester,
    movements,
    firstPurchaseByBuyer,
    communeKey,
    windows.recent.from,
  );
  const second = periodSummary(
    "secondSemester",
    "Segunda mitad",
    windows.secondSemester,
    movements,
    firstPurchaseByBuyer,
    communeKey,
    windows.recent.from,
  );
  const recent = periodSummary(
    "recent",
    "Compradores incorporados · últimos 3 meses",
    windows.recent,
    movements,
    firstPurchaseByBuyer,
    communeKey,
    windows.recent.from,
  );
  recent.clients = recent.clients.filter((client) => client.isRecent);
  recent.buyers = recent.clients.length;
  recent.net = recent.clients.reduce((sum, client) => sum + client.net, 0);
  recent.units = recent.clients.reduce((sum, client) => sum + client.units, 0);
  recent.monthlyEquivalent = round2(((recent.net / recent.days) * 365) / 12);
  return {
    communeKey,
    commune: communeRows[0].commune,
    historyNote:
      "Primera compra válida observada en el historial disponible; no implica cliente nuevo histórico.",
    periods: [first, second, recent],
  };
}

export function validGrowthDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/** Últimos tres meses calendario, recortados al intervalo seleccionado. */
export function growthRecentStart(from: string, to: string): string {
  const [year, month] = to.split("-").map(Number);
  const start = new Date(Date.UTC(year, month - 3, 1))
    .toISOString()
    .slice(0, 10);
  return start < from ? from : start;
}

function growthFirstPurchases(movements: GrowthMovement[], to: string): Map<string, string> {
  const first = new Map<string, string>();
  for (const row of movements) {
    if (!row.purchase || !row.buyerKey || row.date > to) continue;
    const old = first.get(row.buyerKey);
    if (!old || row.date < old) first.set(row.buyerKey, row.date);
  }
  return first;
}

export function aggregateGrowthTerritory(
  movements: GrowthMovement[],
  from: string,
  to: string,
  zone: GrowthZone,
  recentFromOverride?: string,
  firstPurchases?: Map<string, string>,
) {
  const recentFrom = recentFromOverride ?? growthRecentStart(from, to);
  const first = firstPurchases ?? growthFirstPurchases(movements, to);
  const inZone = (row: GrowthMovement) =>
    zone === "AMBOS"
      ? row.zone === "NORTE" || row.zone === "SUR"
      : row.zone === zone;
  const rows = movements.filter(
    (row) => row.date >= from && row.date <= to && inZone(row),
  );
  const products = new Map<string, { sku: string; name: string; units: number; net: number }>();
  const monthly = new Map<string, number>();
  for (const row of rows) {
    const product = products.get(row.sku) ?? { sku: row.sku, name: row.productName || row.sku, units: 0, net: 0 };
    product.units += row.units;
    product.net += row.net;
    products.set(row.sku, product);
    const month = row.date.slice(0, 7);
    monthly.set(month, (monthly.get(month) ?? 0) + row.net);
  }
  const months: { month: string; net: number | null; partial: boolean; from: string; to: string }[] = [];
  let cursor = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, 1));
  while (formatCivilDate(cursor).slice(0, 7) <= to.slice(0, 7)) {
    const month = formatCivilDate(cursor).slice(0, 7);
    const start = `${month}-01`;
    const end = formatCivilDate(new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0)));
    months.push({ month, net: monthly.get(month) ?? null, partial: from > start || to < end, from: from > start ? from : start, to: to < end ? to : end });
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
  }
  // Una sola comuna por comprador: primera compra válida del período, desempate estable.
  const selected = new Map<string, GrowthMovement>();
  for (const row of rows) {
    if (!row.purchase || !row.buyerKey) continue;
    const old = selected.get(row.buyerKey);
    if (
      !old ||
      row.date < old.date ||
      (row.date === old.date && row.communeKey < old.communeKey)
    )
      selected.set(row.buyerKey, row);
  }
  const communes = new Map<
    string,
    { key: string; name: string; buyers: number; recent: number }
  >();
  for (const [buyer, row] of selected) {
    const group = communes.get(row.communeKey) ?? {
      key: row.communeKey,
      name: row.commune,
      buyers: 0,
      recent: 0,
    };
    group.buyers++;
    if ((first.get(buyer) ?? "") >= recentFrom) group.recent++;
    communes.set(row.communeKey, group);
  }
  return {
    products: [...products.values()],
    months,
    net: rows.reduce((sum, row) => sum + row.net, 0),
    units: rows.reduce((sum, row) => sum + row.units, 0),
    skus: new Set(rows.filter((row) => row.purchase).map((row) => row.sku))
      .size,
    skuCodes: [
      ...new Set(rows.filter((row) => row.purchase).map((row) => row.sku)),
    ].sort((a, b) => a.localeCompare(b, "es")),
    buyers: selected.size,
    recent: [...communes.values()].reduce((sum, row) => sum + row.recent, 0),
    recentFrom,
    uncertainCreditNoteLines: rows.filter((row) => row.commercialUnitsUncertain)
      .length,
    communes: [...communes.values()].sort((a, b) =>
      a.name.localeCompare(b.name, "es"),
    ),
  };
}

export type GrowthTerritoryResult = ReturnType<typeof aggregateGrowthTerritory>;

/** Agregados comerciales de una comuna, usando la misma ventana y zona territorial. */
export function aggregateGrowthCommuneAnalysis(
  movements: GrowthMovement[], windows: GrowthWindows, communeKey: string, zone: GrowthZone,
): GrowthTerritoryResult {
  return aggregateGrowthTerritory(
    movements.filter(row => row.communeKey === communeKey),
    windows.firstSemester.from, windows.secondSemester.to, zone, windows.recent.from,
  );
}

export function aggregateGrowthViews(
  movements: GrowthMovement[],
  from: string,
  to: string,
  recentFrom?: string,
): Record<GrowthZone, GrowthTerritoryResult> {
  const first = growthFirstPurchases(movements, to);
  return {
    NORTE: aggregateGrowthTerritory(movements, from, to, "NORTE", recentFrom, first),
    SUR: aggregateGrowthTerritory(movements, from, to, "SUR", recentFrom, first),
    AMBOS: aggregateGrowthTerritory(movements, from, to, "AMBOS", recentFrom, first),
  };
}
