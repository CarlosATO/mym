'use server';

import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';

import { RouteGuide, RouteGuideItem, CatalogOptions, RoutePersonnelType, RouteGuideProfitabilityV1 } from '@/modules/logistica/guias-ruta/types';
import {
  buildAccentInsensitiveIlikePattern,
  buildSafeIlikePattern,
  normalizePlateSearch,
  normalizeRutSearch,
  normalizeSearchText,
  rankAndDeduplicateRouteGuideMatches,
  type RouteGuideSearchResultRow,
  type SearchableClientRow,
  type SearchableRouteGuideItemRow,
  type SearchableRouteGuideRow,
  type SearchableVehicleRow,
} from '@/modules/logistica/guias-ruta/utils/route-guide-search';
import { normalizePaymentMethodAdvanced } from '@/modules/logistica/guias-ruta/utils/payment-normalizer';
import { requirePortalSystemAdmin } from '@/app/actions/portal/authorization';
import { getActiveCompanyId } from '@/app/actions/companies';
import { syncBsaleDocumentsForRouteGuide } from '@/app/actions/integraciones/bsale-sync';

// ---- Types ---------------------------------------------------------------

export interface RouteDuplicateInvoice {
  invoice_number: string;
  customer_name: string;
  existing_guide_id: string;
  existing_guide_number: string;
  existing_status: 'DRAFT' | 'DISPATCHED';
  existing_guide_date: string;
  route_name_snapshot: string;
}

export interface RouteSaveDuplicateWarning {
  type: 'DUPLICATE_INVOICES';
  duplicates: RouteDuplicateInvoice[];
}

export interface SaveRouteGuideDraftResult {
  id: string;
  guide_number: string;
  status: 'DRAFT';
  warnings: RouteSaveDuplicateWarning[];
}

export interface DispatchRouteGuideResult {
  id: string;
  status: 'DISPATCHED';
  warnings: RouteSaveDuplicateWarning[];
}

export interface PortalRouteGuide {
  id: string;
  guide_number: string;
  guide_date: string;
  route_name_snapshot: string | null;
  total_invoices: number;
  total_amount: number;
  utility: number;
  cost_status: RouteGuideProfitabilityV1['cost_status'];
  cost_coverage_pct: number | null;
}

export interface RouteGuideProfitabilitySummaryV1 {
  route_guide_id: string;
  guide_number: string;
  sales_net_total: number;
  covered_sales_net: number;
  uncovered_sales_net: number;
  last_purchase_cost_total: number;
  estimated_gross_profit: number;
  estimated_margin_pct: number | null;
  cost_coverage_pct: number | null;
  total_lines: number;
  covered_lines: number;
  uncovered_lines: number;
  cost_status: RouteGuideProfitabilityV1['cost_status'];
}

// ---- Client Factory -------------------------------------------------------

async function createLogisticaClient() {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      db: { schema: 'logistica' },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => {
            cookieStore.set(name, value, options);
          });
        },
      },
    }
  );
}

// ---- Queries ---------------------------------------------------------------

export async function getRouteGuides(filters?: { status?: 'ALL' | 'DRAFT' | 'DISPATCHED'; guide_number?: string }) {
  const supabase = await createLogisticaClient();
  let query = supabase
    .from('route_guides')
    .select(`
      id, company_id, guide_number, guide_date, status,
      route_name_snapshot, vehicle_name_snapshot, driver_name_snapshot, seller_name_snapshot, dispatcher_name_snapshot,
      total_invoices, total_amount, error_count, duplicate_count
    `)
    .order('guide_date', { ascending: false })
    .order('guide_number', { ascending: false });

  if (filters?.status && filters.status !== 'ALL') {
    query = query.eq('status', filters.status);
  }
  if (filters?.guide_number) {
    query = query.ilike('guide_number', `%${filters.guide_number}%`);
  }

  const { data, error } = await query.limit(50);
  if (error) throw error;
  return data || [];
}

export interface SearchRouteGuidesResult {
  guides: RouteGuideSearchResultRow[];
  totalCount: number;
  isTruncated: boolean;
}

const ROUTE_GUIDE_TRAY_SELECT = `
  id, company_id, guide_number, guide_date, status, vehicle_id,
  route_name_snapshot, vehicle_name_snapshot, driver_name_snapshot, seller_name_snapshot, dispatcher_name_snapshot,
  total_invoices, total_amount, error_count, duplicate_count
`;

const SEARCH_CLIENTS_LIMIT = 200;
const SEARCH_ITEM_CLIENT_IN_LIMIT = 150;
const SEARCH_GUIDES_LIMIT = 200;
const SEARCH_ITEMS_LIMIT = 500;
const SEARCH_MISSING_GUIDES_LIMIT = 200;

function escapeExactIlike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

export async function searchRouteGuides(params: {
  query: string;
  status?: 'ALL' | 'DRAFT' | 'DISPATCHED';
}): Promise<SearchRouteGuidesResult> {
  const trimmedQuery = params.query.trim();
  if (!trimmedQuery) {
    const guides = await getRouteGuides({ status: params.status });
    return {
      guides: guides as RouteGuideSearchResultRow[],
      totalCount: guides.length,
      isTruncated: false,
    };
  }

  const companyId = await getActiveCompanyId();
  if (!companyId) {
    return { guides: [], totalCount: 0, isTruncated: false };
  }

  const supabase = await createLogisticaClient();
  const mainClient = await createClient();

  const normalizedQuery = normalizeSearchText(trimmedQuery);
  const normalizedRutQuery = normalizeRutSearch(trimmedQuery);
  const normalizedPlateQuery = normalizePlateSearch(trimmedQuery);
  const canSearchRut = normalizedRutQuery.length >= 2 && /[0-9]/.test(normalizedRutQuery);
  const canSearchPlate = normalizedPlateQuery.length >= 2;
  const ilikePattern = buildAccentInsensitiveIlikePattern(trimmedQuery);
  const plainPattern = buildSafeIlikePattern(trimmedQuery);

  // Step 1: Fetch vehicles, clients (exact RUT + partial), exact guide_number, and exact invoice_number in parallel
  const vehiclesPromise = supabase
    .from('route_vehicles')
    .select('id, vehicle_name, plate_number')
    .eq('company_id', companyId);

  const clientOrFilters: string[] = [];
  if (canSearchRut) {
    clientOrFilters.push(`code_clean.ilike.%${normalizedRutQuery}%`);
    clientOrFilters.push(`code.ilike.${plainPattern}`);
  }
  if (normalizedQuery.length >= 2) {
    clientOrFilters.push(`business_name.ilike.${ilikePattern}`);
    clientOrFilters.push(`company.ilike.${ilikePattern}`);
  }

  const clientsPromise = clientOrFilters.length > 0
    ? mainClient
        .schema('integraciones')
        .from('bsale_clients')
        .select('bsale_client_id, code, code_clean, business_name, company')
        .eq('company_id', companyId)
        .or(clientOrFilters.join(','))
        .limit(SEARCH_CLIENTS_LIMIT)
    : Promise.resolve({ data: [] as SearchableClientRow[], error: null });

  const exactRutClientsPromise = canSearchRut
    ? mainClient
        .schema('integraciones')
        .from('bsale_clients')
        .select('bsale_client_id, code, code_clean, business_name, company')
        .eq('company_id', companyId)
        .eq('code_clean', normalizedRutQuery)
    : Promise.resolve({ data: [] as SearchableClientRow[], error: null });

  let exactGuideQuery = supabase
    .from('route_guides')
    .select(ROUTE_GUIDE_TRAY_SELECT)
    .eq('company_id', companyId)
    .ilike('guide_number', escapeExactIlike(trimmedQuery));

  if (params.status && params.status !== 'ALL') {
    exactGuideQuery = exactGuideQuery.eq('status', params.status);
  }

  const exactInvoiceItemsPromise = supabase
    .from('route_guide_items')
    .select('route_guide_id, invoice_number, customer_name, commune, customer_bsale_id')
    .eq('company_id', companyId)
    .eq('invoice_number', trimmedQuery);

  const [vehiclesRes, clientsRes, exactRutClientsRes, exactGuideRes, exactInvoiceItemsRes] = await Promise.all([
    vehiclesPromise,
    clientsPromise,
    exactRutClientsPromise,
    exactGuideQuery,
    exactInvoiceItemsPromise,
  ]);
  if (vehiclesRes.error) throw vehiclesRes.error;
  if (clientsRes.error) throw clientsRes.error;
  if (exactRutClientsRes.error) throw exactRutClientsRes.error;
  if (exactGuideRes.error) throw exactGuideRes.error;
  if (exactInvoiceItemsRes.error) throw exactInvoiceItemsRes.error;

  const vehicles = (vehiclesRes.data || []) as SearchableVehicleRow[];
  const vehiclesById = new Map(vehicles.map(v => [v.id, v]));
  const matchingVehicleIds = vehicles
    .filter(v => {
      const plateNorm = normalizePlateSearch(v.plate_number);
      const nameNorm = normalizeSearchText(v.vehicle_name);
      return (canSearchPlate && plateNorm.includes(normalizedPlateQuery)) || nameNorm.includes(normalizedQuery);
    })
    .map(v => v.id);

  const rawClients = (clientsRes.data || []) as SearchableClientRow[];
  const exactRutClients = (exactRutClientsRes.data || []) as SearchableClientRow[];
  const exactClientIds = exactRutClients.map(c => c.bsale_client_id);

  const clientsByBsaleId = new Map<number, SearchableClientRow>();
  for (const c of [...exactRutClients, ...rawClients]) {
    if (!clientsByBsaleId.has(c.bsale_client_id)) {
      clientsByBsaleId.set(c.bsale_client_id, c);
    }
  }

  const matchingClientIds = Array.from(clientsByBsaleId.values())
    .filter(c => {
      const rutNorm = normalizeRutSearch(c.code_clean || c.code || '');
      const nameNorm = normalizeSearchText(c.business_name || c.company || '');
      return (
        (canSearchRut && rutNorm.includes(normalizedRutQuery)) ||
        (normalizedQuery.length >= 2 && nameNorm.includes(normalizedQuery))
      );
    })
    .map(c => c.bsale_client_id);

  // Step 2: Search route_guides headers, partial route_guide_items, and exact-RUT items in parallel
  const guideOrFilters = [
    `guide_number.ilike.${ilikePattern}`,
    `route_name_snapshot.ilike.${ilikePattern}`,
    `driver_name_snapshot.ilike.${ilikePattern}`,
    `vehicle_name_snapshot.ilike.${ilikePattern}`,
  ];
  if (matchingVehicleIds.length > 0) {
    guideOrFilters.push(`vehicle_id.in.(${matchingVehicleIds.join(',')})`);
  }

  let guidesQuery = supabase
    .from('route_guides')
    .select(ROUTE_GUIDE_TRAY_SELECT)
    .eq('company_id', companyId)
    .or(guideOrFilters.join(','))
    .order('guide_date', { ascending: false })
    .order('guide_number', { ascending: false })
    .limit(SEARCH_GUIDES_LIMIT);

  if (params.status && params.status !== 'ALL') {
    guidesQuery = guidesQuery.eq('status', params.status);
  }

  const itemOrFilters = [
    `invoice_number.ilike.${plainPattern}`,
    `customer_name.ilike.${ilikePattern}`,
    `commune.ilike.${ilikePattern}`,
  ];
  if (matchingClientIds.length > 0) {
    itemOrFilters.push(`customer_bsale_id.in.(${matchingClientIds.slice(0, SEARCH_ITEM_CLIENT_IN_LIMIT).join(',')})`);
  }

  const itemsQuery = supabase
    .from('route_guide_items')
    .select('route_guide_id, invoice_number, customer_name, commune, customer_bsale_id')
    .eq('company_id', companyId)
    .or(itemOrFilters.join(','))
    .limit(SEARCH_ITEMS_LIMIT);

  const exactRutItemsPromise = exactClientIds.length > 0
    ? supabase
        .from('route_guide_items')
        .select('route_guide_id, invoice_number, customer_name, commune, customer_bsale_id')
        .eq('company_id', companyId)
        .in('customer_bsale_id', exactClientIds)
    : Promise.resolve({ data: [] as SearchableRouteGuideItemRow[], error: null });

  const [guidesRes, itemsRes, exactRutItemsRes] = await Promise.all([guidesQuery, itemsQuery, exactRutItemsPromise]);
  if (guidesRes.error) throw guidesRes.error;
  if (itemsRes.error) throw itemsRes.error;
  if (exactRutItemsRes.error) throw exactRutItemsRes.error;

  const exactGuides = (exactGuideRes.data || []) as SearchableRouteGuideRow[];
  const headerGuides = (guidesRes.data || []) as SearchableRouteGuideRow[];
  const exactInvoiceItems = (exactInvoiceItemsRes.data || []) as SearchableRouteGuideItemRow[];
  const exactRutItems = (exactRutItemsRes.data || []) as SearchableRouteGuideItemRow[];
  const matchedItems = (itemsRes.data || []) as SearchableRouteGuideItemRow[];

  const combinedHeaderGuides = new Map<string, SearchableRouteGuideRow>();
  for (const g of [...exactGuides, ...headerGuides]) {
    if (!combinedHeaderGuides.has(g.id)) {
      combinedHeaderGuides.set(g.id, g);
    }
  }

  const allItems = [...exactInvoiceItems, ...exactRutItems, ...matchedItems];

  // Step 3: Batch-fetch any guides matched via items that were not in combinedHeaderGuides,
  // prioritizing exact invoice/RUT matches before partial matches
  const exactItemGuideIds = [...new Set([...exactInvoiceItems, ...exactRutItems].map(i => i.route_guide_id))];
  const partialItemGuideIds = [...new Set(matchedItems.map(i => i.route_guide_id))];
  const missingGuideIds = [...new Set([...exactItemGuideIds, ...partialItemGuideIds])].filter(
    id => !combinedHeaderGuides.has(id)
  );

  let itemOnlyGuides: SearchableRouteGuideRow[] = [];
  if (missingGuideIds.length > 0) {
    let missingQuery = supabase
      .from('route_guides')
      .select(ROUTE_GUIDE_TRAY_SELECT)
      .eq('company_id', companyId)
      .in('id', missingGuideIds.slice(0, SEARCH_MISSING_GUIDES_LIMIT));

    if (params.status && params.status !== 'ALL') {
      missingQuery = missingQuery.eq('status', params.status);
    }

    const missingRes = await missingQuery;
    if (missingRes.error) throw missingRes.error;
    itemOnlyGuides = (missingRes.data || []) as SearchableRouteGuideRow[];
  }

  const allCandidateGuides = [...combinedHeaderGuides.values(), ...itemOnlyGuides];
  const rankedGuides = rankAndDeduplicateRouteGuideMatches({
    rawQuery: trimmedQuery,
    guides: allCandidateGuides,
    items: allItems,
    vehiclesById,
    clientsByBsaleId,
  });

  const isTruncated =
    rawClients.length >= SEARCH_CLIENTS_LIMIT ||
    matchingClientIds.length > SEARCH_ITEM_CLIENT_IN_LIMIT ||
    headerGuides.length >= SEARCH_GUIDES_LIMIT ||
    matchedItems.length >= SEARCH_ITEMS_LIMIT ||
    missingGuideIds.length > SEARCH_MISSING_GUIDES_LIMIT;

  return {
    guides: rankedGuides,
    totalCount: rankedGuides.length,
    isTruncated,
  };
}

export async function getPortalLatestRouteGuides(): Promise<PortalRouteGuide[]> {
  await requirePortalSystemAdmin();
  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const supabase = await createLogisticaClient();
  const { data: guides, error } = await supabase
    .from('route_guides')
    .select('id, guide_number, guide_date, route_name_snapshot, total_invoices, total_amount')
    .eq('company_id', companyId)
    .eq('status', 'DISPATCHED')
    .order('guide_date', { ascending: false })
    .order('guide_number', { ascending: false })
    .limit(5);

  if (error) throw new Error(`Error cargando últimas guías del Portal: ${error.message}`);

  const guidesWithProfitability = await Promise.all((guides ?? []).map(async guide => {
    const profitability = await getRouteGuideProfitabilityV1(guide.id);
    return {
      id: guide.id,
      guide_number: guide.guide_number,
      guide_date: guide.guide_date,
      route_name_snapshot: guide.route_name_snapshot,
      total_invoices: guide.total_invoices,
      total_amount: guide.total_amount,
      utility: profitability.estimated_gross_profit,
      cost_status: profitability.cost_status,
      cost_coverage_pct: profitability.cost_coverage_pct,
    };
  }));

  return guidesWithProfitability;
}

export async function getRouteGuideById(id: string): Promise<RouteGuide | null> {
  const supabase = await createLogisticaClient();
  
  // Get company_id from user's active session or user's access
  // But RLS on route_guides handles it. We'll explicitly check it returns data.
  const { data: guide, error: guideError } = await supabase
    .from('route_guides')
    .select(`
      id, company_id, guide_number, guide_date, status,
      route_id, route_name_snapshot,
      vehicle_id, vehicle_name_snapshot,
      driver_id, driver_name_snapshot,
      seller_id, seller_name_snapshot,
      dispatcher_id, dispatcher_name_snapshot,
      notes,
      total_invoices, total_amount,
      total_cash_expected, total_check_expected,
      total_credit, total_transfer, total_unknown_payment,
      error_count, duplicate_count,
      version_number
    `)
    .eq('id', id)
    .maybeSingle();

  if (guideError) {
    throw new Error(`Error BD cargando cabecera de la guía: ${guideError.message}`);
  }

  if (!guide) {
    throw new Error(`Guía no encontrada en base de datos. Asegúrese de tener acceso a esta empresa. ID: ${id}`);
  }

  const { data: items, error: itemsError } = await supabase
    .from('route_guide_items')
    .select(`
      id, route_guide_id, line_number, invoice_bsale_id, invoice_number,
      customer_name, customer_address, commune,
      amount, payment_method_original, payment_method_normalized,
      requires_settlement, validation_status, validation_errors,
      notes, settlement_status
    `)
    .eq('route_guide_id', id)
    .order('line_number', { ascending: true });

  if (itemsError) {
    throw new Error(`Error BD cargando ítems de la guía: ${itemsError.message}`);
  }

  return { ...guide, items: items ?? [] } as RouteGuide;
}

export async function getRouteGuidePaymentTypes() {
  const supabase = await createClient();
  const companyId = await getActiveCompanyId();
  if (!companyId) return [];

  const { data, error } = await supabase
    .schema('integraciones')
    .from('bsale_payment_types')
    .select('id, bsale_id, name')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .order('name', { ascending: true });

  if (error || !data) return [];

  const seenNames = new Set<string>();
  return data.flatMap(paymentType => {
    const name = String(paymentType.name ?? '').trim();
    const nameKey = name.toLocaleLowerCase();
    const bsaleId = Number(paymentType.bsale_id);
    if (!name || seenNames.has(nameKey) || !Number.isSafeInteger(bsaleId)) return [];
    seenNames.add(nameKey);
    return [{
      id: paymentType.id,
      bsale_id: bsaleId,
      name,
      normalized: normalizePaymentMethodAdvanced(name).normalized,
      label: name,
    }];
  });
}

export async function getRouteInvoiceDraftRows(invoiceBsaleIds: number[]) {
  const supabase = await createLogisticaClient();
  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');
  const ids = [...new Set(invoiceBsaleIds.filter(Number.isSafeInteger))];
  if (ids.length === 0) return [];
  const { data, error } = await supabase.rpc('get_route_invoice_draft_rows', {
    p_company_id: companyId,
    p_invoice_bsale_ids: ids,
  });
  if (error) throw error;
  if (!data?.success) throw new Error(data?.error || 'No se pudieron cargar las facturas seleccionadas.');
  const items = (data.items ?? []) as RouteGuideItem[];
  const orderMap = new Map(ids.map((id, index) => [id, index]));
  return items.sort((a, b) => {
    const idxA = orderMap.get(Number(a.invoice_bsale_id)) ?? Number.MAX_SAFE_INTEGER;
    const idxB = orderMap.get(Number(b.invoice_bsale_id)) ?? Number.MAX_SAFE_INTEGER;
    return idxA - idxB;
  }).map((item, index) => ({
    ...item,
    line_number: index + 1,
  }));
}

export async function getRouteGuideProfitabilityV1(id: string): Promise<RouteGuideProfitabilityV1> {
  const supabase = await createLogisticaClient();
  const { data, error } = await supabase.rpc('get_route_guide_profitability_v1', {
    p_route_guide_id: id,
  });

  if (error) throw new Error(`Error cargando rentabilidad V1: ${error.message}`);
  return data as RouteGuideProfitabilityV1;
}

export async function getRouteGuidesProfitabilitySummaryV1(
  guideIds: string[]
): Promise<RouteGuideProfitabilitySummaryV1[]> {
  const uniqueGuideIds = [...new Set(guideIds.filter(Boolean))];
  if (uniqueGuideIds.length === 0) return [];

  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para cargar rentabilidad.');

  const supabase = await createLogisticaClient();
  const { data, error } = await supabase.rpc('get_route_guides_profitability_summary_v1', {
    p_company_id: companyId,
    p_route_guide_ids: uniqueGuideIds,
  });

  if (error) throw new Error(`Error cargando resumen de rentabilidad V1: ${error.message}`);
  return (data || []) as RouteGuideProfitabilitySummaryV1[];
}

export async function getRouteGuideCatalogOptions(): Promise<CatalogOptions> {
  const supabase = await createLogisticaClient();

  const [routesRes, vehiclesRes, personnelRes] = await Promise.all([
    supabase.from('delivery_routes').select('id, company_id, route_name, description, is_active').eq('is_active', true).order('route_name'),
    supabase.from('route_vehicles').select('id, company_id, vehicle_name, plate_number, description, is_active').eq('is_active', true).order('vehicle_name'),
    supabase.from('route_personnel').select('id, company_id, person_name, person_type, phone, email, is_active, portal_user_id').eq('is_active', true).order('person_name'),
  ]);

  if (routesRes.error) throw routesRes.error;
  if (vehiclesRes.error) throw vehiclesRes.error;
  if (personnelRes.error) throw personnelRes.error;

  return {
    routes: routesRes.data || [],
    vehicles: vehiclesRes.data || [],
    personnel: personnelRes.data || [],
  };
}

export interface RouteDriverUserOption {
  id: string;
  label: string;
  email: string;
}

export async function getRouteDriverUserOptions(): Promise<RouteDriverUserOption[]> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return [];

  const companyId = await getActiveCompanyId();
  if (!companyId) return [];
  const { data: allowed } = await supabase.rpc('has_permission', {
    p_permission_code: 'logistica.route_catalogs.manage',
  });
  if (allowed !== true) return [];

  const coreAdmin = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { db: { schema: 'core' }, auth: { autoRefreshToken: false, persistSession: false } }
  );
  const { data: access } = await coreAdmin
    .from('user_company_access')
    .select('user_id')
    .eq('company_id', companyId)
    .eq('is_active', true);
  const userIds = (access ?? []).map(item => item.user_id);
  if (userIds.length === 0) return [];

  const admin = createAdminClient();
  const { data } = await admin
    .from('users')
    .select('id, email, nombre, apellido')
    .in('id', userIds)
    .eq('is_active', true)
    .is('deleted_at', null)
    .order('nombre');
  return (data ?? []).map(item => ({
    id: item.id,
    email: item.email,
    label: `${item.nombre} ${item.apellido} (${item.email})`,
  }));
}

export async function linkRouteDriverUser(driverId: string, portalUserId: string | null) {
  const supabase = await createLogisticaClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('Not authenticated');
  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const { data, error } = await supabase.rpc('link_route_driver_user', {
    p_company_id: companyId,
    p_driver_id: driverId,
    p_portal_user_id: portalUserId || null,
  });
  if (error) throw error;
  if (!data?.success) throw new Error(data?.error || 'No se pudo vincular el conductor.');
  return data;
}

// ---- Catalog Inline Creations ---------------------------------------------

export async function createRouteVehicleInline(vehicleName: string) {
  const supabase = await createLogisticaClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) throw new Error('Not authenticated');

  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const { data, error } = await supabase.rpc('create_route_vehicle_inline', {
    p_company_id: companyId,
    p_vehicle_name: vehicleName,
    p_user_id: userData.user.id,
  });

  if (error) throw error;
  if (!data?.success) throw new Error(data?.error || 'Error creando vehículo');
  return data.id as string;
}

export async function createDeliveryRouteInline(routeName: string) {
  const supabase = await createLogisticaClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) throw new Error('Not authenticated');

  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const { data, error } = await supabase.rpc('create_delivery_route_inline', {
    p_company_id: companyId,
    p_route_name: routeName,
    p_user_id: userData.user.id,
  });

  if (error) throw error;
  if (!data?.success) throw new Error(data?.error || 'Error creando ruta');
  return data.id as string;
}

export async function createRoutePersonInline(personName: string, personType: RoutePersonnelType) {
  const supabase = await createLogisticaClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) throw new Error('Not authenticated');

  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const { data, error } = await supabase.rpc('create_route_person_inline', {
    p_company_id: companyId,
    p_person_name: personName,
    p_person_type: personType,
    p_user_id: userData.user.id,
  });

  if (error) throw error;
  if (!data?.success) throw new Error(data?.error || 'Error creando personal');
  return data.id as string;
}

// ---- Draft / Dispatch Actions --------------------------------------------

export async function saveRouteGuideDraft(
  guideId: string | null,
  guideData: any,
  itemsData: any[]
): Promise<SaveRouteGuideDraftResult> {
  const supabase = await createLogisticaClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) throw new Error('Not authenticated');

  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  // For invoice-backed rows, never trust commercial values from the browser.
  // Resolve them again through the authenticated read contract before writing.
  const invoiceIds = [...new Set(itemsData
    .map(item => Number(item.invoice_bsale_id))
    .filter(Number.isSafeInteger))];
  let authoritativeItems = itemsData;
  if (!guideId && invoiceIds.length > 0) {
    const canonicalItems = await getRouteInvoiceDraftRows(invoiceIds);
    const byId = new Map(canonicalItems.map(item => [Number(item.invoice_bsale_id), item]));
    authoritativeItems = itemsData.map(item => {
      const canonical = byId.get(Number(item.invoice_bsale_id));
      return canonical ? { ...canonical, line_number: item.line_number, notes: item.notes || '' } : item;
    });
    if (authoritativeItems.some(item => Number.isSafeInteger(Number(item.invoice_bsale_id)) && !byId.has(Number(item.invoice_bsale_id)))) {
      throw new Error('Una o más facturas seleccionadas ya no están disponibles para crear la guía.');
    }
  }

  if (guideId) {
    // UPDATE existing draft
    const { data, error } = await supabase.rpc('update_route_guide_draft', {
      p_company_id: companyId,
      p_guide_id: guideId,
      p_guide_data: guideData,
      p_items_data: authoritativeItems,
      p_user_id: userData.user.id,
    });
    if (error) throw error;
    if (!data?.success) throw new Error(data?.error || 'Error actualizando borrador');
    return {
      id: guideId,
      guide_number: guideData.guide_number || '',
      status: 'DRAFT',
      warnings: (data.warnings || []) as RouteSaveDuplicateWarning[],
    };
  } else {
    // CREATE new draft
      if (invoiceIds.length > 0) {
        const { data, error } = await supabase.rpc('create_route_guide_draft_from_invoices', {
          p_company_id: companyId,
          p_guide_data: guideData,
          p_invoice_bsale_ids: invoiceIds,
          p_user_id: userData.user.id,
        });
        if (error) throw error;
        if (!data?.success) throw new Error(data?.error || 'Error creando borrador');
        return {
          id: data.id as string,
          guide_number: data.guide_number as string,
          status: 'DRAFT',
          warnings: (data.warnings || []) as RouteSaveDuplicateWarning[],
        };
      }
    const verification = await syncBsaleDocumentsForRouteGuide({
      company_id: companyId,
      invoice_numbers: authoritativeItems.map(item => String(item.invoice_number ?? '').trim()).filter(Boolean),
    });
    if (!verification.success || verification.ready !== verification.requested || verification.documents.some(item => item.status !== 'READY')) {
      throw new Error('No fue posible verificar todas las facturas en Bsale.');
    }
    const { data, error } = await supabase.rpc('create_route_guide_draft', {
      p_company_id: companyId,
      p_guide_data: guideData,
      p_items_data: authoritativeItems,
      p_user_id: userData.user.id,
    });
    if (error) throw error;
    if (!data?.success) throw new Error(data?.error || 'Error creando borrador');
    return {
      id: data.id as string,
      guide_number: data.guide_number as string,
      status: 'DRAFT',
      warnings: (data.warnings || []) as RouteSaveDuplicateWarning[],
    };
  }
}

export async function dispatchRouteGuideAction(guideId: string): Promise<DispatchRouteGuideResult> {
  const supabase = await createLogisticaClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) throw new Error('Not authenticated');

  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const { data, error } = await supabase.rpc('dispatch_route_guide', {
    p_company_id: companyId,
    p_guide_id: guideId,
    p_user_id: userData.user.id,
  });

  if (error) throw error;
  if (!data?.success) {
    // Attach duplicates to the error object so the UI can render detail
    const err: any = new Error(data?.error || 'Error despachando guía');
    err.duplicates = (data?.duplicates || []) as RouteDuplicateInvoice[];
    throw err;
  }

  return {
    id: guideId,
    status: 'DISPATCHED',
    warnings: [],
  };
}

export async function deleteRouteGuideDraftAction(guideId: string) {
  const supabase = await createLogisticaClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) throw new Error('Not authenticated');

  const { error } = await supabase.rpc('delete_route_guide_draft', {
    p_guide_id: guideId,
    p_user_id: userData.user.id,
  });

  if (error) throw error;
  return true;
}

export interface EditRouteGuideResult {
  version_number: number;
  totals: Record<string, number>;
  items_added: unknown[];
  items_modified: unknown[];
  items_deleted: unknown[];
  replayed: boolean;
}

export async function editRouteGuideUnsettled(
  guideId: string,
  header: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
  reason: string,
  expectedVersion: number
): Promise<EditRouteGuideResult> {
  const supabase = await createLogisticaClient();
  const companyId = await getActiveCompanyId();
  if (!companyId) throw new Error('No se encontró empresa activa para el usuario.');

  const idempotencyKey = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const { data, error } = await supabase.rpc('edit_route_guide_unsettled', {
    p_company_id: companyId,
    p_route_guide_id: guideId,
    p_expected_version: expectedVersion,
    p_header: header,
    p_items: items,
    p_reason: reason,
    p_idempotency_key: idempotencyKey,
  });

  if (error) {
    const err = new Error(error.message || 'No se pudo editar la guía de ruta.') as Error & { code?: string };
    err.code = error.code;
    throw err;
  }

  return {
    version_number: data?.version_number ?? expectedVersion,
    totals: data?.totals ?? {},
    items_added: data?.items_added ?? [],
    items_modified: data?.items_modified ?? [],
    items_deleted: data?.items_deleted ?? [],
    replayed: data?.replayed ?? false,
  };
}
