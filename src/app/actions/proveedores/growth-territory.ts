"use server";

import { getActiveCompanyId } from "@/app/actions/companies";
import {
  adqQuery,
  integQuery,
} from "@/app/actions/comercial/analysis/utils";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { createGrowthPerf } from "@/modules/proveedores/lib/growth-perf";
import {
  aggregateGrowthCommuneComparison,
  aggregateGrowthCommuneAnalysis,
  aggregateGrowthViews,
  getGrowthWindowsForRange,
  validGrowthDate,
  type GrowthCommuneComparison,
  type GrowthCustomerDetail,
  type GrowthMovement,
  type GrowthTerritoryResult,
  type GrowthZone,
} from "@/modules/proveedores/lib/growth-territory";
import { commercialDocumentEffect } from "@/modules/proveedores/lib/territorial-sales";
import {
  classifyCommercialTerritory,
  normalizeRut,
  normKey,
} from "@/modules/proveedores/lib/territorial-sales";

type Doc = {
  bsale_id: number;
  document_type_id: number;
  emission_date: string;
  client_id: number | null;
  raw_json: { municipality?: string } | null;
};
type Client = {
  bsale_client_id: number;
  code: string | null;
  code_clean: string | null;
  business_name: string | null;
  company: string | null;
  first_name: string | null;
  last_name: string | null;
  commune: string | null;
  district: string | null;
};
type Product = {
  sku: string;
  description: string | null;
  bsale_variant_id: number | null;
};
type Detail = {
  bsale_id: number;
  bsale_document_id: number;
  variant_code: string | null;
  variant_id: number | null;
  quantity: number | string | null;
  net_amount: number | string | null;
};
const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
const canonicalRut = (value: unknown) =>
  normalizeRut(value)?.replace(/^0+(?=\d)/, "") ?? null;

function sortTerritoryResult(result: GrowthTerritoryResult): GrowthTerritoryResult {
  return {
    ...result,
    skuCodes: [...result.skuCodes].sort((a, b) => a.localeCompare(b, "es")),
    communes: [...result.communes].sort((a, b) => a.name.localeCompare(b.name, "es")),
  };
}

function sortOverviewViews(
  views: Record<GrowthZone, GrowthTerritoryResult>,
): Record<GrowthZone, GrowthTerritoryResult> {
  return {
    NORTE: sortTerritoryResult(views.NORTE),
    SUR: sortTerritoryResult(views.SUR),
    AMBOS: sortTerritoryResult(views.AMBOS),
  };
}

function sortComparison(
  comparison: GrowthCommuneComparison | null,
): GrowthCommuneComparison | null {
  if (!comparison) return null;
  return {
    ...comparison,
    periods: comparison.periods.map((period) => ({
      ...period,
      clients: [...period.clients].sort(
        (a, b) => b.net - a.net || a.name.localeCompare(b.name, "es"),
      ),
    })) as GrowthCommuneComparison["periods"],
  };
}

function sortCustomerDetail(
  customer: GrowthCustomerDetail | null,
): GrowthCustomerDetail | null {
  if (!customer) return null;
  return {
    ...customer,
    products: [...customer.products].sort(
      (a, b) => b.net - a.net || a.sku.localeCompare(b.sku, "es"),
    ),
  };
}

export async function getGrowthTerritory(params: {
  supplierId: string;
  dateFrom: string;
  dateTo: string;
  communeKey?: string | null;
  zone?: GrowthZone;
  customerKey?: string | null;
  analysisCommuneKey?: string | null;
  totalComparison?: boolean;
  totalPage?: { period: "firstSemester" | "secondSemester" | "recent"; page: number; search: string; sort: "net_desc" | "net_asc" | "name_asc" | "name_desc" | "units_desc" | "units_asc" };
}): Promise<
  | {
      ok: true;
      data: Record<GrowthZone, GrowthTerritoryResult>;
      comparison: GrowthCommuneComparison | null;
      customer: GrowthCustomerDetail | null;
      communeAnalysis: GrowthTerritoryResult | null;
      totalPage?: import("@/modules/proveedores/lib/growth-territory").GrowthTotalPage;
    }
  | { ok: false; error: string }
> {
  const { supplierId, dateFrom, dateTo } = params;
  if (params.totalPage && (!params.totalComparison || !["firstSemester", "secondSemester", "recent"].includes(params.totalPage.period) ||
    !Number.isSafeInteger(params.totalPage.page) || params.totalPage.page < 0 || params.totalPage.page > 100000 ||
    typeof params.totalPage.search !== "string" || params.totalPage.search.length > 100 ||
    !["net_desc", "net_asc", "name_asc", "name_desc", "units_desc", "units_asc"].includes(params.totalPage.sort)))
    return { ok: false, error: "Página de comparación inválida." };
  if (
    !supplierId ||
    !validGrowthDate(dateFrom) ||
    !validGrowthDate(dateTo) ||
    dateFrom > dateTo
  )
    return { ok: false, error: "Proveedor o período inválidos." };
  const perf = createGrowthPerf(process.env.NODE_ENV !== "production" && process.env.GROWTH_PERF === "1", params.customerKey ? "customer" : params.communeKey ? "comparison" : params.analysisCommuneKey ? "commune" : "overview");
  const fetchAll = perf.fetchAll;
  try {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await perf.measure(() => supabase.auth.getUser());
  if (authError || !user) return { ok: false, error: "Sesión no autenticada." };
  const admin = createAdminClient();
  const { data: permissions, error: permissionError } = await perf.measure(() => admin.rpc(
    "get_user_permissions",
    { p_user_id: user.id },
  ));
  if (permissionError)
    return { ok: false, error: "No se pudieron verificar los permisos." };
  const codes = new Set(
    ((permissions ?? []) as { permission_code: string }[]).map(
      (p) => p.permission_code,
    ),
  );
  const isAdmin = codes.has("system.admin");
  if (
    !(isAdmin || codes.has("adquisiciones.suppliers.view")) ||
    !(
      isAdmin ||
      codes.has("module.analisis-comercial.view") ||
      codes.has("module.comercial.view")
    )
  )
    return { ok: false, error: "Permisos comerciales insuficientes." };
  const companyId = await perf.measure(() => getActiveCompanyId(user));
  if (!companyId) return { ok: false, error: "Seleccione una empresa activa." };
  try {
    const { data: supplier, error: supplierError } = await perf.measure(() => adqQuery("suppliers")
      .select("id")
      .eq("company_id", companyId)
      .eq("id", supplierId)
      .maybeSingle());
    if (supplierError) throw supplierError;
    if (!supplier)
      return {
        ok: false,
        error: "Proveedor no encontrado en la empresa activa.",
      };
    const { data: company, error: companyError } = await perf.measure(() => admin
      .schema("core")
      .from("companies")
      .select("rut")
      .eq("id", companyId)
      .maybeSingle());
    if (companyError) throw companyError;
    const internalRuts = new Set(
      ["76717676-7", canonicalRut(company?.rut)].filter(Boolean),
    );
    const internalRutList = [...internalRuts].filter((value): value is string =>
      Boolean(value),
    );
    const windows = getGrowthWindowsForRange(dateFrom, dateTo);
    const comparisonRecentFrom =
      windows.recent.from >= windows.secondSemester.from
        ? windows.recent.from
        : windows.secondSemester.from;
    if (params.totalComparison) {
      const { data: totalData, error: totalError } = await perf.measure(() =>
        admin.schema("public").rpc("proveedores_growth_total_comparison_v1", {
          p_company_id: companyId, p_supplier_id: supplierId,
          p_first_from: windows.firstSemester.from, p_first_to: windows.firstSemester.to,
          p_second_from: windows.secondSemester.from, p_second_to: windows.secondSemester.to,
          p_recent_from: comparisonRecentFrom, p_internal_ruts: internalRutList,
          ...(params.totalPage ? { p_period: params.totalPage.period, p_page: params.totalPage.page, p_search: params.totalPage.search, p_sort: params.totalPage.sort } : {}),
        }),
      );
      if (totalError) {
        if (totalError.code === "PGRST202" || totalError.code === "42883")
          return { ok: false, error: "La comparación total requiere la RPC preparada en la migración local." };
        throw totalError;
      }
      return {
        ok: true,
        data: aggregateGrowthViews([], windows.firstSemester.from, dateTo, windows.recent.from),
        comparison: params.totalPage ? null : (totalData as GrowthCommuneComparison | null) ?? null,
        ...(params.totalPage ? { totalPage: totalData as import("@/modules/proveedores/lib/growth-territory").GrowthTotalPage } : {}),
        customer: null,
        communeAnalysis: null,
      };
    }
    if (process.env.PROVEEDORES_GROWTH_SQL === "1") {
      const emptyViews = () =>
        aggregateGrowthViews(
          [],
          windows.firstSemester.from,
          dateTo,
          windows.recent.from,
        );
      if (params.customerKey) {
        const { data: customerData, error: customerError } = await perf.measure(
          () =>
            admin.schema("public").rpc("proveedores_growth_customer_v1", {
              p_company_id: companyId,
              p_supplier_id: supplierId,
              p_first_from: windows.firstSemester.from,
              p_to: dateTo,
              p_second_from: windows.secondSemester.from,
              p_recent_from: comparisonRecentFrom,
              p_customer_key: params.customerKey,
              p_internal_ruts: internalRutList,
            }),
        );
        if (customerError) throw customerError;
        return perf.aggregate(() => ({
          ok: true,
          data: emptyViews(),
          comparison: null,
          customer: sortCustomerDetail(
            (customerData as GrowthCustomerDetail | null) ?? null,
          ),
          communeAnalysis: null,
        }));
      }
      if (params.communeKey) {
        const { data: comparisonData, error: comparisonError } =
          await perf.measure(() =>
            admin.schema("public").rpc("proveedores_growth_comparison_v1", {
              p_company_id: companyId,
              p_supplier_id: supplierId,
              p_first_from: windows.firstSemester.from,
              p_first_to: windows.firstSemester.to,
              p_second_from: windows.secondSemester.from,
              p_second_to: windows.secondSemester.to,
              p_recent_from: comparisonRecentFrom,
              p_commune_key: params.communeKey,
              p_internal_ruts: internalRutList,
            }),
          );
        if (comparisonError) throw comparisonError;
        return perf.aggregate(() => ({
          ok: true,
          data: emptyViews(),
          comparison: sortComparison(
            (comparisonData as GrowthCommuneComparison | null) ?? null,
          ),
          customer: null,
          communeAnalysis: null,
        }));
      }
      if (params.analysisCommuneKey) {
        const { data: communeData, error: communeError } = await perf.measure(
          () =>
            admin.schema("public").rpc("proveedores_growth_commune_analysis_v1", {
              p_company_id: companyId,
              p_supplier_id: supplierId,
              p_from: windows.firstSemester.from,
              p_to: windows.secondSemester.to,
              p_recent_from: windows.recent.from,
              p_commune_key: params.analysisCommuneKey,
              p_zone: params.zone ?? "AMBOS",
              p_internal_ruts: internalRutList,
            }),
        );
        if (communeError) throw communeError;
        return perf.aggregate(() => ({
          ok: true,
          data: emptyViews(),
          comparison: null,
          customer: null,
          communeAnalysis: communeData
            ? sortTerritoryResult(communeData as GrowthTerritoryResult)
            : null,
        }));
      }
      const { data: overviewData, error: overviewError } = await perf.measure(
        () =>
          admin.schema("public").rpc("proveedores_growth_overview_v1", {
            p_company_id: companyId,
            p_supplier_id: supplierId,
            p_from: windows.firstSemester.from,
            p_to: dateTo,
            p_recent_from: windows.recent.from,
            p_internal_ruts: internalRutList,
          }),
      );
      if (overviewError) throw overviewError;
      return perf.aggregate(() => ({
        ok: true,
        data: sortOverviewViews(
          (overviewData as Record<GrowthZone, GrowthTerritoryResult> | null) ??
            emptyViews(),
        ),
        comparison: null,
        customer: null,
        communeAnalysis: null,
      }));
    }
    const { data: children, error: childError } = await perf.measure(() => adqQuery("suppliers")
      .select("id")
      .eq("company_id", companyId)
      .eq("parent_supplier_id", supplierId)
      .eq("is_active", true));
    if (childError) throw childError;
    const supplierIds = [
      supplierId,
      ...((children ?? []) as { id: string }[]).map((row) => row.id),
    ];
    const mappings = await fetchAll<{ sku: string | null }>(
      adqQuery("product_supplier_mappings")
        .select("sku")
        .eq("company_id", companyId)
        .in("supplier_id", supplierIds)
        .eq("is_active", true)
        .order("sku"),
    );
    const skus = [
      ...new Set(
        mappings
          .map((row) => row.sku?.trim())
          .filter((sku): sku is string => Boolean(sku)),
      ),
    ];
    if (!skus.length)
      return {
        ok: true,
        data: aggregateGrowthViews(
          [],
          windows.firstSemester.from,
          dateTo,
          windows.recent.from,
        ),
        comparison: null,
        customer: null,
        communeAnalysis: params.analysisCommuneKey ? aggregateGrowthCommuneAnalysis([], windows, params.analysisCommuneKey, params.zone ?? "AMBOS") : null,
      };
    const products: Product[] = [];
    for (const batch of chunks(skus, 150))
      products.push(
        ...(await fetchAll<Product>(
          adqQuery("products")
            .select("sku,description, bsale_variant_id")
            .eq("company_id", companyId)
            .in("sku", batch)
            .order("sku"),
        )),
      );
    const skuSet = new Set(skus);
    const variants = new Map(
      products
        .filter((p) => p.bsale_variant_id)
        .map((p) => [Number(p.bsale_variant_id), p.sku]),
    );
    const productNames = new Map(
      products.map((product) => [
        product.sku,
        product.description?.trim() || product.sku,
      ]),
    );
    // Restringir primero al catálogo del proveedor; deduplicar líneas encontradas por código e ID.
    const detailMap = new Map<number, Detail>();
    const detailFields =
      "bsale_id,bsale_document_id,variant_code,variant_id,quantity,net_amount";
    if (process.env.PROVEEDORES_GROWTH_DETAILS_RPC === "1") {
      const rows = await fetchAll<Detail>(
        admin.rpc("proveedores_growth_details_v1", {
          p_company_id: companyId,
          p_skus: skus,
          p_variant_ids: [...variants.keys()],
        }).order("bsale_id"),
      );
      rows.forEach((row) => detailMap.set(Number(row.bsale_id), row));
    } else {
    for (const batch of chunks(skus, 150)) {
      const rows = await fetchAll<Detail>(
        integQuery("bsale_document_details")
          .select(detailFields)
          .eq("company_id", companyId)
          .in("variant_code", batch)
          .order("bsale_id"),
      );
      rows.forEach((row) => detailMap.set(Number(row.bsale_id), row));
    }
    for (const batch of chunks([...variants.keys()], 150)) {
      const rows = await fetchAll<Detail>(
        integQuery("bsale_document_details")
          .select(detailFields)
          .eq("company_id", companyId)
          .in("variant_id", batch)
          .order("bsale_id"),
      );
      rows.forEach((row) => detailMap.set(Number(row.bsale_id), row));
    }
    }
    const details = [...detailMap.values()];
    // Historial observado hasta el fin del período para distinguir actividad e incorporación.
    const docIds = [
      ...new Set(
        details.map((row) => Number(row.bsale_document_id)).filter(Boolean),
      ),
    ];
    const docs: Doc[] = [];
    for (const batch of chunks(docIds, 150))
      docs.push(
        ...(await fetchAll<Doc>(
          integQuery("bsale_documents")
            .select(
              "bsale_id,document_type_id,emission_date,client_id,raw_json",
            )
            .eq("company_id", companyId)
            .eq("state", 0)
            .in("document_type_id", [1, 2, 5])
            .lte("emission_date", dateTo)
            .in("bsale_id", batch)
            .order("bsale_id"),
        )),
      );
    const relevant = details.flatMap((detail) => {
      const code = detail.variant_code?.trim();
      const sku =
        code && skuSet.has(code)
          ? code
          : variants.get(Number(detail.variant_id));
      return sku ? [{ detail, sku }] : [];
    });
    const relevantIds = new Set(
      relevant.map((row) => Number(row.detail.bsale_document_id)),
    );
    const relevantDocs = docs.filter((doc) =>
      relevantIds.has(Number(doc.bsale_id)),
    );
    const clientIds = [
      ...new Set(
        relevantDocs.map((doc) => Number(doc.client_id)).filter(Boolean),
      ),
    ];
    const clients: Client[] = [];
    for (const batch of chunks(clientIds, 150))
      clients.push(
        ...(await fetchAll<Client>(
          integQuery("bsale_clients")
            .select(
              "bsale_client_id,code,code_clean,business_name,company,first_name,last_name,commune,district",
            )
            .eq("company_id", companyId)
            .in("bsale_client_id", batch)
            .order("bsale_client_id"),
        )),
      );
    const clientMap = new Map(
      clients.map((client) => [Number(client.bsale_client_id), client]),
    );
    const ncIds = relevantDocs
      .filter((d) => d.document_type_id === 2)
      .map((d) => d.bsale_id);
    const refs: {
      bsale_document_id: number;
      referenced_document_id: number;
      reference_code: string | null;
    }[] = [];
    for (const batch of chunks(ncIds, 150))
      refs.push(
        ...(await fetchAll<{
          bsale_document_id: number;
          referenced_document_id: number;
          reference_code: string | null;
        }>(
          integQuery("bsale_document_references")
            .select("bsale_document_id,referenced_document_id,reference_code")
            .eq("company_id", companyId)
            .in("bsale_document_id", batch)
            .order("bsale_document_id"),
        )),
      );
    const refIds = [
      ...new Set(
        refs.map((ref) => Number(ref.referenced_document_id)).filter(Boolean),
      ),
    ];
    const refDocs: { bsale_id: number; document_type_id: number }[] = [];
    for (const batch of chunks(refIds, 150))
      refDocs.push(
        ...(await fetchAll<{ bsale_id: number; document_type_id: number }>(
          integQuery("bsale_documents")
            .select("bsale_id,document_type_id")
            .eq("company_id", companyId)
            .in("bsale_id", batch)
            .order("bsale_id"),
        )),
      );
    const excludedRefs = new Set(
      refDocs
        .filter((doc) => [7, 23].includes(Number(doc.document_type_id)))
        .map((doc) => Number(doc.bsale_id)),
    );
    const excludedNc = new Set(
      refs
        .filter((ref) => excludedRefs.has(Number(ref.referenced_document_id)))
        .map((ref) => Number(ref.bsale_document_id)),
    );
    const referenceCodeByNc = new Map(
      refs.map((ref) => [Number(ref.bsale_document_id), ref.reference_code]),
    );
    const docMap = new Map(
      relevantDocs.map((doc) => [Number(doc.bsale_id), doc]),
    );
    const movements: GrowthMovement[] = [];
    for (const { detail, sku } of relevant) {
      const doc = docMap.get(Number(detail.bsale_document_id));
      if (!doc || excludedNc.has(Number(doc.bsale_id))) continue;
      const client = clientMap.get(Number(doc.client_id));
      const rut = canonicalRut(client?.code || client?.code_clean);
      if (rut && internalRuts.has(rut)) continue;
      const rawCommune =
        client?.commune || client?.district || doc.raw_json?.municipality;
      const communeKey = normKey(rawCommune);
      const missing = [
        "",
        "SIN COMUNA",
        "DESCONOCIDA",
        "DESCONOCIDO",
        "NO INFORMADA",
        "NO INFORMADO",
        "N/A",
        "S/I",
        "SIN INFORMACION",
      ];
      const commune = missing.includes(communeKey)
        ? null
        : communeKey === "GRANERO"
          ? "Graneros"
          : rawCommune;
      const territory = classifyCommercialTerritory({
        commune,
        clientRut: rut,
        sku,
      });
      const effect = commercialDocumentEffect(
        Number(doc.document_type_id),
        referenceCodeByNc.get(Number(doc.bsale_id)),
      );
      if (!effect) continue;
      const net = (Number(detail.net_amount) || 0) * effect.amountSign;
      const clientName =
        client?.business_name?.trim() ||
        client?.company?.trim() ||
        [client?.first_name, client?.last_name]
          .filter(Boolean)
          .join(" ")
          .trim() ||
        rut ||
        (doc.client_id
          ? `Cliente ${doc.client_id}`
          : "Cliente sin identificación");
      movements.push({
        date: doc.emission_date,
        zone: territory.zone,
        communeKey: territory.communeKey,
        commune: territory.commune || "Sin comuna informada",
        buyerKey: rut || (doc.client_id ? `client:${doc.client_id}` : null),
        clientName,
        sku,
        productName: productNames.get(sku),
        net,
        units: (Number(detail.quantity) || 0) * effect.unitsSign,
        commercialUnitsUncertain: effect.unitsUncertain,
        purchase: effect.unitsSign === 1 && net > 0,
      });
    }
    let customer: GrowthCustomerDetail | null = null;
    if (params.customerKey) {
      const customerRows = movements.filter(
        (row) =>
          row.buyerKey === params.customerKey &&
          row.date >= windows.firstSemester.from &&
          row.date <= dateTo,
      );
      if (customerRows.length) {
        const firstPurchase =
          movements
            .filter(
              (row) => row.buyerKey === params.customerKey && row.purchase,
            )
            .sort((a, b) => a.date.localeCompare(b.date))[0]?.date ?? "";
        const productMap = new Map<
          string,
          GrowthCustomerDetail["products"][number]
        >();
        for (const row of customerRows) {
          const product = productMap.get(row.sku) ?? {
            sku: row.sku,
            name: row.productName ?? row.sku,
            periods: [
              { units: 0, net: 0 },
              { units: 0, net: 0 },
              { units: 0, net: 0 },
            ],
            units: 0,
            net: 0,
          };
          if (row.date < windows.secondSemester.from) {
            product.periods[0].units += row.units;
            product.periods[0].net += row.net;
          } else {
            product.periods[1].units += row.units;
            product.periods[1].net += row.net;
            if (row.date >= windows.recent.from) {
              product.periods[2].units += row.units;
              product.periods[2].net += row.net;
            }
          }
          product.units += row.units;
          product.net += row.net;
          productMap.set(row.sku, product);
        }
        customer = {
          buyerKey: params.customerKey,
          name: customerRows[0].clientName,
          commune: customerRows[0].commune,
          recent: firstPurchase >= windows.recent.from,
          units: customerRows.reduce((sum, row) => sum + row.units, 0),
          net: customerRows.reduce((sum, row) => sum + row.net, 0),
          skuCount: productMap.size,
          products: [...productMap.values()].sort(
            (a, b) => b.net - a.net || a.sku.localeCompare(b.sku, "es"),
          ),
        };
      }
    }
    return perf.aggregate(() => ({
      ok: true,
      data: aggregateGrowthViews(
        movements,
        windows.firstSemester.from,
        dateTo,
        windows.recent.from,
      ),
      comparison: params.communeKey
        ? aggregateGrowthCommuneComparison(
            movements,
            windows,
            params.communeKey,
          )
        : null,
      customer,
      communeAnalysis: params.analysisCommuneKey
        ? aggregateGrowthCommuneAnalysis(movements, windows, params.analysisCommuneKey, params.zone ?? "AMBOS")
        : null,
    }));
  } catch (error) {
    console.error("getGrowthTerritory", error);
    return {
      ok: false,
      error: "No se pudo consultar el desarrollo territorial.",
    };
  }
  } finally { perf.finish(); }
}
