# PROV-03.2.2: Conciliación de unidades comerciales

## Regla vigente

La metodología comercial separa el efecto monetario del efecto de unidades:

| Tipo Bsale | Importe neto | Unidades comerciales |
| --- | ---: | ---: |
| Boleta (1) / factura electrónica (5) | `+` | `+` |
| Nota de crédito (2), referencia `3` | `-` | `0` |
| Nota de crédito (2), referencia `1` | `-` | `-` |
| Nota de crédito (2), sin referencia suficiente | `-` | `0` provisional e incierto |

El código `1` corresponde a la regla local de anulación/devolución y el código
`3` a corrección de montos. El código `2` (corrección de texto) también deja
las unidades en cero. Los tipos documentales no incluidos en esta tabla no
participan en el cálculo.
La regla es común a crecimiento territorial y ventas zonificadas. Las reglas
logísticas, kardex e inventario no se modifican.

## Evidencia y límite de conciliación

Para Ludipek, entre el 01/01/2026 y el 14/12/2026, el Excel oficial Bsale
registra 35.317 unidades vendidas, 513 unidades descontadas y un resultado neto
de 34.804. La revisión del Excel presenta una coincidencia del 99,95% con la
separación por líneas NC: 1.007 líneas con cantidad y costo cero, 915 con
cantidad y costo distintos de cero y una línea con cantidad distinta de cero y
costo cero.

Las referencias persistidas permiten separar correcciones monetarias de
devoluciones confirmadas. Las NC sin código suficiente permanecen
provisionalmente en cero para evitar una devolución inventada y se cuentan
como incertidumbre visible en el panel. La ausencia de una fila en
`bsale_document_cost_details` no equivale a costo cero; esa tabla sólo
conserva componentes de costo y no decide por sí sola el efecto comercial.

El sistema no inventa una clasificación ni altera esas cantidades en
inventario: únicamente aplica la evidencia tributaria disponible al indicador
comercial.

La aplicación local no fuerza la coincidencia mediante folios ni ajustes
manuales. Si permanecen NC sin referencia suficiente, el panel las identifica
como unidades comerciales pendientes de conciliación completa. La conciliación
objetivo es 34.804 unidades comerciales y $76.551.374 de ventas netas,
 manteniendo los restantes indicadores aprobados.

## Diagnóstico de corte 2026-12-14

La revisión se realizó sólo sobre el universo comercial `NORTE/SUR`, aplicando las reglas aprobadas: ambos territorios, exclusión de Santiago y San Bernardo, exclusión de ventas internas y exclusión de Gerencia y clientes sin clasificación. No se realizaron escrituras, sincronizaciones ni cambios de código.

El corte fue `2026-12-14 16:56:11` hora Chile. No se encontraron líneas Ludipek posteriores al corte. El folio `25566` fue generado a las `16:55:13` hora Chile y aporta 12 unidades y $19.876 netos para Ludipek, por lo que pertenece al período anterior. La corrida posterior observada terminó con error por timeout y no se considera una sincronización exitosa.

| Referencia | Unidades | Ventas netas |
| --- | ---: | ---: |
| Reconstrucción SQL NORTE/SUR antes del corte | 35.287 | $76.816.066 |
| Pantalla ERP | 35.235 | $76.551.374 |
| Diferencia residual | +52 | +$264.692 |

La diferencia de 52 unidades y $264.692 no puede atribuirse a documentos posteriores al corte. Los resultados agregados disponibles no conservan una dimensión suficiente para identificar esas líneas exactas sin repetir consultas detalladas; queda documentada como diferencia residual de fuente o de reconciliación del ERP, sin forzar una coincidencia ni aplicar ajustes manuales.

Respecto del Excel aprobado, la pantalla ERP presenta una diferencia residual de `35.235 - 34.804 = 431` unidades. La reconstrucción SQL queda a `35.287 - 34.804 = 483` unidades del Excel; la brecha adicional de 52 unidades coincide con la diferencia entre la reconstrucción y la pantalla ERP. El diagnóstico se cierra con esta diferencia pendiente para revisión, sin modificar código ni datos.
