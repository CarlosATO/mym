# Changelog

## [1.1.0](https://github.com/CarlosATO/mym/compare/v1.0.0...v1.1.0) (2026-12-31)


### Nuevas funcionalidades

* **cxp:** agregar categorias dinamicas y canasta multiple en ingreso de gastos ([8a46cd6](https://github.com/CarlosATO/mym/commit/8a46cd659779148c2b183ee1fcd60ebbcdc87fde))
* **cxp:** agregar modulo Banco independiente y sincronizacion horaria Bsale ([04a9899](https://github.com/CarlosATO/mym/commit/04a98999e44812cbfe2f175081660b9737ca5096))
* **proveedores:** modulo Utilidad con listas de precios Bsale, simulador y actualizacion directa ([412e03a](https://github.com/CarlosATO/mym/commit/412e03a19e03ae10d780e3deabe9cb632f62817f))
* **proveedores:** rango de fechas personalizable, proveedor persistente y cache instantanea en Comercial ([a85c828](https://github.com/CarlosATO/mym/commit/a85c828ceb03510f303df8a83b4956bd4a263466))


### Correcciones

* **logistica,ui:** habilitar override SUPER_USUARIO en Preparacion V2 y hacer VersionWatcher no bloqueante ([2301cb6](https://github.com/CarlosATO/mym/commit/2301cb66a249a5bdb7ff108d3dcfb7fa9a8e84a9))
* **logistica:** elevar timeout de reconciliacion, descubrir NVs nuevas en Actualizar V2 y reflejar estado real del sync ([766e375](https://github.com/CarlosATO/mym/commit/766e3756b1b32c348e9905ea95bd5a9099f72d98))
* **logistica:** ordenar columna Facturado por numero de factura real en Preparacion V2 ([36a7b48](https://github.com/CarlosATO/mym/commit/36a7b481d78fd735d05f61c513267b178b67d7a4))
* **logistica:** restaurar seleccion masiva y mover e imprimir en pendientes V2 ([f71c593](https://github.com/CarlosATO/mym/commit/f71c5939fc113f6bf55305ef1fc91093259d5794))
* **security:** endurecer RLS, grants y storage de logistica y migrar update de rendicion-rutas a RPC ([f80f89e](https://github.com/CarlosATO/mym/commit/f80f89eb9c97607e41214465a77c07e91d3e89fa))
* **sync:** elevar timeout de Kardex, encolar Replenishment 202, eximir bsale-receptions y serializar Bodega sync ([6f60058](https://github.com/CarlosATO/mym/commit/6f60058dc3b2202d89bdd03f927388d2ac06c706))
* **sync:** evitar timeout de Kardex, reintentar snapshot ante SYNC_ACTIVE y actualizar receptions ([fb81878](https://github.com/CarlosATO/mym/commit/fb81878173fcd5ead7bf39e4b9f7e8daed3bdb63))

## v1.0.0 — 2026-12-29

- Acceso directo a Preparación V2 con exclusiones, costos faltantes y arrastre de tarjetas.
- Menú de Mermas simplificado en 5 opciones, con Informes arriba.
- Actualización automática ante nuevas versiones y cierre de sesión tras 3 horas de inactividad.
- Versión visible en el sistema (`v1.0.0`), con el detalle técnico del build en el tooltip de la firma.
