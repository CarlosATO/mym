# Handover — Inteligencia comercial (Proveedores v1)

**Fecha de cierre v1:** 2026-12-15
**Estado:** Cerrado y validado visual y funcionalmente en producción por Carlos.
**URL productiva:** `https://mym.datix.cl/dashboard/proveedores` (y acceso desde `https://mym.datix.cl/dashboard`).

---

## 1. Despliegue definitivo en producción

| Concepto | Valor |
| :--- | :--- |
| **Commit principal (módulo Proveedores)** | `6bf9266006799905f9ee9efefa03b5cc42d1761c` (`feat(proveedores): publicar inteligencia comercial con crecimiento, compras, stock y ranking optimizado`) |
| **Despliegue Railway principal** | `9ef4aa51-3160-4b6c-8791-5bc5e1811239` (`SUCCESS`) |
| **Commit correctivo (navegación e inicio)** | `56e50987c854a630af932017e565fcb4c2af3b3a` (`fix(proveedores): restaurar acceso en navegación principal e inicio`) |
| **Despliegue Railway definitivo** | `a10f92c7-838e-4698-a349-10f4a4c9cbfc` (`SUCCESS`) |
| **Variable de entorno en Railway (`mym` / `production`)** | `PROVEEDORES_GROWTH_SQL=1` (`PROVEEDORES_GROWTH_DETAILS_RPC` y `GROWTH_PERF` desactivadas) |

---

## 2. Funcionalidades publicadas y aprobadas (v1)

1. **Navegación y estructura del módulo:**
   * Acceso integrado en barra superior (`AppTopbar`) y pantalla de inicio (`/dashboard`), respetando permisos `adquisiciones.suppliers.view` o `system.admin`.
   * Sidebar simplificado con la entrada **Inteligencia comercial** (`visibleInSidebar: true` en [navigation.ts](file:///Users/carlosalegria/Desktop/Dist.%20MyM/src/modules/proveedores/lib/navigation.ts)).
   * Tarjeta superior unificada con **selector maestro de proveedor** y **fecha de corte** compartidos entre pestañas internas: **Crecimiento comercial** y **Compras y stock**.
2. **Pestaña Crecimiento comercial:**
   * KPI de crecimiento, fidelidad/continuidad, ventas zonificadas, cartografía territorial real (comunas y zonas Norte / Sur / Gerencia / Sin clasificar) e interacciones territoriales con detalle comercial bajo demanda.
3. **Pestaña Compras y stock:**
   * Distribución 60/40: gráfico evolutivo compacto (izquierda) y tarjeta **Desempeño por producto** (derecha).
   * Gráfico con 3 series (compras netas, ventas netas y utilidad, expresadas en millones sobre las líneas y con tooltip exacto) + franjas verticales rojas translúcidas de quiebres observados con detalle contextual (inicio, término, duración en días y SKU afectados).
   * Filtros **12M** y trimestrales (**T1–T4**) manteniendo la posición estable de las tarjetas y del gráfico.
   * Ranking interactivo de productos con búsqueda por SKU o descripción, ordenamiento por columnas, encabezado fijo, desplazamiento vertical y selección de SKU individual (actualizando gráfico, KPIs y quiebres del SKU, con opción **Ver consolidado**).
   * Exclusión consistente del registro de prueba confirmado (`CONFIRMED_TEST_PRODUCT_IDS`: SKU 11 «Prueba 2», UUID `b63ed5b6-2cd5-48f2-b9bc-746962e2484a`).

---

## 3. Migraciones aplicadas y registradas en Supabase

Todas las migraciones activas están registradas en `supabase_migrations.schema_migrations`:

1. `20261215100000_proveedores_growth_specialized_v1.sql` — RPCs especializadas de Crecimiento comercial (`proveedores_growth_overview_v1`, `proveedores_growth_commune_analysis_v1`, `proveedores_growth_comparison_v1`, `proveedores_growth_customer_v1`).
2. `20261215110000_proveedores_purchases_sales_series_v1.sql` — RPC consolidada y por SKU de serie mensual de compras, ventas, utilidad y quiebres (`proveedores_purchases_sales_series_v1`).
3. `20261215120000_proveedores_stock_break_intervals_12m_v1.sql` — Modelo independiente de quiebres históricos 12M (`bsale_stock_break_intervals_12m` + refresco incremental conectado a `bsale-sync.ts`). Preserva íntegramente el modelo previo de 60 días (`bsale_stock_break_intervals_60d`).
4. `20261215130000_proveedores_product_ranking_v1.sql` — RPC consolidada de ranking por producto (`proveedores_product_ranking_v1`).

**Propuesta documental no aplicada:**
* [20261215090000_proveedores_growth_details_v1.sql](file:///Users/carlosalegria/Desktop/Dist.%20MyM/docs/proveedores/20261215090000_proveedores_growth_details_v1.sql) permanece archivada fuera de `supabase/migrations/` (no requerida mientras `PROVEEDORES_GROWTH_SQL=1` esté activa).

---

## 4. Arquitectura de precarga, caché y optimización SQL

* **Consultas especializadas en PostgreSQL:** Agregaciones y filtros ejecutados en servidor mediante RPCs acotadas (`SECURITY INVOKER`, `SET search_path = ''`, permisos mínimos) e índices de soporte, evitando transferencias masivas hacia Next.js.
* **Controlador de caché y precarga ([growth-prefetch.ts](file:///Users/carlosalegria/Desktop/Dist.%20MyM/src/modules/proveedores/lib/growth-prefetch.ts)):**
  * Caché de sesión acotada con límite LRU (`maxEntries = 60` por defecto) y TTL conservador (`ttlMs = 5 minutos` por defecto), aislada por clave de contexto (empresa, usuario, permisos, proveedor, período/corte, zona y comuna) e invalidada ante cambios de versión de sincronización Bsale (`latestSync`).
  * Deduplicación de solicitudes en curso (`in-flight`) compartida entre navegación efectiva y precarga.
  * Cola de precarga con **concurrencia 1**, cancelación y descarte de respuestas obsoletas por `epoch` al cambiar de proveedor o corte, y degradación automática ante lentitud (`slowThresholdMs = 2500 ms`) o errores consecutivos (`maxConsecutiveErrors = 2`).
* **Estrategia desde el selector maestro:**
  * Prioriza la carga de la pestaña visible.
  * Precarga en segundo plano la información principal de la pestaña inactiva (permitiendo cambio instantáneo entre pestañas).
  * En **Compras y stock**, precarga selectivamente hasta 3 SKU principales por ventas y bajo hover para los demás SKU.
  * Cambio entre **12M** y **T1–T4** resuelto en cliente sobre la serie ya cargada, sin consultas adicionales.

---

## 5. Resultados de rendimiento

* **Validación en producción y pre-publicación:**
  * Compilación productiva (`npm run build`) y verificación de tipos (`npm run typecheck`) en `EXIT 0`.
  * Validación visual y funcional en producción (`https://mym.datix.cl/dashboard/proveedores`) aprobada por Carlos con experiencia rápida, fluida y cambio instantáneo entre pestañas.
  * Validación previa en Supabase real con proveedores de distinto volumen (`ATOMPET`, `LUDIPEK`, `TOPK9`, `MARBEN PETS`) y en PostgreSQL 15 aislado para equivalencia RPC vs. fallback y cálculo incremental de quiebres 12M.

---

## 6. Metodologías vigentes y limitaciones conocidas

* **Ventas netas sin IVA:** Documentos comerciales emitidos (facturas/boletas según reglas vigentes, menos notas de crédito aplicables), consolidado empresa sin filtros territoriales en Compras y stock, y con clasificación territorial en Crecimiento comercial. Se diferencia un mes sin movimientos observados (sin dato) de un mes con movimientos que suman cero (`0`). Los promedios excluyen meses parciales y meses sin movimientos.
* **Compras netas sin IVA:** Espejo tributario SII (`33`, `34`, `-61` desde 2026, excluyendo estados SII bloqueados `RCD`, `RFP`, `RFT`, `ANU`, `REC`, `RECHAZADO`, `ANULADO`) para el proveedor maestro.
  * *Limitación:* Las compras registradas por documento SII a nivel de proveedor **no se prorratean** artificialmente entre productos individuales; cuando no existe compra/costo directo confiable por SKU, se informa como no disponible.
* **Utilidad y margen porcentual:** Calculados a partir de ventas netas y costo (`cogs_net`) cuando existe cobertura de costos suficiente (`cogs_complete`). Si la cobertura de costos es parcial o incompleta, el resultado se identifica explícitamente como parcial o no disponible y no se inventan costos.
* **Quiebres de stock (12M):** Basados en snapshots diarios reales de inventario centralizado autorizado (**oficina 1**), distinguiendo días con quiebre observado (`break`), días con stock disponible y días sin evidencia suficiente (`UNKNOWN`).
  * *Limitación:* La reconstrucción histórica basada en Kardex permanece deshabilitada mientras no exista evidencia íntegra suficiente; los días previos sin snapshot completo se marcan como `UNKNOWN` y nunca se muestran como días sin quiebre.
* **Unidades en Notas de Crédito:** Sigue `PROV-03.2.2`: las NC con referencia suficiente descuentan unidades; las correcciones puramente monetarias o sin referencia suficiente conservan la incertidumbre explícita (`units_uncertain`).

---

## 7. Cambios locales pendientes de otros módulos (preservados intactos)

Los siguientes archivos permanecen sin commit en el workspace local porque corresponden a otros módulos o diagnósticos puntuales:
* **Adquisiciones:** `src/app/dashboard/adquisiciones/adquisiciones-layout-client.tsx`, `src/app/dashboard/adquisiciones/layout.tsx`.
* **Logística:** `supabase/migrations/20261210100000_logistica_search_receivable_purchase_orders.sql`.
* **Cuentas por Pagar:** `scripts/propose-cxp-10-11-due-date-regularization.sql`, `scripts/run-cxp-10-*`, `scripts/run-cxp-rec-04b-2-*`.
* **Scripts temporales de diagnóstico/benchmark:** `scripts/benchmark-proveedores-compras-stock.mjs`, `scripts/diagnose-proveedores-stock-history.mjs`, `scripts/test-proveedores-growth-details-rpc.sql`.

---

## 8. Mejoras futuras registradas (Roadmap Proveedores v2+)

1. **Rotación y cobertura de inventario** (días de inventario disponible vs. velocidad de venta).
2. **Demanda corregida por disponibilidad** (estimación de venta perdida durante días de quiebre observado).
3. **Proyecciones de crecimiento** (tendencias y estacionalidad por proveedor/SKU).
4. **Inteligencia de abastecimiento** (lead time efectivo, frecuencia de compra y alertas de reposición).
5. **Compras sugeridas** (recomendación de pedido por SKU considerando stock centralizado, cobertura objetivo y quiebres).
