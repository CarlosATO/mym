-- Cierre final Fase 2: revocar DML directo residual en logistica.route_guide_items.
-- Aplicar solo después del deploy SUCCESS del código que usa la RPC
-- logistica.update_route_guide_item_customer_bsale_id_v1.
-- Confirmado en src/: la única actualización restante a route_guide_items usa
-- service_role (bsale-sync.ts), no JWT authenticated.

REVOKE INSERT, UPDATE, DELETE ON logistica.route_guide_items FROM authenticated;
