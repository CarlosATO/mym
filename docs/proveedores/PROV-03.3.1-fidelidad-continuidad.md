# PROV-03.3.1: Fidelidad del panel Continuidad de abastecimiento

## Alcance implementado

El panel utiliza los SKU comercializados del proveedor en el período seleccionado
y el snapshot central de `integraciones.bsale_stock_current`. El inventario se
agrega por variante y no se cruza con la zona comercial.

Indicadores disponibles:

- SKU comercializados.
- SKU disponibles (`quantity_available > 0`).
- SKU sin stock (`quantity_available = 0`).
- SKU sin información de inventario (sin snapshot, variante sin correspondencia o
  cantidad nula).
- Porcentaje de disponibilidad: SKU disponibles / SKU comercializados.
- Fecha máxima de actualización observada del snapshot.

La barra y la leyenda son seleccionables. Al seleccionar una categoría se muestra
el detalle real de sus SKU, descripción y stock disponible cuando existe.

## Indicadores originales pendientes

El informe original presenta indicadores de inventario físico, comprometido,
disponible, demanda mensual, días de cobertura, categorías de cobertura y
prioridad de reposición. Los siguientes no se incorporan en esta etapa porque no
existe una fuente aprobada dentro del alcance actual o porque requieren una
metodología adicional:

| Indicador original | Dependencia necesaria | Estado |
| --- | --- | --- |
| Stock físico y comprometido | Campos/snapshot físico y reservado confiables por variante | No inferido desde `quantity_available` |
| Demanda mensual | Serie comercial definida, con tratamiento de quiebres y período comparable | Pendiente |
| Días de cobertura | Demanda mensual válida y stock disponible observado | Pendiente |
| Cobertura crítica/baja/adecuada/alta | Umbrales aprobados sobre días de cobertura | Pendiente |
| Necesidad de reposición | Cobertura, demanda y reglas de compra aprobadas | Pendiente |
| Evolución histórica de inventario | Snapshots/eventos históricos completos y rotulados por calidad | Fuera de esta etapa |

No se presentan valores sustitutos, ceros imputados ni estimaciones para esos
indicadores. La disponibilidad mostrada es actual y no demuestra continuidad
histórica, días sin stock ni reposición.

## Interacciones fuera de alcance

Las tres tarjetas que aparecen al seleccionar una comuna en el mapa permanecen
sin implementar hasta la aprobación visual de este panel.
