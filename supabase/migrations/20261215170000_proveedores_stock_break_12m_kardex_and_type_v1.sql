-- PROV-STOCK-08: Corrección final del consolidado histórico 12M.
-- - Agrupa intervalos conservando break_type por día (sin fusionar PHYSICAL+COMMERCIAL en BOTH).
-- - Protege ambos extremos de intervalos y serializa concurrencia por empresa.
-- - Concilia cobertura y conteos históricos en refrescos parciales.
-- - Alcance exclusivo Casa Matriz (office_id = 1).
-- - Concilia filtros Kardex con serie individual (estados nulos y devoluciones inválidas).
-- - No marca quiebre intradiario como jornada completa ni como quiebre abierto.
-- - Propaga break_type en RPC de detalle y ranking.

ALTER TABLE integraciones.bsale_stock_break_intervals_12m
    ADD COLUMN IF NOT EXISTS break_type text NOT NULL DEFAULT 'COMMERCIAL'
    CHECK (break_type IN ('PHYSICAL', 'COMMERCIAL', 'BOTH'));

CREATE OR REPLACE FUNCTION public.proveedores_refresh_stock_break_intervals_12m_v1(
    p_company_id uuid,
    p_from date DEFAULT NULL,
    p_to date DEFAULT NULL,
    p_office_ids int[] DEFAULT NULL,
    p_since_ingested_at timestamptz DEFAULT NULL,
    p_enable_reconstruction boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_kardex_from date;
    v_snapshots_from date;
    v_coverage_to date;
    v_late_from date;
    v_from date;
    v_to date;
    v_recompute_from date;
    v_recompute_to date;
    v_office_count int := 0;
    v_upserted int := 0;
    v_coverage_rows int := 0;
BEGIN
    -- Serializa refrescos concurrentes de la misma empresa
    PERFORM pg_advisory_xact_lock(
        hashtext('proveedores_refresh_stock_break_intervals_12m_v1:' || p_company_id::text)
    );

    SELECT min(e.event_date), max(e.event_date)
    INTO v_kardex_from, v_coverage_to
    FROM integraciones.bsale_stock_kardex_events e
    WHERE e.company_id = p_company_id
      AND e.office_id = 1;

    SELECT min(s.snapshot_date), GREATEST(COALESCE(v_coverage_to, max(s.snapshot_date)), max(s.snapshot_date))
    INTO v_snapshots_from, v_coverage_to
    FROM integraciones.bsale_stock_daily_snapshots s
    WHERE s.company_id = p_company_id
      AND s.office_id = 1;

    v_to := COALESCE(p_to, v_coverage_to, CURRENT_DATE);
    v_from := COALESCE(p_from, LEAST(COALESCE(v_kardex_from, v_to), COALESCE(v_snapshots_from, v_to)), v_to - 364);

    IF p_since_ingested_at IS NOT NULL THEN
        SELECT min(e.event_date)
        INTO v_late_from
        FROM integraciones.bsale_stock_kardex_events e
        WHERE e.company_id = p_company_id
          AND e.office_id = 1
          AND e.created_at >= p_since_ingested_at;

        IF v_late_from IS NOT NULL AND v_late_from < v_from THEN
            v_from := v_late_from;
        END IF;
    END IF;

    -- Protege ambos extremos de intervalos existentes superpuestos o contiguos
    SELECT
        LEAST(v_from, COALESCE(min(i.start_date), v_from)),
        GREATEST(v_to, COALESCE(max(i.end_date), v_to))
    INTO v_recompute_from, v_recompute_to
    FROM integraciones.bsale_stock_break_intervals_12m i
    WHERE i.company_id = p_company_id
      AND i.end_date >= (v_from - 1)
      AND i.start_date <= (v_to + 1);

    -- Alcance exclusivo Casa Matriz (office_id = 1)
    DROP TABLE IF EXISTS _authorized_offices;
    CREATE TEMP TABLE _authorized_offices ON COMMIT DROP AS
    SELECT 1 AS office_id
    WHERE p_office_ids IS NULL
       OR cardinality(p_office_ids) = 0
       OR 1 = ANY(p_office_ids);

    SELECT count(*)::int INTO v_office_count FROM _authorized_offices;
    IF v_office_count = 0 THEN
        RETURN jsonb_build_object(
            'ok', true,
            'from', v_recompute_from,
            'to', v_recompute_to,
            'intervalsUpserted', 0,
            'coverageRows', 0,
            'reason', 'casa_matriz_excluded'
        );
    END IF;

    -- Filtros Kardex conciliados con proveedores_stock_inventory_series_v1
    DROP TABLE IF EXISTS _effective_kardex_12m;
    CREATE TEMP TABLE _effective_kardex_12m ON COMMIT DROP AS
    SELECT
        e.office_id,
        e.variant_id,
        e.event_date,
        e.quantity_delta,
        e.variant_stock_after
    FROM integraciones.bsale_stock_kardex_events e
    JOIN _authorized_offices ao ON ao.office_id = e.office_id
    WHERE e.company_id = p_company_id
      AND e.event_date BETWEEN v_recompute_from AND v_recompute_to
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
                AND r.source_type = 'RETURN'
                AND r.event_date = e.event_date
                AND r.variant_id = e.variant_id
                AND r.quantity_delta = e.quantity_delta
                AND r.variant_stock_after IS NOT DISTINCT FROM e.variant_stock_after
                AND COALESCE(r.source_state, 0) = 0
                AND r.update_stock IS NOT FALSE
                AND r.quantity_delta > 0
                AND COALESCE(NULLIF(btrim(r.raw_json #>> '{header,state}'), ''), '0') = '0'
                AND COALESCE(NULLIF(btrim(r.raw_json #>> '{header,credit_note,state}'), ''), '0') = '0'
                AND e.raw_json #>> '{header,note}' = r.source_header_id::text
                AND e.raw_json #>> '{header,documentNumber}' = r.raw_json #>> '{header,credit_note,number}'
          )
      );
    CREATE INDEX ON _effective_kardex_12m (variant_id, event_date);

    DROP TABLE IF EXISTS _reconstructed_breaks_12m;
    CREATE TEMP TABLE _reconstructed_breaks_12m ON COMMIT DROP AS
    WITH daily_kardex AS (
        SELECT
            variant_id,
            event_date AS day_date,
            SUM(COALESCE(quantity_delta, 0))::numeric AS net_delta,
            COALESCE(bool_or(variant_stock_after <= 0) FILTER (WHERE variant_stock_after IS NOT NULL), false) AS intraday_zero_observed
        FROM _effective_kardex_12m
        GROUP BY variant_id, event_date
    ),
    daily_snapshots AS (
        SELECT
            s.variant_id,
            s.snapshot_date AS day_date,
            SUM(s.quantity)::numeric AS physical_qty,
            CASE
                WHEN NOT bool_or(s.quantity_available IS NULL)
                THEN SUM(s.quantity_available)::numeric
                ELSE NULL
            END AS available_qty
        FROM integraciones.bsale_stock_daily_snapshots s
        JOIN _authorized_offices ao ON ao.office_id = s.office_id
        WHERE s.company_id = p_company_id
          AND s.snapshot_date BETWEEN v_recompute_from AND v_recompute_to
          AND s.quantity IS NOT NULL
        GROUP BY s.variant_id, s.snapshot_date
    ),
    current_anchor AS (
        SELECT
            c.variant_id,
            (c.synced_at AT TIME ZONE 'America/Santiago')::date AS day_date,
            SUM(c.quantity)::numeric AS physical_qty,
            CASE
                WHEN NOT bool_or(c.quantity_available IS NULL)
                THEN SUM(c.quantity_available)::numeric
                ELSE NULL
            END AS available_qty
        FROM integraciones.bsale_stock_current c
        JOIN _authorized_offices ao ON ao.office_id = c.office_id
        WHERE c.company_id = p_company_id
          AND (c.synced_at AT TIME ZONE 'America/Santiago')::date BETWEEN v_recompute_from AND v_recompute_to
          AND c.quantity IS NOT NULL
        GROUP BY c.variant_id, (c.synced_at AT TIME ZONE 'America/Santiago')::date
    ),
    variants_in_scope AS (
        SELECT variant_id, min(day_date) AS first_date
        FROM (
            SELECT variant_id, day_date FROM daily_snapshots
            UNION ALL
            SELECT variant_id, day_date FROM daily_kardex
            UNION ALL
            SELECT variant_id, day_date FROM current_anchor
        ) u
        GROUP BY variant_id
    ),
    calendar_grid AS (
        SELECT
            v.variant_id,
            v.first_date,
            (v_recompute_from + gs)::date AS day_date
        FROM variants_in_scope v
        CROSS JOIN generate_series(0, (v_recompute_to - v_recompute_from)) AS gs
        WHERE (v_recompute_from + gs)::date >= v.first_date
    ),
    joined_days AS (
        SELECT
            cg.variant_id,
            cg.day_date,
            COALESCE(dk.net_delta, 0)::numeric AS net_delta,
            COALESCE(dk.intraday_zero_observed, false) AS intraday_zero_observed,
            SUM(COALESCE(dk.net_delta, 0)) OVER (
                PARTITION BY cg.variant_id
                ORDER BY cg.day_date
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS cum_delta,
            COALESCE(ds.available_qty, ca.available_qty) AS obs_available_qty,
            COALESCE(ds.physical_qty, ca.physical_qty) AS anchor_physical_qty,
            CASE
                WHEN COALESCE(ds.physical_qty, ca.physical_qty) IS NOT NULL THEN cg.day_date
                ELSE NULL
            END AS anchor_day
        FROM calendar_grid cg
        LEFT JOIN daily_kardex dk
          ON dk.variant_id = cg.variant_id AND dk.day_date = cg.day_date
        LEFT JOIN daily_snapshots ds
          ON ds.variant_id = cg.variant_id AND ds.day_date = cg.day_date
        LEFT JOIN current_anchor ca
          ON ca.variant_id = cg.variant_id AND ca.day_date = cg.day_date
    ),
    anchor_bounds AS (
        SELECT
            jd.*,
            MAX(jd.anchor_day) OVER (
                PARTITION BY jd.variant_id
                ORDER BY jd.day_date
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS prev_anchor_day,
            MIN(jd.anchor_day) OVER (
                PARTITION BY jd.variant_id
                ORDER BY jd.day_date
                ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING
            ) AS next_anchor_day
        FROM joined_days jd
    ),
    anchor_values AS (
        SELECT
            ab.*,
            pa.anchor_physical_qty AS prev_anchor_physical,
            pa.cum_delta AS prev_anchor_cum_delta,
            na.anchor_physical_qty AS next_anchor_physical,
            na.cum_delta AS next_anchor_cum_delta
        FROM anchor_bounds ab
        LEFT JOIN joined_days pa
          ON pa.variant_id = ab.variant_id AND pa.day_date = ab.prev_anchor_day
        LEFT JOIN joined_days na
          ON na.variant_id = ab.variant_id AND na.day_date = ab.next_anchor_day
    ),
    break_flags AS (
        SELECT
            av.*,
            (av.intraday_zero_observed
              OR (av.anchor_physical_qty IS NOT NULL AND av.anchor_physical_qty <= 0)) AS is_physical_break,
            (av.obs_available_qty IS NOT NULL AND av.obs_available_qty <= 0) AS is_commercial_break,
            -- Solo un cierre observado (snapshot/current) en cero permite considerar quiebre abierto
            ((av.anchor_physical_qty IS NOT NULL AND av.anchor_physical_qty <= 0)
              OR (av.obs_available_qty IS NOT NULL AND av.obs_available_qty <= 0)) AS is_closing_break,
            (p_enable_reconstruction
             AND av.prev_anchor_physical IS NOT NULL
             AND av.next_anchor_physical IS NOT NULL
             AND ABS(
                 (av.prev_anchor_physical + (av.next_anchor_cum_delta - av.prev_anchor_cum_delta))
                 - av.next_anchor_physical
             ) <= 0.01) AS is_reconciled
        FROM anchor_values av
    ),
    classified AS (
        SELECT
            bf.variant_id,
            bf.day_date,
            CASE
                WHEN bf.is_physical_break OR bf.is_commercial_break THEN 'OBSERVED'
                WHEN bf.obs_available_qty IS NOT NULL THEN 'IN_STOCK'
                WHEN bf.is_reconciled
                 AND (bf.next_anchor_physical - (bf.next_anchor_cum_delta - bf.cum_delta)) <= 0
                    THEN 'RECONSTRUCTED'
                ELSE 'UNKNOWN'
            END AS day_status,
            CASE
                WHEN bf.is_physical_break AND bf.is_commercial_break THEN 'BOTH'
                WHEN bf.is_physical_break THEN 'PHYSICAL'
                WHEN bf.is_commercial_break THEN 'COMMERCIAL'
                WHEN bf.is_reconciled
                 AND (bf.next_anchor_physical - (bf.next_anchor_cum_delta - bf.cum_delta)) <= 0
                    THEN 'PHYSICAL'
                ELSE NULL
            END AS day_break_type,
            bf.is_closing_break
        FROM break_flags bf
    )
    SELECT variant_id, day_date, day_status, day_break_type, is_closing_break
    FROM classified;

    -- Conciliar cobertura y conteos históricos completos para las variantes tocadas
    WITH touched_variants AS (
        SELECT DISTINCT variant_id FROM _reconstructed_breaks_12m
    ),
    effective_kardex_full AS (
        SELECT e.variant_id, e.event_date, e.variant_stock_after
        FROM integraciones.bsale_stock_kardex_events e
        JOIN touched_variants tv ON tv.variant_id = e.variant_id
        WHERE e.company_id = p_company_id
          AND e.office_id = 1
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
                    AND r.source_type = 'RETURN'
                    AND r.event_date = e.event_date
                    AND r.variant_id = e.variant_id
                    AND r.quantity_delta = e.quantity_delta
                    AND r.variant_stock_after IS NOT DISTINCT FROM e.variant_stock_after
                    AND COALESCE(r.source_state, 0) = 0
                    AND r.update_stock IS NOT FALSE
                    AND r.quantity_delta > 0
                    AND COALESCE(NULLIF(btrim(r.raw_json #>> '{header,state}'), ''), '0') = '0'
                    AND COALESCE(NULLIF(btrim(r.raw_json #>> '{header,credit_note,state}'), ''), '0') = '0'
                    AND e.raw_json #>> '{header,note}' = r.source_header_id::text
                    AND e.raw_json #>> '{header,documentNumber}' = r.raw_json #>> '{header,credit_note,number}'
              )
          )
    ),
    full_observed_days AS (
        SELECT s.variant_id, s.snapshot_date AS obs_date
        FROM integraciones.bsale_stock_daily_snapshots s
        JOIN touched_variants tv ON tv.variant_id = s.variant_id
        WHERE s.company_id = p_company_id
          AND s.office_id = 1
          AND (s.quantity_available IS NOT NULL OR s.quantity <= 0)
        UNION
        SELECT ek.variant_id, ek.event_date AS obs_date
        FROM effective_kardex_full ek
        WHERE ek.variant_stock_after IS NOT NULL
          AND ek.variant_stock_after <= 0
        UNION
        SELECT c.variant_id, (c.synced_at AT TIME ZONE 'America/Santiago')::date AS obs_date
        FROM integraciones.bsale_stock_current c
        JOIN touched_variants tv ON tv.variant_id = c.variant_id
        WHERE c.company_id = p_company_id
          AND c.office_id = 1
          AND (c.quantity_available IS NOT NULL OR c.quantity <= 0)
    ),
    kardex_bounds AS (
        SELECT variant_id, min(event_date) AS kardex_from, max(event_date) AS kardex_to
        FROM effective_kardex_full
        GROUP BY variant_id
    ),
    snapshot_bounds AS (
        SELECT s.variant_id, min(s.snapshot_date) AS snapshots_from, max(s.snapshot_date) AS snapshots_to
        FROM integraciones.bsale_stock_daily_snapshots s
        JOIN touched_variants tv ON tv.variant_id = s.variant_id
        WHERE s.company_id = p_company_id
          AND s.office_id = 1
        GROUP BY s.variant_id
    ),
    current_bounds AS (
        SELECT c.variant_id, max((c.synced_at AT TIME ZONE 'America/Santiago')::date) AS current_to
        FROM integraciones.bsale_stock_current c
        JOIN touched_variants tv ON tv.variant_id = c.variant_id
        WHERE c.company_id = p_company_id
          AND c.office_id = 1
        GROUP BY c.variant_id
    ),
    full_bounds AS (
        SELECT
            tv.variant_id,
            kb.kardex_from,
            sb.snapshots_from,
            GREATEST(kb.kardex_to, sb.snapshots_to, cb.current_to) AS coverage_to
        FROM touched_variants tv
        LEFT JOIN kardex_bounds kb ON kb.variant_id = tv.variant_id
        LEFT JOIN snapshot_bounds sb ON sb.variant_id = tv.variant_id
        LEFT JOIN current_bounds cb ON cb.variant_id = tv.variant_id
    ),
    obs_counts AS (
        SELECT variant_id, count(*)::int AS observed_days_count
        FROM full_observed_days
        GROUP BY variant_id
    )
    INSERT INTO integraciones.bsale_stock_break_coverage_12m (
        company_id, office_id, variant_id, kardex_from, snapshots_from, reconciled_from, coverage_to,
        observed_days_count, unknown_days_count, refreshed_at
    )
    SELECT
        p_company_id,
        1,
        fb.variant_id,
        fb.kardex_from,
        fb.snapshots_from,
        fb.snapshots_from,
        fb.coverage_to,
        COALESCE(oc.observed_days_count, 0),
        GREATEST(
            0,
            COALESCE((fb.coverage_to - LEAST(fb.kardex_from, fb.snapshots_from) + 1), 0)
            - COALESCE(oc.observed_days_count, 0)
        )::int,
        now()
    FROM full_bounds fb
    LEFT JOIN obs_counts oc ON oc.variant_id = fb.variant_id
    WHERE fb.coverage_to IS NOT NULL
    ON CONFLICT (company_id, office_id, variant_id) DO UPDATE
    SET kardex_from = EXCLUDED.kardex_from,
        snapshots_from = EXCLUDED.snapshots_from,
        reconciled_from = EXCLUDED.reconciled_from,
        coverage_to = EXCLUDED.coverage_to,
        observed_days_count = EXCLUDED.observed_days_count,
        unknown_days_count = EXCLUDED.unknown_days_count,
        refreshed_at = now();

    GET DIAGNOSTICS v_coverage_rows = ROW_COUNT;

    DELETE FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = p_company_id
      AND start_date >= v_recompute_from
      AND start_date <= v_recompute_to;

    -- Agrupa conservando day_break_type por día (no mezcla PHYSICAL y COMMERCIAL en BOTH)
    WITH numbered AS (
        SELECT
            variant_id,
            day_date,
            day_status AS evidence_level,
            day_break_type,
            is_closing_break,
            day_date - (ROW_NUMBER() OVER (
                PARTITION BY variant_id, day_status, day_break_type
                ORDER BY day_date
            ))::int AS grp
        FROM _reconstructed_breaks_12m
        WHERE day_status IN ('OBSERVED', 'RECONSTRUCTED')
    ),
    grouped AS (
        SELECT
            variant_id,
            evidence_level,
            day_break_type AS break_type,
            min(day_date) AS start_date,
            max(day_date) AS end_date,
            count(*)::int AS days_without_stock,
            COALESCE(bool_or(is_closing_break) FILTER (WHERE day_date = v_recompute_to), false) AS is_open
        FROM numbered
        GROUP BY variant_id, evidence_level, day_break_type, grp
    )
    INSERT INTO integraciones.bsale_stock_break_intervals_12m (
        company_id, variant_id, start_date, end_date, days_without_stock, evidence_level, is_open, break_type, refreshed_at
    )
    SELECT
        p_company_id,
        variant_id,
        start_date,
        end_date,
        days_without_stock,
        evidence_level,
        is_open,
        break_type,
        now()
    FROM grouped
    ON CONFLICT (company_id, variant_id, start_date) DO UPDATE
    SET end_date = EXCLUDED.end_date,
        days_without_stock = EXCLUDED.days_without_stock,
        evidence_level = EXCLUDED.evidence_level,
        is_open = EXCLUDED.is_open,
        break_type = EXCLUDED.break_type,
        refreshed_at = now();

    GET DIAGNOSTICS v_upserted = ROW_COUNT;

    RETURN jsonb_build_object(
        'ok', true,
        'from', v_recompute_from,
        'to', v_recompute_to,
        'intervalsUpserted', v_upserted,
        'coverageRows', v_coverage_rows
    );
END;
$$;

REVOKE ALL ON FUNCTION public.proveedores_refresh_stock_break_intervals_12m_v1(uuid, date, date, int[], timestamptz, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_refresh_stock_break_intervals_12m_v1(uuid, date, date, int[], timestamptz, boolean) TO service_role;

-- Actualizar RPC de detalle de quiebres para transmitir break_types
DROP FUNCTION IF EXISTS public.proveedores_stockout_period_detail_v1(uuid, uuid, date, date, text);

CREATE FUNCTION public.proveedores_stockout_period_detail_v1(
  p_company_id uuid, p_supplier_id uuid, p_from date, p_to date, p_sku text DEFAULT NULL
)
RETURNS TABLE (
  sku text, description text, start_date date, end_date date,
  observed_days integer, evidence_levels text[], break_types text[], last_evidence_date date,
  stock_available numeric, stock_synced_at timestamptz,
  snapshots_from date, coverage_to date, observed_days_count integer, unknown_days_count integer
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH supplier_ids AS (
    SELECT s.id FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id AND s.id = p_supplier_id
    UNION
    SELECT s.id FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
      AND EXISTS (SELECT 1 FROM adquisiciones.suppliers root WHERE root.company_id = p_company_id AND root.id = p_supplier_id)
  ), products AS (
    SELECT DISTINCT p.sku, p.bsale_variant_id AS variant_id,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS description
    FROM adquisiciones.products p
    WHERE p.company_id = p_company_id
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
      AND p.bsale_variant_id IS NOT NULL
      AND (p_sku IS NULL OR p.sku = p_sku)
      AND EXISTS (SELECT 1 FROM adquisiciones.product_supplier_mappings m
        JOIN supplier_ids s ON s.id = m.supplier_id
        WHERE m.company_id = p_company_id AND m.is_active = true AND btrim(m.sku) = p.sku)
  ), variant_map AS (
    SELECT DISTINCT ON (variant_id) variant_id, sku, description
    FROM products ORDER BY variant_id, sku COLLATE "C" DESC, description
  ), intervals AS (
    SELECT vm.sku, vm.description, i.evidence_level, i.break_type, i.end_date AS evidence_end,
      GREATEST(i.start_date, p_from) AS starts,
      LEAST(i.end_date, p_to) AS ends
    FROM variant_map vm
    JOIN integraciones.bsale_stock_break_intervals_12m i
      ON i.company_id = p_company_id AND i.variant_id = vm.variant_id
    WHERE p_from <= p_to AND p_to - p_from <= 365
      AND i.start_date <= p_to AND i.end_date >= p_from
  ), aggregated AS (
    SELECT i.sku, min(i.description) AS description, min(i.starts) AS starts,
      max(i.ends) AS ends, max(i.evidence_end) AS last_evidence_date,
      array_agg(DISTINCT i.evidence_level ORDER BY i.evidence_level) AS levels,
      array_agg(DISTINCT i.break_type ORDER BY i.break_type) AS break_types,
      range_agg(daterange(i.starts, i.ends, '[]')) FILTER (WHERE i.evidence_level = 'OBSERVED') AS observed_ranges
    FROM intervals i GROUP BY i.sku
  ), stock AS (
    SELECT vm.sku,
      CASE WHEN count(c.variant_id) = count(*) AND NOT bool_or(c.quantity_available IS NULL)
        THEN sum(c.quantity_available)::numeric ELSE NULL END AS available,
      CASE WHEN count(c.variant_id) = count(*) THEN min(c.synced_at) ELSE NULL END AS synced_at
    FROM variant_map vm JOIN aggregated a ON a.sku = vm.sku
    LEFT JOIN integraciones.bsale_stock_current c
      ON c.company_id = p_company_id AND c.variant_id = vm.variant_id AND c.office_id = 1
    GROUP BY vm.sku
  ), coverage AS (
    SELECT vm.sku,
      min(c.snapshots_from) AS snapshots_from,
      max(c.coverage_to) AS coverage_to,
      CASE WHEN count(*) = 1 THEN max(c.observed_days_count) ELSE NULL END AS observed_days_count,
      CASE WHEN count(*) = 1 THEN max(c.unknown_days_count) ELSE NULL END AS unknown_days_count
    FROM variant_map vm JOIN aggregated a ON a.sku = vm.sku
    LEFT JOIN integraciones.bsale_stock_break_coverage_12m c
      ON c.company_id = p_company_id AND c.variant_id = vm.variant_id AND c.office_id = 1
    GROUP BY vm.sku
  )
  SELECT a.sku, a.description, a.starts, a.ends,
    COALESCE((SELECT sum(upper(r) - lower(r))::integer FROM unnest(a.observed_ranges) r), 0),
    a.levels, a.break_types, a.last_evidence_date, s.available, s.synced_at,
    c.snapshots_from, c.coverage_to, c.observed_days_count, c.unknown_days_count
  FROM aggregated a LEFT JOIN stock s ON s.sku = a.sku LEFT JOIN coverage c ON c.sku = a.sku
  ORDER BY a.sku;
$$;
REVOKE ALL ON FUNCTION public.proveedores_stockout_period_detail_v1(uuid, uuid, date, date, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_stockout_period_detail_v1(uuid, uuid, date, date, text) TO service_role;

-- Actualizar RPC de ranking para incluir cobertura Kardex y transmitir stockout_break_types
DROP FUNCTION IF EXISTS public.proveedores_product_ranking_v1(uuid, uuid, date, date, text[]);

CREATE FUNCTION public.proveedores_product_ranking_v1(
  p_company_id uuid,
  p_supplier_id uuid,
  p_from date,
  p_to date,
  p_internal_ruts text[] DEFAULT ARRAY[]::text[]
)
RETURNS TABLE (
  sku text,
  description text,
  variant_id integer,
  units_sold numeric,
  units_uncertain boolean,
  sales_net numeric,
  cogs_net numeric,
  profit_net numeric,
  margin_pct numeric,
  cogs_complete boolean,
  stock_available numeric,
  stockout_days integer,
  stockout_break_types text[]
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH supplier_ids AS (
    SELECT p_supplier_id AS id
    UNION
    SELECT s.id
    FROM adquisiciones.suppliers s
    WHERE s.company_id = p_company_id
      AND s.parent_supplier_id = p_supplier_id
      AND s.is_active = true
  ),
  supplier_skus AS (
    SELECT DISTINCT btrim(m.sku) AS sku
    FROM adquisiciones.product_supplier_mappings m
    JOIN supplier_ids s ON s.id = m.supplier_id
    WHERE m.company_id = p_company_id
      AND m.is_active = true
      AND m.sku IS NOT NULL
      AND btrim(m.sku) <> ''
  ),
  supplier_products AS (
    SELECT
      p.sku,
      COALESCE(NULLIF(btrim(p.description), ''), p.sku) AS description,
      p.bsale_variant_id AS variant_id
    FROM adquisiciones.products p
    JOIN supplier_skus s ON s.sku = p.sku
    WHERE p.company_id = p_company_id
      AND p.id <> 'b63ed5b6-2cd5-48f2-b9bc-746962e2484a'::uuid
  ),
  sku_list AS (
    SELECT COALESCE(array_agg(sku), ARRAY[]::text[]) AS skus FROM supplier_skus
  ),
  variant_map AS (
    SELECT DISTINCT ON (p.variant_id)
      p.variant_id,
      p.sku
    FROM supplier_products p
    WHERE p.variant_id IS NOT NULL
    ORDER BY p.variant_id, p.sku DESC
  ),
  variant_list AS (
    SELECT COALESCE(array_agg(variant_id), ARRAY[]::integer[]) AS variant_ids FROM variant_map
  ),
  matched_details AS (
    SELECT d.bsale_document_id, sp.sku, sp.variant_id, d.quantity, d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    JOIN supplier_products sp ON sp.sku = d.variant_code
    WHERE d.company_id = p_company_id
      AND cardinality(sl.skus) > 0
      AND d.variant_code = ANY(sl.skus)
    UNION ALL
    SELECT d.bsale_document_id, vm.sku, vm.variant_id, d.quantity, d.net_amount
    FROM integraciones.bsale_document_details d
    CROSS JOIN sku_list sl
    CROSS JOIN variant_list vl
    JOIN variant_map vm ON vm.variant_id = d.variant_id
    WHERE d.company_id = p_company_id
      AND cardinality(vl.variant_ids) > 0
      AND d.variant_id = ANY(vl.variant_ids)
      AND NOT COALESCE(d.variant_code = ANY(sl.skus), false)
  ),
  period_docs AS (
    SELECT DISTINCT doc.bsale_id, doc.document_type_id, doc.client_id
    FROM integraciones.bsale_documents doc
    JOIN matched_details md ON md.bsale_document_id = doc.bsale_id
    WHERE doc.company_id = p_company_id
      AND doc.state = 0
      AND doc.document_type_id IN (1, 2, 5)
      AND doc.emission_date >= p_from
      AND doc.emission_date <= p_to
  ),
  doc_refs AS (
    SELECT DISTINCT ON (r.bsale_document_id)
      r.bsale_document_id,
      r.reference_code,
      bool_or(ref_doc.document_type_id IN (7, 23)) OVER (PARTITION BY r.bsale_document_id) AS is_excluded
    FROM integraciones.bsale_document_references r
    LEFT JOIN integraciones.bsale_documents ref_doc
      ON ref_doc.company_id = p_company_id
      AND ref_doc.bsale_id = r.referenced_document_id
    WHERE r.company_id = p_company_id
      AND r.bsale_document_id IN (SELECT bsale_id FROM period_docs WHERE document_type_id = 2)
    ORDER BY r.bsale_document_id, r.bsale_id DESC
  ),
  eligible_docs AS (
    SELECT doc.bsale_id, doc.document_type_id, dr.reference_code
    FROM period_docs doc
    LEFT JOIN doc_refs dr ON doc.document_type_id = 2 AND dr.bsale_document_id = doc.bsale_id
    LEFT JOIN integraciones.bsale_clients c ON c.company_id = p_company_id AND c.bsale_client_id = doc.client_id
    CROSS JOIN LATERAL (
      SELECT public.proveedores_canonical_rut(COALESCE(NULLIF(c.code, ''), c.code_clean)) AS val
    ) rut
    WHERE NOT (doc.document_type_id = 2 AND COALESCE(dr.is_excluded, false))
      AND NOT (rut.val IS NOT NULL AND rut.val = ANY(COALESCE(p_internal_ruts, ARRAY[]::text[])))
  ),
  sales_by_sku AS (
    SELECT
      md.sku,
      ROUND(SUM(COALESCE(md.net_amount, 0)::numeric * CASE WHEN ed.document_type_id IN (1, 5) THEN 1 ELSE -1 END), 2) AS sales_net,
      SUM(COALESCE(md.quantity, 0)::numeric * CASE
        WHEN ed.document_type_id IN (1, 5) THEN 1
        WHEN btrim(COALESCE(ed.reference_code, '')) = '1' THEN -1
        ELSE 0
      END) AS units_sold,
      bool_or(ed.document_type_id = 2 AND btrim(COALESCE(ed.reference_code, '')) NOT IN ('1', '2', '3')) AS units_uncertain,
      COUNT(*) AS movement_count,
      COUNT(DISTINCT ed.bsale_id) FILTER (WHERE ed.document_type_id IN (1, 5)) AS gross_doc_count,
      COUNT(DISTINCT ed.bsale_id) FILTER (WHERE ed.document_type_id = 2) AS nc_doc_count
    FROM matched_details md
    JOIN eligible_docs ed ON ed.bsale_id = md.bsale_document_id
    GROUP BY md.sku
  ),
  gross_cogs_by_variant AS (
    SELECT cd.bsale_variant_id AS variant_id, SUM(COALESCE(cd.total_cost, 0)::numeric) AS gross_cogs_net, COUNT(DISTINCT ed.bsale_id) AS cogs_doc_count
    FROM (SELECT DISTINCT bsale_id FROM eligible_docs WHERE document_type_id IN (1, 5)) ed
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    JOIN integraciones.bsale_document_costs bc ON bc.company_id = p_company_id AND bc.bsale_document_id = ed.bsale_id AND bc.status IN ('OBSERVED', 'ZERO_WITH_EVIDENCE')
    JOIN integraciones.bsale_document_cost_details cd ON cd.company_id = p_company_id AND cd.bsale_document_id = ed.bsale_id AND cd.bsale_variant_id = ANY(vl.variant_ids)
    GROUP BY cd.bsale_variant_id
  ),
  nc_sku_share AS (
    SELECT md.sku, ed.bsale_id, SUM(COALESCE(md.net_amount, 0)::numeric) AS sku_nc_net,
      (SELECT NULLIF(SUM(COALESCE(all_d.net_amount, 0)::numeric), 0) FROM integraciones.bsale_document_details all_d WHERE all_d.company_id = p_company_id AND all_d.bsale_document_id = ed.bsale_id) AS total_nc_net
    FROM eligible_docs ed
    JOIN matched_details md ON md.bsale_document_id = ed.bsale_id
    WHERE ed.document_type_id = 2
    GROUP BY md.sku, ed.bsale_id
  ),
  nc_cogs_by_sku AS (
    SELECT ns.sku, COUNT(cnr.bsale_credit_note_id) AS nc_cogs_resolved_count,
      SUM(CASE WHEN cnr.bsale_credit_note_id IS NOT NULL AND ns.total_nc_net IS NOT NULL THEN COALESCE(cnr.reversal_cogs, 0)::numeric * LEAST(1, GREATEST(0, ns.sku_nc_net / ns.total_nc_net)) ELSE 0 END) AS nc_reversal_cogs
    FROM nc_sku_share ns
    LEFT JOIN integraciones.bsale_credit_note_cogs_resolutions cnr
      ON cnr.company_id = p_company_id AND cnr.bsale_credit_note_id = ns.bsale_id
      AND cnr.resolution_status IN ('RESOLVED_PHYSICAL_RETURN', 'RESOLVED_PRICE_ADJUSTMENT', 'RESOLVED_NO_STOCK_REENTRY', 'RESOLVED_MIXED')
    GROUP BY ns.sku
  ),
  stock_by_variant AS (
    SELECT c.variant_id,
      CASE WHEN bool_or(c.quantity_available IS NULL) THEN NULL ELSE SUM(c.quantity_available)::numeric END AS stock_available
    FROM integraciones.bsale_stock_current c
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    WHERE c.company_id = p_company_id AND c.office_id = 1 AND c.variant_id = ANY(vl.variant_ids)
    GROUP BY c.variant_id
  ),
  coverage_by_variant AS (
    SELECT cov.variant_id, SUM(cov.observed_days_count) AS observed_days_count
    FROM integraciones.bsale_stock_break_coverage_12m cov
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    WHERE cov.company_id = p_company_id
      AND cov.office_id = 1
      AND cov.variant_id = ANY(vl.variant_ids)
      AND cov.observed_days_count > 0
      AND cov.coverage_to >= p_from
      AND LEAST(COALESCE(cov.kardex_from, cov.snapshots_from, cov.coverage_to), COALESCE(cov.snapshots_from, cov.coverage_to)) <= p_to
    GROUP BY cov.variant_id
  ),
  stockout_by_variant AS (
    SELECT
      i.variant_id,
      SUM(GREATEST(0, (LEAST(i.end_date, p_to) - GREATEST(i.start_date, p_from)) + 1))::integer AS stockout_days,
      array_agg(DISTINCT i.break_type ORDER BY i.break_type) AS stockout_break_types
    FROM integraciones.bsale_stock_break_intervals_12m i
    JOIN variant_list vl ON cardinality(vl.variant_ids) > 0
    WHERE i.company_id = p_company_id
      AND i.variant_id = ANY(vl.variant_ids)
      AND i.evidence_level = 'OBSERVED'
      AND i.start_date <= p_to
      AND i.end_date >= p_from
    GROUP BY i.variant_id
  )
  SELECT
    sp.sku,
    sp.description,
    sp.variant_id,
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 THEN sbs.units_sold ELSE NULL END AS units_sold,
    COALESCE(sbs.units_uncertain, false) AS units_uncertain,
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 THEN sbs.sales_net ELSE NULL END AS sales_net,
    CASE WHEN COALESCE(gcbv.cogs_doc_count, 0) > 0 OR COALESCE(ncbs.nc_cogs_resolved_count, 0) > 0 THEN ROUND(COALESCE(gcbv.gross_cogs_net, 0) - COALESCE(ncbs.nc_reversal_cogs, 0), 2) ELSE NULL END AS cogs_net,
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 AND (COALESCE(gcbv.cogs_doc_count, 0) > 0 OR COALESCE(ncbs.nc_cogs_resolved_count, 0) > 0) THEN ROUND(sbs.sales_net - (COALESCE(gcbv.gross_cogs_net, 0) - COALESCE(ncbs.nc_reversal_cogs, 0)), 2) ELSE NULL END AS profit_net,
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 AND (COALESCE(gcbv.cogs_doc_count, 0) > 0 OR COALESCE(ncbs.nc_cogs_resolved_count, 0) > 0) AND sbs.sales_net > 0 THEN ROUND(((sbs.sales_net - (COALESCE(gcbv.gross_cogs_net, 0) - COALESCE(ncbs.nc_reversal_cogs, 0))) / sbs.sales_net) * 100, 1) ELSE NULL END AS margin_pct,
    (COALESCE(sbs.gross_doc_count, 0) <= COALESCE(gcbv.cogs_doc_count, 0) AND COALESCE(sbs.nc_doc_count, 0) <= COALESCE(ncbs.nc_cogs_resolved_count, 0)) AS cogs_complete,
    sbv.stock_available,
    CASE
      WHEN COALESCE(sov.stockout_days, 0) > 0 THEN sov.stockout_days
      WHEN COALESCE(cov.observed_days_count, 0) > 0 THEN 0
      ELSE NULL
    END AS stockout_days,
    COALESCE(sov.stockout_break_types, ARRAY[]::text[]) AS stockout_break_types
  FROM supplier_products sp
  LEFT JOIN sales_by_sku sbs ON sbs.sku = sp.sku
  LEFT JOIN gross_cogs_by_variant gcbv ON gcbv.variant_id = sp.variant_id
  LEFT JOIN nc_cogs_by_sku ncbs ON ncbs.sku = sp.sku
  LEFT JOIN stock_by_variant sbv ON sbv.variant_id = sp.variant_id
  LEFT JOIN coverage_by_variant cov ON cov.variant_id = sp.variant_id
  LEFT JOIN stockout_by_variant sov ON sov.variant_id = sp.variant_id
  ORDER BY
    CASE WHEN COALESCE(sbs.movement_count, 0) > 0 THEN sbs.sales_net ELSE NULL END DESC NULLS LAST,
    sp.sku ASC;
$$;

REVOKE ALL ON FUNCTION public.proveedores_product_ranking_v1(uuid, uuid, date, date, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_product_ranking_v1(uuid, uuid, date, date, text[]) TO service_role;
