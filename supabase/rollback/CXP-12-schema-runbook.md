# CxP-12: reversión de esquema 160000–200000

Esta reversión está preparada para las cinco migraciones aplicadas en orden y con
la automatización NC/ND desactivada. No revierte pagos, ajustes ni programaciones.
Si hay evidencia, aplicaciones, incidencias, trabajo de cola o ajustes de cuotas,
el SQL aborta: conservar la información y realizar una regularización financiera
auditada antes de decidir cualquier intervención de esquema.

## Antes de publicar

1. Confirmar el destino y que las cinco versiones, sus tablas y los cuatro triggers
   nuevos no existen. Verificar que CxP-05 está activo. Mantener
   `CXP_TRIBUTARY_AUTOMATION_ENABLED` desactivada.
2. Desde una conexión `psql` privilegiada al destino, guardar en una ubicación
   privada, cifrada y respaldada el resultado de la siguiente consulta **antes**
   de aplicar las migraciones. El archivo no debe incluirse en Git. El ejemplo usa
   `/ruta/segura/cxp-12-funciones.csv`, que debe sustituirse por una ruta absoluta.

```sql
\copy (SELECT s.signature, pg_get_functiondef(p.oid), pg_get_userbyid(p.proowner), p.proacl::text FROM unnest(ARRAY['cuentas_por_pagar.prepare_invoice()','cuentas_por_pagar.compute_invoice_balance(cuentas_por_pagar.invoices,numeric)','cuentas_por_pagar.resolve_schedulable_obligation(uuid,uuid,bigint)','public.cxp_reverse_invoice_payment(uuid,uuid,text)']) AS s(signature) JOIN pg_proc p ON p.oid=to_regprocedure(s.signature) ORDER BY s.signature) TO '/ruta/segura/cxp-12-funciones.csv' WITH (FORMAT csv)
```

3. Comprobar que la exportación contiene exactamente cuatro filas, registrar su
   SHA-256 y guardar también un respaldo restaurable de la base y el historial de
   migraciones. Comprobar los permisos y la integridad del archivo antes de usarlo.

## Desactivación y reversión de esquema

1. Detener el procesador NC/ND mediante su variable y esperar los trabajos en
   curso. En la base, desactivar la aplicación financiera y comprobar el estado:

```sql
UPDATE cuentas_por_pagar.tributary_financial_application_settings
SET enabled = false, updated_at = now()
WHERE company_id = 'd1000000-0000-0000-0000-000000000001';
SELECT enabled FROM cuentas_por_pagar.tributary_financial_application_settings
WHERE company_id = 'd1000000-0000-0000-0000-000000000001';
```

2. Validar el respaldo y su SHA-256. En `psql`, desde la raíz del repositorio y
   conectado al mismo destino, ejecutar en una sola sesión:

```sql
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
CREATE TEMP TABLE cxp_rollback_before (
  signature text PRIMARY KEY, definition text NOT NULL, owner_name text NOT NULL, acl text
) ON COMMIT DROP;
\copy pg_temp.cxp_rollback_before FROM '/ruta/segura/cxp-12-funciones.csv' WITH (FORMAT csv)
\i supabase/rollback/20261209200000_cxp_12_schema_rollback.sql
-- Inspeccionar en esta transacción definiciones, permisos, triggers y CxP-05.
-- Si hay cualquier diferencia: ROLLBACK. Si todo coincide y existe autorización: COMMIT.
```

La prueba automatizada usa la misma conexión y el mismo SQL de reversión, pero
siempre termina en `ROLLBACK`.

3. Tras una reversión autorizada y confirmada, reconciliar el historial de
migraciones con el mecanismo oficial del entorno, previo respaldo y verificación;
no marcar versiones manualmente como aplicadas o revertidas sin esa reconciliación.
Comprobar por una segunda conexión funciones, permisos, triggers, ausencia de
objetos nuevos y CxP-05. El rollback de CxP-05 no forma parte de este procedimiento.

## Si ya existen movimientos

Desactivar ambos controles, conservar tablas y evidencia, identificar las facturas,
pagos, saldos y programaciones afectadas y acordar una regularización auditada.
No ejecutar el rollback de esquema ni borrar registros para superar su guardia.
