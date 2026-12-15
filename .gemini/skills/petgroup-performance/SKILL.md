---
name: petgroup-performance
description: Política permanente de rendimiento, consultas PostgreSQL especializadas, caché de sesión acotada y precarga predictiva de bajo costo para Proveedores y PetGroup.
---

# Política de Rendimiento y Consumo — PetGroup / Proveedores

Aplicar este estándar en todo desarrollo nuevo dentro de **Proveedores** y como criterio transversal en **PetGroup**.

## 1. Base de datos y consultas (PostgreSQL / Supabase)
- Diseñar consultas especializadas por operación en lugar de reconstruir historiales completos en Node.js o paginar miles de filas por HTTP.
- Mantener RPCs `STABLE`, `SECURITY INVOKER`, `SET search_path = ''`, con `REVOKE ALL FROM PUBLIC, anon, authenticated` y `GRANT EXECUTE` exclusivo para `service_role` cuando la autorización se valide en Server Actions.
- En clientes admin configurados con esquema por defecto distinto de `public` (ej. `db: { schema: 'portal' }`), invocar explícitamente `admin.schema('public').rpc(...)`.
- Crear índices sobre tablas compartidas (ej. `integraciones.bsale_*`) con `CREATE INDEX CONCURRENTLY IF NOT EXISTS` fuera de transacción y `SET lock_timeout`.

## 2. Carga prioritaria, precarga selectiva y control de cómputo
- **Prioridad 1**: carga inicial de la vista visible del usuario.
- **Precarga selectiva**: iniciar en segundo plano solo después de recibir la vista principal; limitar por cobertura/relevancia (ej. `selectAdaptiveTopCommunes` hasta 3 comunas / 70% de compradores) y ajustar dinámicamente a la baja si el aprovechamiento efectivo es nulo.
- **Anticipación por interacción**: usar permanencia breve en hover (`~120 ms`) con limpieza en `mouseLeave` y priorizar el detalle de la entidad seleccionada.
- **Carga bajo demanda**: no precargar detalles individuales masivos (ej. clientes); cachearlos únicamente tras consulta explícita.
- **Concurrencia y degradación**: máximo `1` precarga simultánea; desactivar precarga si una consulta excede el umbral de latencia (`2500 ms`) o acumula errores consecutivos.

## 3. Caché de sesión, deduplicación y cancelación
- Usar caché en memoria acotada (LRU, TTL conservador `5 min`) sin Redis ni servicios externos adicionales.
- Aislar claves por `empresa | usuario | permisos | versión_sync_bsale | operación | parámetros`.
- Compartir solicitudes `in-flight` (`fetchWithReuse`) para eliminar llamadas duplicadas entre precarga, hover, clic y doble clic.
- Cancelar cola pendiente e incrementar `epoch` al cambiar entidad o período para descartar respuestas obsoletas.
- Invalidar ante cambios de contexto/permisos, eventos de sincronización (`bsale-sync-updated`) y cambios de versión de sincronización en servidor (`getLatestBsaleSyncRun`).

## 4. Verificación mínima requerida
- Equivalencia exacta de resultados y permisos respecto al comportamiento aprobado.
- Medición de solicitudes adicionales generadas, tasa de reutilización efectiva (`cacheHits + inFlightHits`) y tiempos de apertura.
- Preservación de ruta de rollback controlada por variable de entorno cuando aplique.
