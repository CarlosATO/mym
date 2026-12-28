-- CXP-REC-04B: server-side, company-scoped search for Recepciones.
-- This migration has not been applied remotely. It intentionally does not alter
-- tables, existing RLS policies, or the existing receipt RPC.
CREATE OR REPLACE FUNCTION logistica.search_receivable_purchase_orders(
  p_company_id uuid,
  p_query text,
  p_filter_tab text DEFAULT 'ALL',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
STABLEnio
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, core, logistica, adquisiciones, pg_temp
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_query text := left(btrim(coalesce(p_query, '')), 100);
  v_query_normalized text;
  v_document_type text;
  v_document_query text;
  v_filter text := upper(btrim(coalesce(p_filter_tab, 'ALL')));
  v_page integer := coalesce(p_page, 1);
  v_page_size integer := coalesce(p_page_size, 50);
  v_offset bigint;
  v_can_view_economics boolean;
  v_result jsonb;
BEGIN
  IF v_user_id IS NULL
     OR p_company_id IS NULL
     OR NOT coalesce(core.has_company_access(v_user_id, p_company_id), false)
     OR core.has_permission_for_company(v_user_id, p_company_id, 'logistica.receptions.create') IS DISTINCT FROM true
  THEN
    RAISE EXCEPTION 'No tiene permiso para consultar recepciones' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM core.companies c
    WHERE c.id = p_company_id
      AND c.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'La empresa no existe o no está activa' USING ERRCODE = '22023';
  END IF;

  IF v_filter NOT IN ('ALL', 'PENDING', 'PARTIAL', 'RECEIVED') THEN
    RAISE EXCEPTION 'Filtro de recepciones inválido' USING ERRCODE = '22023';
  END IF;
  IF v_page < 1 OR v_page > 21474836 OR v_page_size < 1 OR v_page_size > 100 THEN
    RAISE EXCEPTION 'Página o tamaño de página inválido' USING ERRCODE = '22023';
  END IF;

  -- This is the same economic capability used by authorizeReception().
  v_can_view_economics := core.has_permission_for_company(v_user_id, p_company_id, 'adquisiciones.po.view') IS TRUE;
  v_query_normalized := regexp_replace(lower(v_query), '[^[:alnum:]]', '', 'g');

  -- A prefix changes the search domain: FA/GD never falls through to an OC,
  -- supplier, warehouse, or internal receipt number search.
  IF v_query ~* '^fa[[:space:]]+.+$' OR v_query ~* '^gd[[:space:]]+.+$' THEN
    v_document_type := upper(substring(lower(v_query) FROM '^(fa|gd)'));
    v_document_query := btrim(substring(v_query FROM '^[^[:space:]]+[[:space:]]+(.+)$'));
    v_query_normalized := regexp_replace(lower(v_document_query), '[^[:alnum:]]', '', 'g');
  END IF;

  v_offset := (v_page::bigint - 1) * v_page_size::bigint;

  WITH matched AS (
    SELECT
      po.id,
      po.correlative,
      po.issue_date,
      po.po_type,
      po.status,
      po.receipt_status,
      po.supplier_id,
      po.warehouse_id,
      po.grand_total,
      po.created_at,
      s.business_name AS supplier_name,
      s.fantasy_name AS supplier_fantasy_name,
      s.rut AS supplier_rut,
      w.name AS warehouse_name,
      w.code AS warehouse_code,
      CASE
        WHEN v_query = '' THEN 0
        WHEN lower(po.correlative) = lower(v_query)
          OR lower(coalesce(s.business_name, '')) = lower(v_query)
          OR lower(coalesce(s.fantasy_name, '')) = lower(v_query)
          OR regexp_replace(lower(coalesce(s.rut, '')), '[^[:alnum:]]', '', 'g') = v_query_normalized
           OR lower(coalesce(w.name, '')) = lower(v_query)
           OR lower(coalesce(w.code, '')) = lower(v_query)
           OR rm.receipt_exact
           OR dm.document_exact
        THEN 0
         WHEN v_document_type IS NOT NULL AND dm.document_partial THEN 1
        WHEN v_document_type IS NULL AND (
          position(lower(v_query) in lower(coalesce(po.correlative, ''))) > 0
          OR position(lower(v_query) in lower(coalesce(s.business_name, ''))) > 0
          OR position(lower(v_query) in lower(coalesce(s.fantasy_name, ''))) > 0
          OR position(v_query_normalized in regexp_replace(lower(coalesce(s.rut, '')), '[^[:alnum:]]', '', 'g')) > 0
           OR position(lower(v_query) in lower(coalesce(w.name, ''))) > 0
           OR position(lower(v_query) in lower(coalesce(w.code, ''))) > 0
           OR rm.receipt_partial
           OR dm.document_partial
        ) THEN 1
        WHEN v_document_type IS NOT NULL AND dm.document_partial_normalized THEN 2
        WHEN v_document_type IS NULL AND v_query_normalized <> '' AND (
           position(v_query_normalized in regexp_replace(lower(coalesce(po.correlative, '')), '[^[:alnum:]]', '', 'g')) > 0
           OR position(v_query_normalized in regexp_replace(lower(coalesce(s.rut, '')), '[^[:alnum:]]', '', 'g')) > 0
           OR rm.receipt_partial_normalized
           OR dm.document_partial_normalized
        ) THEN 2
        ELSE 3
      END AS search_rank
    FROM adquisiciones.purchase_orders po
    JOIN adquisiciones.suppliers s
      ON s.id = po.supplier_id
     AND s.company_id = p_company_id
    LEFT JOIN adquisiciones.warehouses w
      ON w.id = po.warehouse_id
     AND w.company_id = p_company_id
    LEFT JOIN LATERAL (
      SELECT
        bool_or(lower(coalesce(r.receipt_number, '')) = lower(v_query)) AS receipt_exact,
        bool_or(position(lower(v_query) in lower(coalesce(r.receipt_number, ''))) > 0) AS receipt_partial,
        bool_or(v_query_normalized <> '' AND position(v_query_normalized in regexp_replace(lower(coalesce(r.receipt_number, '')), '[^[:alnum:]]', '', 'g')) > 0) AS receipt_partial_normalized
      FROM logistica.purchase_receipts r
      WHERE r.company_id = p_company_id
        AND r.purchase_order_id = po.id
        AND r.status NOT IN ('CANCELADA', 'CANCELLED')
    ) rm ON true
    LEFT JOIN LATERAL (
      SELECT
        bool_or(lower(coalesce(x.document_number, '')) = lower(coalesce(v_document_query, v_query))) AS document_exact,
        bool_or(position(lower(coalesce(v_document_query, v_query)) in lower(coalesce(x.document_number, ''))) > 0) AS document_partial,
        bool_or(v_query_normalized <> '' AND position(v_query_normalized in regexp_replace(lower(coalesce(x.document_number, '')), '[^[:alnum:]]', '', 'g')) > 0) AS document_partial_normalized
      FROM (
        SELECT d.document_type, d.document_number
        FROM logistica.purchase_receipts r
        JOIN logistica.receipt_documents d
          ON d.receipt_id = r.id
         AND d.company_id = p_company_id
        WHERE r.company_id = p_company_id
          AND r.purchase_order_id = po.id
          AND r.status NOT IN ('CANCELADA', 'CANCELLED')
          AND upper(coalesce(d.document_type, '')) IN ('FA', 'GD')
        UNION ALL
        SELECT r.document_type, r.document_number
        FROM logistica.purchase_receipts r
        WHERE r.id IS NOT NULL
          AND r.company_id = p_company_id
          AND r.purchase_order_id = po.id
          AND r.status NOT IN ('CANCELADA', 'CANCELLED')
          AND upper(coalesce(r.document_type, '')) IN ('FA', 'GD')
          AND NOT EXISTS (
            SELECT 1
            FROM logistica.receipt_documents d
            WHERE d.receipt_id = r.id
              AND d.company_id = p_company_id
              AND upper(coalesce(d.document_type, '')) = upper(r.document_type)
              AND regexp_replace(lower(coalesce(d.document_number, '')), '[^[:alnum:]]', '', 'g') = regexp_replace(lower(coalesce(r.document_number, '')), '[^[:alnum:]]', '', 'g')
          )
      ) x
      WHERE v_document_type IS NULL OR upper(x.document_type) = v_document_type
    ) dm ON true
    WHERE po.company_id = p_company_id
      AND (po.warehouse_id IS NULL OR w.id IS NOT NULL)
      AND EXISTS (
        SELECT 1
        FROM adquisiciones.purchase_order_items i
        WHERE i.po_id = po.id
          AND i.company_id = p_company_id
      )
      AND po.status IN ('CONFIRMADA', 'RECEPCION_PARCIAL', 'RECEPCION_TOTAL')
      AND CASE v_filter
        WHEN 'PENDING' THEN po.status = 'CONFIRMADA'
        WHEN 'PARTIAL' THEN po.status = 'RECEPCION_PARCIAL'
        WHEN 'RECEIVED' THEN po.status = 'RECEPCION_TOTAL'
        ELSE true
      END
      AND (
        v_query = ''
         OR (v_document_type IS NOT NULL AND (
           coalesce(dm.document_partial, false)
           OR coalesce(dm.document_partial_normalized, false)
         ))
        OR (v_document_type IS NULL AND (
          position(lower(v_query) in lower(coalesce(po.correlative, ''))) > 0
          OR position(lower(v_query) in lower(coalesce(s.business_name, ''))) > 0
          OR position(lower(v_query) in lower(coalesce(s.fantasy_name, ''))) > 0
           OR (v_query_normalized <> '' AND position(v_query_normalized in regexp_replace(lower(coalesce(s.rut, '')), '[^[:alnum:]]', '', 'g')) > 0)
          OR position(lower(v_query) in lower(coalesce(w.name, ''))) > 0
           OR position(lower(v_query) in lower(coalesce(w.code, ''))) > 0
           OR coalesce(rm.receipt_partial, false)
           OR coalesce(dm.document_partial, false)
          OR (v_query_normalized <> '' AND (
            position(v_query_normalized in regexp_replace(lower(coalesce(po.correlative, '')), '[^[:alnum:]]', '', 'g')) > 0
             OR position(v_query_normalized in regexp_replace(lower(coalesce(s.rut, '')), '[^[:alnum:]]', '', 'g')) > 0
             OR coalesce(rm.receipt_partial_normalized, false)
             OR coalesce(dm.document_partial_normalized, false)
          ))
        ))
      )
  ), stats AS (
    SELECT count(*) AS total_count
    FROM matched
  ), ranked AS (
    SELECT m.*
    FROM matched m
  ), page_rows AS (
    SELECT r.*
    FROM ranked r
    ORDER BY r.search_rank, r.created_at DESC NULLS LAST, r.id
    OFFSET v_offset
    LIMIT v_page_size
  ), item_rows AS (
    SELECT
      p.id,
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', p.id,
          'correlative', p.correlative,
          'issue_date', p.issue_date,
          'supplier_name', p.supplier_name,
          'warehouse_name', p.warehouse_name,
          'po_type', p.po_type,
          'receipt_status', coalesce(p.receipt_status, 'PENDIENTE'),
          'status', p.status,
          'qty_ordered', coalesce(q.qty_ordered, 0),
          'qty_received', coalesce(q.qty_received, 0),
          'qty_pending', greatest(0, coalesce(q.qty_ordered, 0) - coalesce(q.qty_received, 0)),
          'latest_receipt_number', latest.receipt_number,
          'latest_receipt_date', latest.received_at,
          'latest_receipt_doc', latest.latest_receipt_doc,
          'receipt_documents', coalesce(docs.receipt_documents, '[]'::jsonb)
        )
        || CASE WHEN v_can_view_economics THEN jsonb_build_object(
          'grand_total', coalesce(p.grand_total, 0),
          'amount_received', coalesce(receipt_totals.amount_received, 0)
        ) ELSE '{}'::jsonb END
      ) AS item,
      stats.total_count,
      p.search_rank,
      p.created_at
    FROM page_rows p
    CROSS JOIN stats
    LEFT JOIN LATERAL (
      SELECT sum(coalesce(i.quantity, 0)) AS qty_ordered,
             sum(coalesce(i.quantity_received, 0)) AS qty_received
      FROM adquisiciones.purchase_order_items i
      WHERE i.po_id = p.id
        AND i.company_id = p_company_id
    ) q ON true
    LEFT JOIN LATERAL (
      SELECT sum(coalesce(r.receipt_total_gross, 0)) AS amount_received
      FROM logistica.purchase_receipts r
      WHERE r.purchase_order_id = p.id
        AND r.company_id = p_company_id
    ) receipt_totals ON true
    LEFT JOIN LATERAL (
      SELECT r.receipt_number, r.received_at,
             coalesce(
               (
                 SELECT nullif(concat_ws(' ', d.document_type, d.document_number), '')
                 FROM logistica.receipt_documents d
                 WHERE d.receipt_id = r.id
                   AND d.company_id = p_company_id
                   AND upper(coalesce(d.document_type, '')) IN ('FA', 'GD')
                 ORDER BY d.created_at, d.id
                 LIMIT 1
               ),
               nullif(concat_ws(' ', r.document_type, r.document_number), '')
             ) AS latest_receipt_doc
      FROM logistica.purchase_receipts r
      WHERE r.purchase_order_id = p.id
        AND r.company_id = p_company_id
      ORDER BY r.received_at DESC, r.id DESC
      LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', x.id,
          'receipt_ids', x.receipt_ids,
          'receipt_numbers', x.receipt_numbers,
          'document_type', x.document_type,
          'document_number', x.document_number,
          'file_name', x.file_name,
          'has_file', x.has_file
        ) ORDER BY x.first_created_at, x.id
      ) AS receipt_documents
      FROM (
         SELECT r.id::text || ':header' AS id,
               array[r.id] AS receipt_ids,
               CASE WHEN r.receipt_number IS NULL THEN ARRAY[]::text[] ELSE ARRAY[r.receipt_number] END AS receipt_numbers,
               upper(r.document_type) AS document_type,
               r.document_number,
               NULL::text AS file_name,
               false AS has_file,
               r.created_at AS first_created_at
        FROM logistica.purchase_receipts r
        WHERE r.purchase_order_id = p.id
          AND r.company_id = p_company_id
         AND r.status NOT IN ('CANCELADA', 'CANCELLED')
         AND upper(coalesce(r.document_type, '')) IN ('FA', 'GD')
         AND NOT EXISTS (
           SELECT 1
           FROM logistica.receipt_documents d
           WHERE d.receipt_id = r.id
             AND d.company_id = p_company_id
             AND upper(coalesce(d.document_type, '')) = upper(r.document_type)
             AND regexp_replace(lower(coalesce(d.document_number, '')), '[^[:alnum:]]', '', 'g') = regexp_replace(lower(coalesce(r.document_number, '')), '[^[:alnum:]]', '', 'g')
         )
        UNION ALL
        SELECT d.id::text,
               array_agg(DISTINCT r.id ORDER BY r.id),
               array_agg(DISTINCT r.receipt_number ORDER BY r.receipt_number) FILTER (WHERE r.receipt_number IS NOT NULL),
               min(upper(d.document_type)),
               min(d.document_number),
               min(d.file_name),
               bool_or(d.storage_path IS NOT NULL),
               min(d.created_at)
        FROM logistica.purchase_receipts r
        JOIN logistica.receipt_documents d
          ON d.receipt_id = r.id
         AND d.company_id = p_company_id
        WHERE r.purchase_order_id = p.id
          AND r.company_id = p_company_id
          AND r.status NOT IN ('CANCELADA', 'CANCELLED')
          AND upper(coalesce(d.document_type, '')) IN ('FA', 'GD')
        GROUP BY d.id
      ) x
    ) docs ON true
  ), item_aggregate AS (
    SELECT coalesce(jsonb_agg(item ORDER BY search_rank, created_at DESC NULLS LAST, id), '[]'::jsonb) AS items
    FROM item_rows
  )
  SELECT jsonb_build_object(
    'items', item_aggregate.items,
    'page', v_page,
    'page_size', v_page_size,
    'total_items', stats.total_count,
    'total_pages', CASE
      WHEN stats.total_count = 0 THEN 0
      ELSE ((stats.total_count + v_page_size - 1) / v_page_size)
    END,
    'has_next_page', stats.total_count > v_offset + v_page_size
  )
  INTO v_result
  FROM stats
  CROSS JOIN item_aggregate;

  RETURN v_result;
END;
$$;

ALTER FUNCTION logistica.search_receivable_purchase_orders(uuid, text, text, integer, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION logistica.search_receivable_purchase_orders(uuid, text, text, integer, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION logistica.search_receivable_purchase_orders(uuid, text, text, integer, integer) TO authenticated;
NOTIFY pgrst, 'reload schema';
