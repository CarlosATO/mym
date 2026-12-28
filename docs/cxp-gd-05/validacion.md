# CXP-GD-05 — Validación de indicadores e informe (localhost)

Fecha de validación: 2026-12-17 · Empresa: Caylo (`d1000000-0000-0000-0000-000000000001`) · Caso real en modo solo lectura: **Pasajes de bus don Matias**.

## 1. Caso real conciliado

| Dato | Valor verificado |
| --- | --- |
| Obligación CxP (`invoice.id`) | `d7080043-342e-49d2-b56a-b70628913f97` |
| Descripción | `Pasajes de bus don Matias` |
| Tipo | Gasto directo (`is_direct_expense=true`, `document_type=SIN_DOCUMENTO`) |
| Fecha emisión | `2026-12-16` |
| Monto original | `$13.500` |
| Proveedor / RUT / beneficiario / folio | `null` (no se inventan) |
| Pago vigente | `1` pago de `$13.500`, fecha `2026-12-17`, `Caylo Banco de Chile`, `Transferencia bancaria`, `VIGENTE` (`cbb51a75-c183-485d-99dd-5a731c1710fe`) |
| Reversas | `0` |
| Saldo pendiente | `$0` (`current_balance=0`, `is_fully_paid=true`) |
| Programaciones | `0` |

En la bandeja se muestra una sola vez, en **Pagadas** y **Todas**, con `Gasto directo` + `Pasajes de bus don Matias`, `Sin folio`, monto `$13.500`, saldo `$0`, último pago `17-12-2026`, estado financiero `Pagada (ERP)`, conciliación `No aplica` y estado recepción `No aplica`. No aparece en **Por pagar** (se revisaron ambas páginas de la pestaña, 70 registros).

## 2. Indicadores (sin filtros)

| Indicador / pestaña | Valor visible |
| --- | --- |
| Registros CxP | `836` (`71 notas 61/56 fuera de deuda`) |
| Deuda total | `$162.347.932` |
| Deuda atrasada | `$36.600.089` (`22,54%`) |
| Deuda programada | `$6.372.515` |
| Emitidas por SII | `19 · $21.008.554` |
| Por pagar | `70 · $155.975.417` |
| Programados | `6 · $6.372.515` |
| Pagadas | `734` |
| Todas | `836` |

Conciliación de indicadores: **Por pagar ($155.975.417) + Programados ($6.372.515) = Deuda total ($162.347.932)**. **Deuda programada ($6.372.515)** coincide con la pestaña **Programados**. El gasto pagado de `$13.500` está solo en **Pagadas** y su saldo es `$0`, por lo que no incrementa deuda total, vencida ni programada. La pestaña **Emitidas por SII** mantiene su conteo separado y el encabezado/pie usan `registros CxP`, no `facturas SII`.

Con búsqueda `Pasajes de bus` activa (búsqueda global entre pestañas), los contadores por pestaña confirman la clasificación sin duplicar importes:
- `Emitidas por SII (0) · $0`
- `Por pagar (0) · $0`
- `Programados (0) · $0`
- `Pagadas (1) · $13.500 ERP`
- `Incidencias (0)`
- `Todas (1)`

## 3. Capturas

- [captura-indicadores.png](./captura-indicadores.png): encabezado, indicadores globales y contadores de pestañas sin filtros.
- [captura-informe-pagadas.png](./captura-informe-pagadas.png): pestaña **Pagadas** con búsqueda `Pasajes de bus` (1 resultado, columnas completas, `Pagada (ERP)`).
- [captura-informe-todas.png](./captura-informe-todas.png): pestaña **Todas** con la misma búsqueda (1 resultado).
- [captura-informe-pagadas-sin-filtro.png](./captura-informe-pagadas-sin-filtro.png): **Pagadas** sin filtro, primera fila del listado (734 registros).
- [captura-informe-todas-sin-filtro.png](./captura-informe-todas-sin-filtro.png): **Todas** sin filtro, fila visible dentro del listado (836 registros).
- [captura-por-pagar.png](./captura-por-pagar.png): **Por pagar** sin filtro; el gasto no figura y el listado parte en emisiones anteriores (70 registros, 2 páginas revisadas).
- [captura-detalle-caso-real.png](./captura-detalle-caso-real.png): panel de detalle con `Sin folio`, `NO APLICA`, `PAGADA · SALDO $0`, `Gasto directo · Pasajes de bus don Matias`, monto/total pagado `$13.500`, saldo `$0` y el pago `17-12-2026 · Caylo Banco de Chile · Transferencia bancaria · VIGENTE`.

## 4. Defecto de presentación detectado y corregido

El panel de detalle de un gasto directo aún lo rotulaba como factura SII (`FA S/F`, `Emisión SII`, badges `SIN CRUCE BODEGA` / `SIN RECEPCIÓN EN BODEGA`, alerta de “Factura en período operativo sin recepción” y botón `PDF Bodega`). Se corrigió únicamente la presentación:

- Título `Sin folio` (sin `FA S/F`) y descripción/beneficiario del gasto en la cabecera.
- Fecha rotulada `Emisión:` para gasto directo (se mantiene `Emisión SII:` para facturas SII).
- Badges y alertas documentales marcadas `No aplica` / vacías para gasto directo.
- Sección `Datos del gasto directo` en lugar de `Documento tributario`.
- Adjunto rotulado `Comprobante adjunto` en CxP, sin llamarlo respaldo de Bodega.

Prueba focalizada nueva: `scripts/test-cxp-gd-05-direct-expense-indicators.mjs` (3/3 OK). `npm run typecheck`: OK.

## 5. Pendiente / limitaciones

- No se modificaron datos reales, pagos, SQL ni migraciones; la verificación del caso real fue de solo lectura.
- La visualización/descarga del archivo adjunto del gasto directo (`WhatsApp Image 2026-12-16 at 20.37.36.jpeg`) sigue pendiente: actualmente no existe un contrato de lectura/signed URL para adjuntos de gasto directo en esta pantalla. Se aclara el rótulo como `Comprobante adjunto` para no mostrarlo como respaldo de Bodega.
- No se repitió la prueba de refresco tras alta futura con fixture ni se creó un gasto nuevo real.
