-- CXP-REC-04B.2: validacion reproducible, una sesion transaccional.
-- Uso: DATABASE_URL='...?sslmode=require' psql "$DATABASE_URL" -f scripts/run-cxp-rec-04b-2-controlled-validation.sql
-- No ejecutar contra productivo. Este archivo no aplica migraciones fuera de la transaccion.
\if :{?CXP_REC_04B_EXECUTOR}
\set ON_ERROR_STOP on
\else
\set ON_ERROR_STOP off
\endif
\timing on
\getenv database_url DATABASE_URL

CREATE TEMP TABLE cxp_rec_04b_validation_status (failed boolean NOT NULL) ON COMMIT PRESERVE ROWS;
INSERT INTO cxp_rec_04b_validation_status VALUES (false);

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

SELECT c.id AS company_id, u.id AS actor_id, p.id AS po_id
FROM core.companies c
JOIN core.user_company_access a ON a.company_id = c.id AND a.is_active IS TRUE
JOIN auth.users u ON u.id = a.user_id
JOIN adquisiciones.purchase_orders p ON p.company_id = c.id
JOIN adquisiciones.purchase_order_items i ON i.po_id = p.id AND i.company_id = c.id
WHERE c.is_active IS TRUE
  AND p.status IN ('CONFIRMADA', 'RECEPCION_PARCIAL', 'RECEPCION_TOTAL')
  AND core.has_permission_for_company(u.id, c.id, 'logistica.receptions.create') IS TRUE
  AND (SELECT count(*)
       FROM adquisiciones.purchase_orders p2
       WHERE p2.company_id = c.id
         AND p2.status IN ('CONFIRMADA', 'RECEPCION_PARCIAL', 'RECEPCION_TOTAL')) > 200
ORDER BY c.id, p.created_at DESC, u.created_at
LIMIT 1
\gset fixture_

SELECT count(*) AS receipt_count_before
FROM logistica.purchase_receipts
WHERE id IN (
  '74000000-0000-0000-0000-000000000001'::uuid,
  '74000000-0000-0000-0000-000000000002'::uuid,
  '74000000-0000-0000-0000-000000000003'::uuid
);
\gset before_

\i supabase/migrations/20261210100000_logistica_search_receivable_purchase_orders.sql

SELECT has_function_privilege('anon', 'logistica.search_receivable_purchase_orders(uuid,text,text,integer,integer)', 'EXECUTE') AS anon_exec,
       has_function_privilege('authenticated', 'logistica.search_receivable_purchase_orders(uuid,text,text,integer,integer)', 'EXECUTE') AS authenticated_exec;
\gset privilege_

-- Fixtures: un encabezado equivalente al documento real, un documento distinto y un fallback.
INSERT INTO logistica.purchase_receipts (
  id, company_id, purchase_order_id, receipt_number, status, document_type,
  document_number, receiving_type, receipt_total_gross, received_at
) VALUES
  ('74000000-0000-0000-0000-000000000001', :'fixture_company_id'::uuid, :'fixture_po_id'::uuid,
   'REC-04B-171968', 'COMPLETED', 'fa', '171968', 'WAREHOUSE', 10, now()),
  ('74000000-0000-0000-0000-000000000002', :'fixture_company_id'::uuid, :'fixture_po_id'::uuid,
   'REC-04B-152', 'COMPLETED', 'GD', '152', 'WAREHOUSE', 20, now()),
  ('74000000-0000-0000-0000-000000000003', :'fixture_company_id'::uuid, :'fixture_po_id'::uuid,
   'REC-04B-UNIQUE', 'COMPLETED', NULL, NULL, 'WAREHOUSE', 30, now());

INSERT INTO logistica.receipt_documents (
  id, company_id, receipt_id, document_type, document_number, file_name, storage_path
) VALUES
  ('75000000-0000-0000-0000-000000000001', :'fixture_company_id'::uuid,
   '74000000-0000-0000-0000-000000000001', 'FA', '171968', 'fa-171968.pdf', 'receipts/fa-171968.pdf'),
  ('75000000-0000-0000-0000-000000000002', :'fixture_company_id'::uuid,
   '74000000-0000-0000-0000-000000000002', 'FA', '999999', 'fa-999999.pdf', 'receipts/fa-999999.pdf');

SET LOCAL ROLE anon;
DO $$
DECLARE
  denied boolean := false;
  sqlstate text;
BEGIN
  BEGIN
    PERFORM logistica.search_receivable_purchase_orders(:'fixture_company_id'::uuid, '', 'ALL', 1, 10);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS sqlstate = RETURNED_SQLSTATE;
    denied := sqlstate = '42501';
  END;
  IF NOT denied THEN RAISE EXCEPTION 'anon fue aceptado o fallo con SQLSTATE inesperado'; END IF;
END;
$$;
RESET ROLE;

SELECT set_config('request.jwt.claims', json_build_object('sub', :'fixture_actor_id', 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.sub', :'fixture_actor_id', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  c uuid := :'fixture_company_id'::uuid;
  result jsonb;
  item jsonb;
  query text;
  sqlstate text;
  other_company uuid;
  can_view_economics boolean;
  base_count integer;
  search_terms text[];
  expected_qty_ordered numeric;
  expected_qty_received numeric;
  expected_grand_total numeric;
  expected_amount_received numeric;
  expected_status text;
  expected_receipt_status text;
  expected text[] := ARRAY['FA 171968', 'fa 171968', 'GD 152', 'gd 152', '171968', 'REC-04B-171968'];
BEGIN
  IF :'privilege_anon_exec'::boolean OR NOT :'privilege_authenticated_exec'::boolean THEN
    RAISE EXCEPTION 'Permisos de la funcion incorrectos';
  END IF;

  SELECT ARRAY[p.correlative, s.business_name, s.rut, w.name, w.code]
  INTO search_terms
  FROM adquisiciones.purchase_orders p
  JOIN adquisiciones.suppliers s ON s.id = p.supplier_id
  LEFT JOIN adquisiciones.warehouses w ON w.id = p.warehouse_id
  WHERE p.id = :'fixture_po_id'::uuid;

  -- Busquedas documentales y por numero de recepcion, incluyendo equivalencias normalizadas.
  FOREACH query IN ARRAY expected LOOP
    result := logistica.search_receivable_purchase_orders(c, query, 'ALL', 1, 100);
    IF coalesce((result ->> 'total_items')::integer, 0) < 1 THEN
      RAISE EXCEPTION 'No hubo coincidencia para %: %', query, result;
    END IF;
  END LOOP;
  FOREACH query IN ARRAY search_terms LOOP
    IF query IS NULL OR btrim(query) = '' THEN CONTINUE; END IF;
    result := logistica.search_receivable_purchase_orders(c, query, 'ALL', 1, 100);
    IF coalesce((result ->> 'total_items')::integer, 0) < 1 THEN
      RAISE EXCEPTION 'No hubo coincidencia para campo de bandeja %: %', query, result;
    END IF;
  END LOOP;

  -- Una busqueda cuyo valor normalizado queda vacio no puede devolver toda la bandeja.
  result := logistica.search_receivable_purchase_orders(c, '---', 'ALL', 1, 100);
  IF coalesce((result ->> 'total_items')::integer, 0) <> 0 THEN
    RAISE EXCEPTION 'Busqueda normalizada vacia produjo coincidencias: %', result;
  END IF;

  -- El documento equivalente no duplica el fallback; el documento distinto conserva su ID.
  result := logistica.search_receivable_purchase_orders(c, 'FA 171968', 'ALL', 1, 100);
  SELECT value INTO item
  FROM jsonb_array_elements(result -> 'items')
  WHERE value ->> 'id' = :'fixture_po_id';
  IF item IS NULL THEN
    RAISE EXCEPTION 'La OC fixture no aparecio en la busqueda documental: %', result;
  END IF;
  IF jsonb_path_exists(item, '$.receipt_documents[*] ? (@.id == "74000000-0000-0000-0000-000000000001:header")')
     OR NOT jsonb_path_exists(item, '$.receipt_documents[*] ? (@.id == "75000000-0000-0000-0000-000000000001")') THEN
    RAISE EXCEPTION 'Fallback/documento equivalente incorrecto: %', item;
  END IF;
  result := logistica.search_receivable_purchase_orders(c, 'GD 152', 'ALL', 1, 100);
  SELECT value INTO item
  FROM jsonb_array_elements(result -> 'items')
  WHERE value ->> 'id' = :'fixture_po_id';
  IF NOT jsonb_path_exists(item, '$.receipt_documents[*] ? (@.id == "74000000-0000-0000-0000-000000000002:header")')
     OR NOT jsonb_path_exists(item, '$.receipt_documents[*] ? (@.id == "75000000-0000-0000-0000-000000000002")') THEN
    RAISE EXCEPTION 'Documento distinto fue eliminado o duplicado: %', item;
  END IF;

  -- La salida conserva estado, cantidades y montos protegidos por la capacidad economica.
  can_view_economics := core.has_permission_for_company(auth.uid(), c, 'adquisiciones.po.view');
  SELECT p.status, p.receipt_status, coalesce(p.grand_total, 0),
         coalesce(sum(i.quantity), 0), coalesce(sum(i.quantity_received), 0),
         (SELECT coalesce(sum(r.receipt_total_gross), 0)
          FROM logistica.purchase_receipts r
          WHERE r.company_id = c AND r.purchase_order_id = p.id)
  INTO expected_status, expected_receipt_status, expected_grand_total,
       expected_qty_ordered, expected_qty_received, expected_amount_received
  FROM adquisiciones.purchase_orders p
  JOIN adquisiciones.purchase_order_items i ON i.po_id = p.id AND i.company_id = c
  WHERE p.id = :'fixture_po_id'::uuid
  GROUP BY p.id, p.status, p.receipt_status, p.grand_total;
  IF (item ->> 'status') IS NULL OR (item ->> 'receipt_status') IS NULL
     OR (item ->> 'qty_ordered') IS NULL OR (item ->> 'qty_received') IS NULL
     OR (item ->> 'status') IS DISTINCT FROM expected_status
     OR (item ->> 'receipt_status') IS DISTINCT FROM coalesce(expected_receipt_status, 'PENDIENTE')
     OR (item ->> 'qty_ordered')::numeric IS DISTINCT FROM expected_qty_ordered
     OR (item ->> 'qty_received')::numeric IS DISTINCT FROM expected_qty_received
     OR ((item ? 'grand_total') IS DISTINCT FROM can_view_economics)
     OR ((item ? 'amount_received') IS DISTINCT FROM can_view_economics)
     OR (can_view_economics AND ((item ->> 'grand_total')::numeric IS DISTINCT FROM expected_grand_total))
     OR (can_view_economics AND ((item ->> 'amount_received')::numeric IS DISTINCT FROM expected_amount_received)) THEN
    RAISE EXCEPTION 'Proteccion economica o salida incompleta: %', item;
  END IF;

  -- Equivalencia de elegibilidad con la bandeja actual (estados y empresa).
  SELECT count(*) INTO base_count
  FROM adquisiciones.purchase_orders p
  WHERE p.company_id = c
    AND p.status IN ('CONFIRMADA', 'RECEPCION_PARCIAL', 'RECEPCION_TOTAL');
  result := logistica.search_receivable_purchase_orders(c, '', 'ALL', 1, 100);
  IF (result ->> 'total_items')::integer <> base_count THEN
    RAISE EXCEPTION 'Divergencia de elegibilidad con getPendingReceivablePOs: RPC %, bandeja %', result ->> 'total_items', base_count;
  END IF;
  IF base_count <= 200 THEN
    RAISE EXCEPTION 'No se pudo validar el caso fuera del limite inicial de 200 OCs';
  END IF;

  -- Paginacion y pagina vacia.
  result := logistica.search_receivable_purchase_orders(c, '', 'ALL', 1, 1);
  IF jsonb_array_length(result -> 'items') > 1 OR (result ->> 'total_pages')::integer < 1 THEN
    RAISE EXCEPTION 'Paginacion invalida: %', result;
  END IF;
  result := logistica.search_receivable_purchase_orders(c, '', 'ALL', 21474836, 100);
  IF jsonb_array_length(result -> 'items') <> 0 OR (result ->> 'has_next_page')::boolean THEN
    RAISE EXCEPTION 'Pagina vacia invalida: %', result;
  END IF;

  -- Permiso negativo y aislamiento empresarial, ambos deben producir 42501.
  BEGIN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid()::text, 'role', 'authenticated')::text, true);
    PERFORM logistica.search_receivable_purchase_orders(c, '', 'ALL', 1, 10);
    RAISE EXCEPTION 'Usuario sin acceso fue aceptado';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS sqlstate = RETURNED_SQLSTATE;
    IF sqlstate <> '42501' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', :'fixture_actor_id', 'role', 'authenticated')::text, true);

  SELECT c2.id INTO other_company
  FROM core.companies c2
  WHERE c2.is_active IS TRUE
    AND c2.id <> c
    AND NOT core.has_company_access(auth.uid(), c2.id)
  LIMIT 1;
  IF other_company IS NOT NULL THEN
    BEGIN
      PERFORM logistica.search_receivable_purchase_orders(other_company, '', 'ALL', 1, 10);
      RAISE EXCEPTION 'Acceso cruzado aceptado para empresa %', other_company;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS sqlstate = RETURNED_SQLSTATE;
      IF sqlstate <> '42501' THEN RAISE; END IF;
    END;
  ELSE
    RAISE NOTICE 'No se encontro una segunda empresa sin acceso para probar aislamiento cruzado';
  END IF;

  RAISE NOTICE 'CXP-REC-04B.2: pruebas funcionales completadas';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'CXP-REC-04B.2: FALLA: %', SQLERRM;
  UPDATE cxp_rec_04b_validation_status SET failed = true;
END;
$$;

RESET ROLE;
ROLLBACK;

SELECT failed AS validation_failed
FROM cxp_rec_04b_validation_status;
\gset

-- Segunda conexion: requiere que DATABASE_URL ya incluya sslmode=require.
\if :{?database_url}
\connect :database_url
SELECT count(*) AS fixture_receipts_after_rollback
FROM logistica.purchase_receipts
WHERE id IN (
  '74000000-0000-0000-0000-000000000001'::uuid,
  '74000000-0000-0000-0000-000000000002'::uuid,
  '74000000-0000-0000-0000-000000000003'::uuid
);
\else
\echo 'Configure DATABASE_URL con sslmode=require para la comprobacion en segunda conexion.'
\endif

\if :validation_failed
\quit 1
\endif
