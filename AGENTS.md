<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Política permanente de rendimiento y consumo (Proveedores y PetGroup)

La optimización de rendimiento y bajo consumo de recursos es un criterio permanente de desarrollo para todo el módulo **Proveedores** y transversal para **PetGroup** (detalle operativo en `.gemini/skills/petgroup-performance/SKILL.md`).

Toda funcionalidad nueva debe cumplir:
1. **Consultas especializadas y agregaciones eficientes**: resolver filtros, agregaciones y cálculos históricos en PostgreSQL mediante RPCs acotadas (`SECURITY INVOKER`, `SET search_path = ''`, permisos mínimos) e índices concurrentes no bloqueantes cuando se intervengan tablas compartidas.
2. **Carga prioritaria de información visible**: cargar primero la vista principal sin competir con tareas en segundo plano.
3. **Precarga predictiva y selectiva**: anticipar únicamente subconjuntos de alto aprovechamiento (p. ej. tope adaptativo por volumen/cobertura o permanencia breve en hover), nunca barridos masivos.
4. **Reutilización y deduplicación**: reutilizar resultados vigentes en caché de sesión y compartir promesas en curso (`in-flight`) para evitar solicitudes duplicadas.
5. **Caché acotada, segura e invalidable**: límite de entradas (LRU), TTL conservador, aislamiento estricto por empresa, usuario, permisos, versión de sincronización Bsale y parámetros de consulta; invalidación automática ante cambios de contexto, permisos o sincronizaciones.
6. **Concurrencia controlada y cancelación**: limitar precargas en segundo plano (concurrencia 1), cancelar colas pendientes y descartar respuestas obsoletas al cambiar de entidad o período; degradar o desactivar precarga ante lentitud o errores consecutivos.
7. **Carga bajo demanda de información detallada**: no precargar indiscriminadamente detalles individuales (p. ej. fichas de clientes).
8. **Bajo consumo y sin infraestructura adicional injustificada**: minimizar CPU, RAM, conexiones y transferencia sin incorporar Redis, Python ni servicios externos adicionales salvo autorización explícita.

## Política permanente de publicación y verificación integral

Antes de ejecutar cualquier commit selectivo, push o despliegue a producción en cualquier módulo de PetGroup, es obligatorio verificar:
1. **Dependencias compartidas**: comprobar que el código a publicar no dependa de cambios locales excluidos (componentes compartidos, tipos, utilidades, helpers o configuración de `tsconfig.json`).
2. **Navegación y puntos de entrada**: confirmar visibilidad y acceso real en el menú superior (`AppTopbar`), pantalla de inicio (`/dashboard`), menú lateral del módulo, rutas y breadcrumbs.
3. **Permisos y control de acceso**: validar que los permisos (`RBAC`), roles (`system.admin` y permisos específicos) y guardas en Server Actions, layouts y RPCs coincidan entre UI, servidor y base de datos.
4. **Recorrido completo del usuario y compilación exacta**: verificar el flujo completo desde el ingreso hasta las interacciones principales y confirmar `npm run typecheck` y `npm run build` (`EXIT 0`) sobre el conjunto exacto de archivos incluidos en el commit, preservando intactos los cambios pendientes de otros módulos.
