-- PROV-04.2: Propuesta SQL definitiva corregida para quiebres históricos consolidados (12M)
-- Preserva íntegramente el modelo existente de 60 días (bsale_stock_break_intervals_60d).
-- NO aplicar remotamente sin autorización explícita de Carlos.

CREATE TABLE IF NOT EXISTS integraciones.bsale_stock_break_intervals_12m (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES core.companies(id),
    variant_id int NOT NULL,
    start_date date NOT NULL,
    end_date date NOT NULL,
    days_without_stock int NOT NULL,
    evidence_level text NOT NULL CHECK (evidence_level IN ('OBSERVED', 'RECONSTRUCTED')),
    is_open boolean NOT NULL DEFAULT false,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, variant_id, start_date)
);

CREATE INDEX IF NOT EXISTS idx_bsale_stock_break_intervals_12m_lookup
    ON integraciones.bsale_stock_break_intervals_12m(company_id, variant_id, start_date, end_date);

-- Cobertura efectiva por variante y oficina del inventario centralizado autorizado
CREATE TABLE IF NOT EXISTS integraciones.bsale_stock_break_coverage_12m (
    company_id uuid NOT NULL REFERENCES core.companies(id),
    office_id int NOT NULL,
    variant_id int NOT NULL,
    kardex_from date,
    snapshots_from date,
    reconciled_from date,
    coverage_to date,
    observed_days_count int NOT NULL DEFAULT 0,
    unknown_days_count int NOT NULL DEFAULT 0,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (company_id, office_id, variant_id)
);

CREATE INDEX IF NOT EXISTS idx_bsale_stock_break_coverage_12m_variant
    ON integraciones.bsale_stock_break_coverage_12m(company_id, variant_id);

ALTER TABLE integraciones.bsale_stock_break_intervals_12m ENABLE ROW LEVEL SECURITY;
ALTER TABLE integraciones.bsale_stock_break_coverage_12m ENABLE ROW LEVEL SECURITY;

-- Restringir acceso directo; la lectura se expone exclusivamente vía Server Actions
-- que validan permisos comerciales existentes (adquisiciones.suppliers.view + comercial/analisis-comercial).
REVOKE ALL ON integraciones.bsale_stock_break_intervals_12m FROM PUBLIC, anon, authenticated;
REVOKE ALL ON integraciones.bsale_stock_break_coverage_12m FROM PUBLIC, anon, authenticated;
GRANT ALL ON integraciones.bsale_stock_break_intervals_12m TO service_role;
GRANT ALL ON integraciones.bsale_stock_break_coverage_12m TO service_role;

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
    v_office_count int := 0;
    v_upserted int := 0;
    v_coverage_rows int := 0;
BEGIN
    SELECT min(e.event_date), max(e.event_date)
    INTO v_kardex_from, v_coverage_to
    FROM integraciones.bsale_stock_kardex_events e
    WHERE e.company_id = p_company_id;

    SELECT min(s.snapshot_date), GREATEST(COALESCE(v_coverage_to, max(s.snapshot_date)), max(s.snapshot_date))
    INTO v_snapshots_from, v_coverage_to
    FROM integraciones.bsale_stock_daily_snapshots s
    WHERE s.company_id = p_company_id;

    v_to := COALESCE(p_to, v_coverage_to, CURRENT_DATE);
    v_from := COALESCE(p_from, LEAST(COALESCE(v_kardex_from, v_to), COALESCE(v_snapshots_from, v_to)), v_to - 364);

    -- Detectar movimientos tardíos o correcciones desde p_since_ingested_at
    IF p_since_ingested_at IS NOT NULL THEN
        SELECT min(e.event_date)
        INTO v_late_from
        FROM integraciones.bsale_stock_kardex_events e
        WHERE e.company_id = p_company_id
          AND e.created_at >= p_since_ingested_at;

        IF v_late_from IS NOT NULL AND v_late_from < v_from THEN
            v_from := v_late_from;
        END IF;
    END IF;

    -- Garantizar que el refresco incremental no recorte ni elimine intervalos históricos
    -- que ya existían y se extienden hacia/desde la ventana incremental [v_from - 1, v_to].
    SELECT LEAST(v_from, COALESCE(min(i.start_date), v_from))
    INTO v_recompute_from
    FROM integraciones.bsale_stock_break_intervals_12m i
    WHERE i.company_id = p_company_id
      AND i.end_date >= (v_from - 1)
      AND i.start_date <= v_to;

    -- Oficinas centralizadas autorizadas (limpieza previa para llamadas consecutivas en la misma transacción)
    DROP TABLE IF EXISTS _authorized_offices;
    CREATE TEMP TABLE _authorized_offices ON COMMIT DROP AS
    WITH explicit_offices AS (
        SELECT DISTINCT unnest(p_office_ids) AS office_id
        WHERE p_office_ids IS NOT NULL AND cardinality(p_office_ids) > 0
    ),
    synced_offices AS (
        SELECT DISTINCT bo.bsale_id AS office_id
        FROM integraciones.bsale_offices bo
        WHERE bo.company_id = p_company_id
          AND COALESCE(bo.state, 0) = 0
    ),
    central_fallback AS (
        SELECT DISTINCT c.office_id
        FROM integraciones.bsale_stock_current c
        WHERE c.company_id = p_company_id
    )
    SELECT office_id FROM explicit_offices
    UNION ALL
    SELECT office_id FROM synced_offices WHERE NOT EXISTS (SELECT 1 FROM explicit_offices)
    UNION ALL
    SELECT office_id FROM central_fallback
    WHERE NOT EXISTS (SELECT 1 FROM explicit_offices)
      AND NOT EXISTS (SELECT 1 FROM synced_offices);

    SELECT count(*)::int INTO v_office_count FROM _authorized_offices;
    IF v_office_count = 0 THEN
        RETURN jsonb_build_object(
            'ok', true,
            'from', v_recompute_from,
            'to', v_to,
            'intervalsUpserted', 0,
            'coverageRows', 0,
            'reason', 'no_authorized_offices'
        );
    END IF;

    -- Eventos Kardex efectivos (deduplicando devolución + recepción duplicada)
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
      AND e.event_date BETWEEN v_recompute_from AND v_to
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
                AND e.raw_json #>> '{header,note}' = r.source_header_id::text
                AND e.raw_json #>> '{header,documentNumber}' = r.raw_json #>> '{header,credit_note,number}'
          )
      );
    CREATE INDEX ON _effective_kardex_12m (variant_id, event_date);

    -- 1. Consolidar inventario diario entre oficinas autorizadas + anclas con fecha real
    --    Todo set-based con funciones de ventana (sin subconsultas correlacionadas por día).
    DROP TABLE IF EXISTS _reconstructed_breaks_12m;
    CREATE TEMP TABLE _reconstructed_breaks_12m ON COMMIT DROP AS
    WITH daily_kardex AS (
        SELECT
            variant_id,
            event_date AS day_date,
            SUM(COALESCE(quantity_delta, 0))::numeric AS net_delta
        FROM _effective_kardex_12m
        GROUP BY variant_id, event_date
    ),
    daily_snapshots AS (
        SELECT
            s.variant_id,
            s.snapshot_date AS day_date,
            CASE
                WHEN COUNT(DISTINCT s.office_id) = v_office_count
                 AND NOT bool_or(s.quantity IS NULL)
                THEN SUM(s.quantity)::numeric
                ELSE NULL
            END AS physical_qty,
            CASE
                WHEN COUNT(DISTINCT s.office_id) = v_office_count
                 AND NOT bool_or(s.quantity_available IS NULL)
                THEN SUM(s.quantity_available)::numeric
                ELSE NULL
            END AS available_qty
        FROM integraciones.bsale_stock_daily_snapshots s
        JOIN _authorized_offices ao ON ao.office_id = s.office_id
        WHERE s.company_id = p_company_id
          AND s.snapshot_date BETWEEN v_recompute_from AND v_to
        GROUP BY s.variant_id, s.snapshot_date
    ),
    current_anchor AS (
        SELECT
            c.variant_id,
            (c.synced_at AT TIME ZONE 'America/Santiago')::date AS day_date,
            CASE
                WHEN COUNT(DISTINCT c.office_id) = v_office_count
                 AND NOT bool_or(c.quantity IS NULL)
                THEN SUM(c.quantity)::numeric
                ELSE NULL
            END AS physical_qty,
            CASE
                WHEN COUNT(DISTINCT c.office_id) = v_office_count
                 AND NOT bool_or(c.quantity_available IS NULL)
                THEN SUM(c.quantity_available)::numeric
                ELSE NULL
            END AS available_qty
        FROM integraciones.bsale_stock_current c
        JOIN _authorized_offices ao ON ao.office_id = c.office_id
        WHERE c.company_id = p_company_id
          AND (c.synced_at AT TIME ZONE 'America/Santiago')::date BETWEEN v_recompute_from AND v_to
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
            gs::date AS day_date
        FROM variants_in_scope v
        CROSS JOIN generate_series(v_recompute_from, v_to, interval '1 day') AS gs
        WHERE gs::date >= v.first_date
    ),
    joined_days AS (
        SELECT
            cg.variant_id,
            cg.day_date,
            COALESCE(dk.net_delta, 0)::numeric AS net_delta,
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
            -- Ancla anterior o actual
            MAX(jd.anchor_day) OVER (
                PARTITION BY jd.variant_id
                ORDER BY jd.day_date
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS prev_anchor_day,
            -- Ancla siguiente o actual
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
    classified AS (
        SELECT
            av.variant_id,
            av.day_date,
            CASE
                -- 1. Evidencia directa observada (snapshot diario o stock actual en su fecha real)
                WHEN av.obs_available_qty IS NOT NULL THEN
                    CASE WHEN av.obs_available_qty <= 0 THEN 'OBSERVED' ELSE 'IN_STOCK' END
                -- 2. Reconstrucción física válida solo si está habilitada y el Kardex concilia entre ambas anclas
                WHEN p_enable_reconstruction
                 AND av.prev_anchor_physical IS NOT NULL
                 AND av.next_anchor_physical IS NOT NULL
                 AND ABS(
                     (av.prev_anchor_physical + (av.next_anchor_cum_delta - av.prev_anchor_cum_delta))
                     - av.next_anchor_physical
                 ) <= 0.01 THEN
                    CASE
                        WHEN (av.next_anchor_physical - (av.next_anchor_cum_delta - av.cum_delta)) <= 0
                            THEN 'RECONSTRUCTED'
                        -- Stock físico positivo sin información de reservas no garantiza disponibilidad
                        ELSE 'UNKNOWN'
                    END
                -- 3. Sin anclas conciliadas o sin evidencia suficiente
                ELSE 'UNKNOWN'
            END AS day_status
        FROM anchor_values av
    )
    SELECT variant_id, day_date, day_status
    FROM classified;

    -- Registrar cobertura efectiva por variante y oficina autorizada (diferenciando días observados, sin quiebre y UNKNOWN)
    INSERT INTO integraciones.bsale_stock_break_coverage_12m (
        company_id, office_id, variant_id, kardex_from, snapshots_from, reconciled_from, coverage_to,
        observed_days_count, unknown_days_count, refreshed_at
    )
    SELECT
        p_company_id,
        u.office_id,
        u.variant_id,
        min(u.kardex_date) AS kardex_from,
        min(u.snapshot_date) AS snapshots_from,
        min(u.snapshot_date) AS reconciled_from,
        GREATEST(max(u.kardex_date), max(u.snapshot_date), max(u.current_date_val)) AS coverage_to,
        COALESCE(max(vc.observed_days_count), 0)::int AS observed_days_count,
        COALESCE(max(vc.unknown_days_count), 0)::int AS unknown_days_count,
        now()
    FROM (
        SELECT e.office_id, e.variant_id, e.event_date AS kardex_date, NULL::date AS snapshot_date, NULL::date AS current_date_val
        FROM _effective_kardex_12m e
        UNION ALL
        SELECT s.office_id, s.variant_id, NULL::date, s.snapshot_date, NULL::date
        FROM integraciones.bsale_stock_daily_snapshots s
        JOIN _authorized_offices ao ON ao.office_id = s.office_id
        WHERE s.company_id = p_company_id AND s.snapshot_date BETWEEN v_recompute_from AND v_to
        UNION ALL
        SELECT c.office_id, c.variant_id, NULL::date, NULL::date, (c.synced_at AT TIME ZONE 'America/Santiago')::date
        FROM integraciones.bsale_stock_current c
        JOIN _authorized_offices ao ON ao.office_id = c.office_id
        WHERE c.company_id = p_company_id
    ) u
    LEFT JOIN (
        SELECT
            variant_id,
            COUNT(*) FILTER (WHERE day_status IN ('OBSERVED', 'IN_STOCK')) AS observed_days_count,
            COUNT(*) FILTER (WHERE day_status = 'UNKNOWN') AS unknown_days_count
        FROM _reconstructed_breaks_12m
        GROUP BY variant_id
    ) vc ON vc.variant_id = u.variant_id
    GROUP BY u.office_id, u.variant_id
    ON CONFLICT (company_id, office_id, variant_id) DO UPDATE
    SET kardex_from = LEAST(integraciones.bsale_stock_break_coverage_12m.kardex_from, EXCLUDED.kardex_from),
        snapshots_from = LEAST(integraciones.bsale_stock_break_coverage_12m.snapshots_from, EXCLUDED.snapshots_from),
        reconciled_from = LEAST(integraciones.bsale_stock_break_coverage_12m.reconciled_from, EXCLUDED.reconciled_from),
        coverage_to = GREATEST(integraciones.bsale_stock_break_coverage_12m.coverage_to, EXCLUDED.coverage_to),
        observed_days_count = GREATEST(integraciones.bsale_stock_break_coverage_12m.observed_days_count, EXCLUDED.observed_days_count),
        unknown_days_count = EXCLUDED.unknown_days_count,
        refreshed_at = now();

    GET DIAGNOSTICS v_coverage_rows = ROW_COUNT;

    -- Reemplazar exclusivamente los intervalos cuyo inicio cae en [v_recompute_from, v_to]
    DELETE FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = p_company_id
      AND start_date >= v_recompute_from
      AND start_date <= v_to;

    WITH numbered AS (
        SELECT
            variant_id,
            day_date,
            day_status AS evidence_level,
            day_date - (ROW_NUMBER() OVER (PARTITION BY variant_id, day_status ORDER BY day_date))::int AS grp
        FROM _reconstructed_breaks_12m
        WHERE day_status IN ('OBSERVED', 'RECONSTRUCTED')
    ),
    grouped AS (
        SELECT
            variant_id,
            evidence_level,
            min(day_date) AS start_date,
            max(day_date) AS end_date,
            count(*)::int AS days_without_stock,
            (max(day_date) = v_to) AS is_open
        FROM numbered
        GROUP BY variant_id, evidence_level, grp
    )
    INSERT INTO integraciones.bsale_stock_break_intervals_12m (
        company_id, variant_id, start_date, end_date, days_without_stock, evidence_level, is_open, refreshed_at
    )
    SELECT
        p_company_id,
        variant_id,
        start_date,
        end_date,
        days_without_stock,
        evidence_level,
        is_open,
        now()
    FROM grouped
    ON CONFLICT (company_id, variant_id, start_date) DO UPDATE
    SET end_date = EXCLUDED.end_date,
        days_without_stock = EXCLUDED.days_without_stock,
        evidence_level = EXCLUDED.evidence_level,
        is_open = EXCLUDED.is_open,
        refreshed_at = now();

    GET DIAGNOSTICS v_upserted = ROW_COUNT;

    RETURN jsonb_build_object(
        'ok', true,
        'from', v_recompute_from,
        'to', v_to,
        'intervalsUpserted', v_upserted,
        'coverageRows', v_coverage_rows
    );
END;
$$;

REVOKE ALL ON FUNCTION public.proveedores_refresh_stock_break_intervals_12m_v1(uuid, date, date, int[], timestamptz, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proveedores_refresh_stock_break_intervals_12m_v1(uuid, date, date, int[], timestamptz, boolean) TO service_role;
