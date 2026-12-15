-- PROV-STOCK-06: lectura histórica bajo demanda de inventario Bsale.
-- No ejecuta backfill ni modifica los read-models existentes de quiebres.
CREATE OR REPLACE FUNCTION public.proveedores_stock_inventory_series_v1(
    p_company_id uuid,
    p_office_id int,
    p_variant_id int,
    p_from date,
    p_to date
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
WITH params AS (
    SELECT p_company_id AS company_id, p_office_id AS office_id,
           p_variant_id AS variant_id, p_from AS date_from, p_to AS date_to
    WHERE p_from IS NOT NULL AND p_to IS NOT NULL
      AND p_from <= p_to AND p_to - p_from <= 365
      AND p_variant_id IS NOT NULL
      AND p_office_id = 1
), calendar AS (
    SELECT p.company_id, p.office_id, p.variant_id, (p.date_from + d)::date AS series_date
    FROM params p
    CROSS JOIN LATERAL generate_series(0, (p.date_to - p.date_from)) d
), snapshots AS (
    SELECT s.company_id, s.office_id, s.variant_id, s.snapshot_date,
           s.variant_code, s.quantity, s.quantity_reserved,
           s.quantity_available, s.captured_at
    FROM integraciones.bsale_stock_daily_snapshots s
    JOIN params p ON p.company_id = s.company_id
                 AND p.office_id = s.office_id
                 AND p.variant_id = s.variant_id
    WHERE s.snapshot_date BETWEEN p.date_from AND p.date_to
), effective_events AS (
    SELECT e.company_id, e.office_id, e.variant_id, e.event_date,
           e.variant_stock_after
    FROM integraciones.bsale_stock_kardex_events e
    JOIN params p ON p.company_id = e.company_id
                 AND p.office_id = e.office_id
                 AND p.variant_id = e.variant_id
    WHERE e.event_date BETWEEN p.date_from AND p.date_to
      AND COALESCE(e.source_state, 0) = 0
      AND e.update_stock IS NOT FALSE
      AND e.quantity_delta <> 0
      AND COALESCE(NULLIF(btrim(e.raw_json #>> '{header,state}'), ''), '0') = '0'
      AND (e.source_type NOT IN ('RETURN', 'RECEPTION') OR e.quantity_delta > 0)
      AND (e.source_type NOT IN ('CONSUMPTION', 'SHIPPING') OR e.quantity_delta < 0)
      AND (e.source_type <> 'RETURN' OR COALESCE(NULLIF(btrim(e.raw_json #>> '{header,credit_note,state}'), ''), '0') = '0')
      AND NOT (
          e.source_type = 'RECEPTION'
          AND EXISTS (
              SELECT 1
              FROM integraciones.bsale_stock_kardex_events r
              WHERE r.company_id = e.company_id
                AND r.office_id = e.office_id
                AND r.variant_id = e.variant_id
                AND r.source_type = 'RETURN'
                AND r.event_date = e.event_date
                AND r.quantity_delta = e.quantity_delta
                AND r.variant_stock_after IS NOT DISTINCT FROM e.variant_stock_after
                AND COALESCE(r.source_state, 0) = 0
                AND r.update_stock IS NOT FALSE
                AND r.quantity_delta > 0
                AND COALESCE(NULLIF(btrim(r.raw_json #>> '{header,state}'), ''), '0') = '0'
                AND COALESCE(NULLIF(btrim(r.raw_json #>> '{header,credit_note,state}'), ''), '0') = '0'
                AND e.raw_json #>> '{header,note}' = r.source_header_id::text
                AND e.raw_json #>> '{header,documentNumber}'
                    = r.raw_json #>> '{header,credit_note,number}'
          )
      )
), event_days AS (
    SELECT company_id, office_id, variant_id, event_date,
           count(*)::int AS event_count,
           min(variant_stock_after) AS min_stock_after,
           bool_or(variant_stock_after <= 0)
               FILTER (WHERE variant_stock_after IS NOT NULL) AS zero_observed
    FROM effective_events
    GROUP BY company_id, office_id, variant_id, event_date
), daily_rows AS (
    SELECT c.series_date, c.variant_id, c.office_id,
           coalesce(s.variant_code, v.code) AS variant_code,
           s.quantity AS physical_quantity,
           s.quantity_reserved AS reserved_quantity,
           s.quantity_available AS available_quantity,
           CASE WHEN s.quantity IS NOT NULL THEN 'SNAPSHOT' ELSE 'UNKNOWN' END
               AS physical_evidence,
           CASE WHEN s.quantity_reserved IS NOT NULL THEN 'SNAPSHOT' ELSE 'UNKNOWN' END
               AS reserved_evidence,
           CASE WHEN s.quantity_available IS NOT NULL THEN 'SNAPSHOT' ELSE 'UNKNOWN' END
               AS available_evidence,
           CASE
             WHEN coalesce(e.zero_observed, false) OR s.quantity <= 0 THEN true
             WHEN s.quantity IS NOT NULL THEN false
             ELSE NULL
           END AS physical_break_confirmed,
           CASE
             WHEN coalesce(e.zero_observed, false) AND s.quantity <= 0 THEN 'BOTH'
             WHEN coalesce(e.zero_observed, false) THEN 'INTRADAY'
             WHEN s.quantity <= 0 THEN 'SNAPSHOT'
             ELSE NULL
           END AS physical_break_scope,
           CASE WHEN s.quantity_available IS NULL THEN NULL
                ELSE s.quantity_available <= 0 END AS commercial_break_confirmed,
           (s.snapshot_date IS NOT NULL) AS snapshot_present,
           s.captured_at AS snapshot_captured_at,
           coalesce(e.event_count, 0) AS intraday_event_count,
           e.min_stock_after AS intraday_min_stock_after,
           coalesce(e.zero_observed, false) AS intraday_zero_observed
    FROM calendar c
    LEFT JOIN snapshots s ON s.company_id = c.company_id
                          AND s.office_id = c.office_id
                          AND s.variant_id = c.variant_id
                          AND s.snapshot_date = c.series_date
    LEFT JOIN event_days e ON e.company_id = c.company_id
                           AND e.office_id = c.office_id
                           AND e.variant_id = c.variant_id
                           AND e.event_date = c.series_date
    LEFT JOIN integraciones.bsale_variants v ON v.company_id = c.company_id
                                             AND v.bsale_id = c.variant_id
), coverage AS (
    SELECT jsonb_build_object(
      'total_days', count(*)::int,
      'physical', jsonb_build_object(
        'observed_days', count(*) FILTER (WHERE physical_quantity IS NOT NULL)::int,
        'unknown_days', count(*) FILTER (WHERE physical_quantity IS NULL)::int),
      'reserved', jsonb_build_object(
        'observed_days', count(*) FILTER (WHERE reserved_quantity IS NOT NULL)::int,
        'unknown_days', count(*) FILTER (WHERE reserved_quantity IS NULL)::int),
      'available', jsonb_build_object(
        'observed_days', count(*) FILTER (WHERE available_quantity IS NOT NULL)::int,
        'unknown_days', count(*) FILTER (WHERE available_quantity IS NULL)::int),
      'intraday', jsonb_build_object(
        'days_with_events', count(*) FILTER (WHERE intraday_event_count > 0)::int,
        'days_with_zero', count(*) FILTER (WHERE intraday_zero_observed)::int)
    ) AS value
    FROM daily_rows
)
SELECT jsonb_build_object(
  'coverage', coalesce((SELECT value FROM coverage), '{}'::jsonb),
  'rows', coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.series_date)
                    FROM daily_rows d), '[]'::jsonb)
);
$$;

REVOKE ALL ON FUNCTION public.proveedores_stock_inventory_series_v1(uuid, int, int, date, date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_stock_inventory_series_v1(uuid, int, int, date, date)
  TO service_role;
