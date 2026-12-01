import type { RouteGuideStatus } from '../types';

export interface RouteGuideSearchInvoiceMatch {
  invoice_number: string;
  customer_name: string;
  customer_rut: string | null;
  commune: string | null;
  exact_invoice: boolean;
}

export interface RouteGuideSearchMatch {
  priority: number;
  exact_invoice_match: boolean;
  matched_fields: Array<
    | 'guide_number'
    | 'invoice_number'
    | 'customer_name'
    | 'customer_rut'
    | 'route'
    | 'commune'
    | 'driver'
    | 'vehicle_plate'
  >;
  matched_invoices: RouteGuideSearchInvoiceMatch[];
  matched_plate: string | null;
  matched_communes: string[];
}

export interface SearchableRouteGuideRow {
  id: string;
  company_id: string;
  guide_number: string;
  guide_date: string;
  status: RouteGuideStatus;
  vehicle_id?: string | null;
  route_name_snapshot: string;
  vehicle_name_snapshot: string;
  driver_name_snapshot: string;
  seller_name_snapshot?: string | null;
  dispatcher_name_snapshot?: string | null;
  total_invoices: number;
  total_amount: number;
  error_count: number;
  duplicate_count: number;
  plate_number?: string | null;
}

export interface SearchableRouteGuideItemRow {
  route_guide_id: string;
  invoice_number: string;
  customer_name: string;
  commune: string | null;
  customer_bsale_id?: number | null;
}

export interface SearchableClientRow {
  bsale_client_id: number;
  code: string | null;
  code_clean: string | null;
  business_name: string | null;
  company: string | null;
}

export interface SearchableVehicleRow {
  id: string;
  vehicle_name: string;
  plate_number: string | null;
}

export interface RouteGuideSearchResultRow extends SearchableRouteGuideRow {
  search_match: RouteGuideSearchMatch;
}

/**
 * Normalizes text for accent-insensitive, case-insensitive partial matching.
 */
export function normalizeSearchText(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes Chilean RUT strings by removing dots, hyphens, and whitespace,
 * and converting to uppercase (preserving trailing K).
 */
export function normalizeRutSearch(value: string | null | undefined): string {
  if (!value) return '';
  return value.trim().replace(/[.\-\s]/g, '').toUpperCase();
}

/**
 * Normalizes vehicle plate numbers by removing hyphens and spaces and uppercasing.
 */
export function normalizePlateSearch(value: string | null | undefined): string {
  if (!value) return '';
  return value.trim().replace(/[\-\s.]/g, '').toUpperCase();
}

/**
 * Normalizes invoice folio strings for exact comparison.
 */
export function normalizeInvoiceFolio(value: string | null | undefined): string {
  if (!value) return '';
  return value.trim().toLowerCase();
}

/**
 * Builds a PostgREST-safe ILIKE pattern that uses `_` wildcards for accentable
 * characters when enough literal characters remain, allowing SQL ILIKE to return
 * accented candidates (e.g. "José" for query "jose") without DB extensions.
 */
export function buildAccentInsensitiveIlikePattern(rawQuery: string): string {
  const normalized = normalizeSearchText(rawQuery);
  if (!normalized) return '%%';

  // Replace PostgREST/SQL special characters safely
  const sanitized = normalized.replace(/[%_\\,()"']/g, '_');

  const withAccentWildcards = sanitized.replace(/[aeiounc]/g, '_');
  const nonWildcardCount = withAccentWildcards.replace(/_/g, '').length;

  const patternBody = nonWildcardCount >= 2 ? withAccentWildcards : sanitized;
  return `%${patternBody}%`;
}

/**
 * Escapes special characters for a plain PostgREST ILIKE pattern.
 */
export function buildSafeIlikePattern(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '%%';
  const sanitized = trimmed.replace(/[%_\\,()"']/g, '_');
  return `%${sanitized}%`;
}

/**
 * Evaluates, deduplicates, annotates, and ranks route guide candidates
 * matching a search query across all 7 supported fields.
 */
export function rankAndDeduplicateRouteGuideMatches(params: {
  rawQuery: string;
  guides: SearchableRouteGuideRow[];
  items: SearchableRouteGuideItemRow[];
  vehiclesById: Map<string, SearchableVehicleRow>;
  clientsByBsaleId: Map<number, SearchableClientRow>;
}): RouteGuideSearchResultRow[] {
  const { rawQuery, guides, items, vehiclesById, clientsByBsaleId } = params;
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];

  const normalizedQuery = normalizeSearchText(trimmed);
  const normalizedRutQuery = normalizeRutSearch(trimmed);
  const normalizedPlateQuery = normalizePlateSearch(trimmed);
  const normalizedFolioQuery = normalizeInvoiceFolio(trimmed);
  const canMatchRut = normalizedRutQuery.length >= 2 && /[0-9]/.test(normalizedRutQuery);
  const canMatchPlate = normalizedPlateQuery.length >= 2;

  const itemsByGuideId = new Map<string, SearchableRouteGuideItemRow[]>();
  for (const item of items) {
    const list = itemsByGuideId.get(item.route_guide_id);
    if (list) {
      list.push(item);
    } else {
      itemsByGuideId.set(item.route_guide_id, [item]);
    }
  }

  const seenGuideIds = new Set<string>();
  const results: RouteGuideSearchResultRow[] = [];

  for (const guide of guides) {
    if (seenGuideIds.has(guide.id)) continue;

    const matchedFields = new Set<RouteGuideSearchMatch['matched_fields'][number]>();
    const matchedInvoices: RouteGuideSearchInvoiceMatch[] = [];
    const seenInvoiceKeys = new Set<string>();
    const matchedCommunes = new Set<string>();

    let exactInvoiceMatch = false;
    let exactGuideMatch = false;
    let exactRutMatch = false;
    let matchedPlate: string | null = null;

    // 1. Guide number
    const guideNumberNorm = normalizeSearchText(guide.guide_number);
    if (guideNumberNorm.includes(normalizedQuery)) {
      matchedFields.add('guide_number');
      if (guideNumberNorm === normalizedQuery) {
        exactGuideMatch = true;
      }
    }

    // 2. Route name
    if (normalizeSearchText(guide.route_name_snapshot).includes(normalizedQuery)) {
      matchedFields.add('route');
    }

    // 3. Driver name
    if (normalizeSearchText(guide.driver_name_snapshot).includes(normalizedQuery)) {
      matchedFields.add('driver');
    }

    // 4. Vehicle plate / name
    const vehicle = guide.vehicle_id ? vehiclesById.get(guide.vehicle_id) : undefined;
    const plateRaw = guide.plate_number ?? vehicle?.plate_number ?? null;
    const plateNorm = normalizePlateSearch(plateRaw);
    const vehicleNameNorm = normalizeSearchText(guide.vehicle_name_snapshot);

    if (
      (canMatchPlate && plateNorm && plateNorm.includes(normalizedPlateQuery)) ||
      vehicleNameNorm.includes(normalizedQuery)
    ) {
      matchedFields.add('vehicle_plate');
      if (plateRaw) {
        matchedPlate = plateRaw;
      }
    }

    // 5, 6, 7. Items: invoice_number, customer_name, customer_rut, commune
    const guideItems = itemsByGuideId.get(guide.id) ?? [];
    for (const item of guideItems) {
      const client =
        item.customer_bsale_id != null ? clientsByBsaleId.get(item.customer_bsale_id) : undefined;
      const clientRutRaw = client?.code ?? client?.code_clean ?? null;
      const clientRutNorm = normalizeRutSearch(client?.code_clean || client?.code || '');
      const clientBusinessNorm = normalizeSearchText(client?.business_name || client?.company || '');

      const itemFolioNorm = normalizeInvoiceFolio(item.invoice_number);
      const isExactFolio = Boolean(normalizedFolioQuery && itemFolioNorm === normalizedFolioQuery);
      const isInvoiceMatch = itemFolioNorm.includes(normalizedFolioQuery);
      const isCustomerNameMatch =
        normalizeSearchText(item.customer_name).includes(normalizedQuery) ||
        Boolean(clientBusinessNorm && clientBusinessNorm.includes(normalizedQuery));
      const isRutMatch = Boolean(canMatchRut && clientRutNorm && clientRutNorm.includes(normalizedRutQuery));
      const isExactRut = Boolean(canMatchRut && clientRutNorm && clientRutNorm === normalizedRutQuery);
      const isCommuneMatch = Boolean(
        item.commune && normalizeSearchText(item.commune).includes(normalizedQuery)
      );

      if (isInvoiceMatch) matchedFields.add('invoice_number');
      if (isExactFolio) exactInvoiceMatch = true;
      if (isCustomerNameMatch) matchedFields.add('customer_name');
      if (isRutMatch) matchedFields.add('customer_rut');
      if (isExactRut) exactRutMatch = true;
      if (isCommuneMatch && item.commune) {
        matchedFields.add('commune');
        matchedCommunes.add(item.commune);
      }

      if (isInvoiceMatch || isCustomerNameMatch || isRutMatch || isCommuneMatch) {
        const invoiceKey = `${item.invoice_number}::${item.customer_name}`;
        if (!seenInvoiceKeys.has(invoiceKey)) {
          seenInvoiceKeys.add(invoiceKey);
          matchedInvoices.push({
            invoice_number: item.invoice_number,
            customer_name: item.customer_name,
            customer_rut: clientRutRaw,
            commune: item.commune ?? null,
            exact_invoice: isExactFolio,
          });
        }
      }
    }

    if (matchedFields.size === 0) continue;

    seenGuideIds.add(guide.id);

    // Sort matched invoices so exact invoice matches appear first in the UI hint
    matchedInvoices.sort((a, b) => {
      if (a.exact_invoice !== b.exact_invoice) return a.exact_invoice ? -1 : 1;
      return a.invoice_number.localeCompare(b.invoice_number, 'es');
    });

    // Priority:
    // 1 = Exact invoice folio match
    // 2 = Exact guide number match
    // 3 = Exact RUT match
    // 4 = Partial / text match
    const priority = exactInvoiceMatch ? 1 : exactGuideMatch ? 2 : exactRutMatch ? 3 : 4;

    results.push({
      ...guide,
      plate_number: plateRaw,
      search_match: {
        priority,
        exact_invoice_match: exactInvoiceMatch,
        matched_fields: Array.from(matchedFields),
        matched_invoices: matchedInvoices,
        matched_plate: matchedPlate,
        matched_communes: Array.from(matchedCommunes),
      },
    });
  }

  results.sort((a, b) => {
    if (a.search_match.priority !== b.search_match.priority) {
      return a.search_match.priority - b.search_match.priority;
    }
    const dateCmp = String(b.guide_date).localeCompare(String(a.guide_date));
    if (dateCmp !== 0) return dateCmp;
    return String(b.guide_number).localeCompare(String(a.guide_number));
  });

  return results;
}
