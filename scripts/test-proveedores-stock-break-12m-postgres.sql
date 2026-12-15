-- Validación real en PostgreSQL aislado para PROV-04.2 (bsale_stock_break_intervals_12m)
\set ON_ERROR_STOP on

CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS integraciones;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN;
    END IF;
END;
$$;

CREATE TABLE core.companies (
    id uuid PRIMARY KEY
);

CREATE TABLE integraciones.bsale_offices (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES core.companies(id),
    bsale_id int NOT NULL,
    name text,
    state int,
    UNIQUE (company_id, bsale_id)
);

CREATE TABLE integraciones.bsale_stock_current (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES core.companies(id),
    office_id int NOT NULL,
    variant_id int NOT NULL,
    quantity numeric,
    quantity_reserved numeric,
    quantity_available numeric,
    synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE integraciones.bsale_stock_daily_snapshots (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES core.companies(id),
    office_id int NOT NULL,
    variant_id int NOT NULL,
    variant_code text,
    snapshot_date date NOT NULL,
    quantity numeric,
    quantity_reserved numeric,
    quantity_available numeric
);

CREATE TABLE integraciones.bsale_stock_kardex_events (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES core.companies(id),
    office_id int NOT NULL,
    variant_id int NOT NULL,
    event_date date NOT NULL,
    source_type text NOT NULL,
    source_header_id bigint NOT NULL,
    source_detail_id bigint NOT NULL,
    quantity_delta numeric NOT NULL,
    variant_stock_after numeric,
    raw_json jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);

-- Cargar la migración real
\i supabase/migrations/20261215120000_proveedores_stock_break_intervals_12m_v1.sql

DO $$
DECLARE
    v_company uuid := 'd1000000-0000-0000-0000-000000000001';
    v_res jsonb;
    v_count int;
    v_start date;
    v_end date;
    v_level text;
BEGIN
    INSERT INTO core.companies (id) VALUES (v_company);
    -- Dos oficinas centralizadas autorizadas (1 y 2)
    INSERT INTO integraciones.bsale_offices (company_id, bsale_id, name, state)
    VALUES
        (v_company, 1, 'Casa Matriz', 0),
        (v_company, 2, 'Bodega Sur', 0),
        (v_company, 99, 'Inactiva', 1);

    -- Caso A: ATOMPET noviembre (6462 quiebre consolidado, 6464 compensado por oficina 2, 6465 quiebre 3 días)
    INSERT INTO integraciones.bsale_stock_daily_snapshots (company_id, office_id, variant_id, variant_code, snapshot_date, quantity, quantity_reserved, quantity_available)
    VALUES
        -- 6462: 2026-11-19 available=0 en ambas oficinas
        (v_company, 1, 6462, 'ATOM-6462', '2026-11-19', 10, 10, 0),
        (v_company, 2, 6462, 'ATOM-6462', '2026-11-19', 0, 0, 0),
        -- 6464: 2026-11-19 oficina 1 en 0, pero oficina 2 tiene 3 disponibles -> consolidado 3 > 0 (NO quiebre)
        (v_company, 1, 6464, 'ATOM-6464', '2026-11-19', 11, 11, 0),
        (v_company, 2, 6464, 'ATOM-6464', '2026-11-19', 5, 2, 3),
        -- 6465: 2026-11-18..2026-11-20 en 0 en ambas oficinas -> intervalo OBSERVED 3 días
        (v_company, 1, 6465, 'ATOM-6465', '2026-11-18', 0, 0, 0),
        (v_company, 2, 6465, 'ATOM-6465', '2026-11-18', 0, 0, 0),
        (v_company, 1, 6465, 'ATOM-6465', '2026-11-19', 0, 0, 0),
        (v_company, 2, 6465, 'ATOM-6465', '2026-11-19', 0, 0, 0),
        (v_company, 1, 6465, 'ATOM-6465', '2026-11-20', 0, 0, 0),
        (v_company, 2, 6465, 'ATOM-6465', '2026-11-20', 0, 0, 0),
        -- Caso B: 6466 solo reportó oficina 1 (cobertura incompleta -> UNKNOWN, NO quiebre)
        (v_company, 1, 6466, 'ATOM-6466', '2026-11-19', 0, 0, 0),
        -- Caso C1: 6467 con anclas 2026-09-15 (10) y 2026-09-21 (5), Kardex concilia (10 - 10 + 5 = 5)
        (v_company, 1, 6467, 'ATOM-6467', '2026-09-15', 10, 0, 10),
        (v_company, 2, 6467, 'ATOM-6467', '2026-09-15', 0, 0, 0),
        (v_company, 1, 6467, 'ATOM-6467', '2026-09-21', 5, 0, 5),
        (v_company, 2, 6467, 'ATOM-6467', '2026-09-21', 0, 0, 0),
        -- Caso C2: 6468 con anclas 2026-09-15 (10) y 2026-09-21 (2), SIN Kardex (no concilia -> UNKNOWN)
        (v_company, 1, 6468, 'ATOM-6468', '2026-09-15', 10, 0, 10),
        (v_company, 2, 6468, 'ATOM-6468', '2026-09-15', 0, 0, 0),
        (v_company, 1, 6468, 'ATOM-6468', '2026-09-21', 2, 0, 2),
        (v_company, 2, 6468, 'ATOM-6468', '2026-09-21', 0, 0, 0);

    INSERT INTO integraciones.bsale_stock_kardex_events (company_id, office_id, variant_id, event_date, source_type, source_header_id, source_detail_id, quantity_delta, variant_stock_after)
    VALUES
        (v_company, 1, 6467, '2026-09-17', 'SHIPPING', 1001, 1, -10, 0),
        (v_company, 1, 6467, '2026-09-20', 'RECEPTION', 1002, 1, 5, 5);

    -- Stock actual en fecha real 2026-12-14
    INSERT INTO integraciones.bsale_stock_current (company_id, office_id, variant_id, quantity, quantity_reserved, quantity_available, synced_at)
    VALUES
        (v_company, 1, 6465, 5, 0, 5, '2026-12-14T15:00:00Z'),
        (v_company, 2, 6465, 0, 0, 0, '2026-12-14T15:00:00Z');

    -- 1. Carga inicial [2026-09-15, 2026-11-25] (con reconstrucción habilitada para validar Caso C)
    v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-09-15', '2026-11-25', NULL, NULL, true);
    ASSERT (v_res->>'ok')::boolean = true, 'Carga inicial falló';

    -- Verificar 6462 (1 día OBSERVED en 2026-11-19)
    SELECT count(*), min(start_date), max(end_date), min(evidence_level)
    INTO v_count, v_start, v_end, v_level
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6462;
    ASSERT v_count = 1 AND v_start = '2026-11-19' AND v_end = '2026-11-19' AND v_level = 'OBSERVED',
        format('6462 esperado 1 OBSERVED 2026-11-19, obtenido count=%s %s..%s %s', v_count, v_start, v_end, v_level);

    -- Verificar 6464 (0 quiebres por stock consolidado positivo en oficina 2)
    SELECT count(*) INTO v_count
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6464;
    ASSERT v_count = 0, format('6464 no debía tener quiebre consolidado, obtenido count=%s', v_count);

    -- Verificar 6465 (3 días OBSERVED 2026-11-18..2026-11-20)
    SELECT count(*), min(start_date), max(end_date), min(evidence_level)
    INTO v_count, v_start, v_end, v_level
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6465;
    ASSERT v_count = 1 AND v_start = '2026-11-18' AND v_end = '2026-11-20' AND v_level = 'OBSERVED',
        format('6465 esperado 1 OBSERVED 2026-11-18..2026-11-20, obtenido count=%s %s..%s', v_count, v_start, v_end);

    -- Verificar 6466 (cobertura incompleta -> UNKNOWN -> 0 quiebres)
    SELECT count(*) INTO v_count
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6466;
    ASSERT v_count = 0, format('6466 con cobertura incompleta no debía generar quiebre, obtenido count=%s', v_count);

    -- Verificar 6467 (3 días RECONSTRUCTED 2026-09-17..2026-09-19)
    SELECT count(*), min(start_date), max(end_date), min(evidence_level)
    INTO v_count, v_start, v_end, v_level
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6467;
    ASSERT v_count = 1 AND v_start = '2026-09-17' AND v_end = '2026-09-19' AND v_level = 'RECONSTRUCTED',
        format('6467 esperado 1 RECONSTRUCTED 2026-09-17..2026-09-19, obtenido count=%s %s..%s %s', v_count, v_start, v_end, v_level);

    -- Verificar 6468 (Kardex no concilia -> UNKNOWN -> 0 quiebres)
    SELECT count(*) INTO v_count
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6468;
    ASSERT v_count = 0, format('6468 sin conciliación no debía generar quiebre, obtenido count=%s', v_count);

    -- 2. Refresco incremental [2026-11-20, 2026-12-14]: NO debe recortar 6465 ni borrar 6467
    v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-11-20', '2026-12-14', NULL, NULL, true);
    ASSERT (v_res->>'ok')::boolean = true, 'Refresco incremental falló';

    SELECT count(*), min(start_date), max(end_date)
    INTO v_count, v_start, v_end
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6465;
    ASSERT v_count = 1 AND v_start = '2026-11-18' AND v_end = '2026-11-20',
        format('Refresco incremental recortó 6465: count=%s %s..%s', v_count, v_start, v_end);

    SELECT count(*) INTO v_count
    FROM integraciones.bsale_stock_break_intervals_12m
    WHERE company_id = v_company AND variant_id = 6467;
    ASSERT v_count = 1, 'Refresco incremental eliminó historial 6467';

    -- Verificar cobertura registrada por variante y oficina (y distinción OBSERVED/IN_STOCK vs UNKNOWN)
    SELECT count(*) INTO v_count
    FROM integraciones.bsale_stock_break_coverage_12m
    WHERE company_id = v_company;
    ASSERT v_count >= 10, format('Cobertura insuficiente por variante/oficina: %s', v_count);

    -- 6466 (solo oficina 1 reportó) debe registrar unknown_days_count > 0 y observed_days_count = 0
    DECLARE
        v_unknown int;
    BEGIN
        SELECT observed_days_count, unknown_days_count
        INTO v_count, v_unknown
        FROM integraciones.bsale_stock_break_coverage_12m
        WHERE company_id = v_company AND office_id = 1 AND variant_id = 6466;
        ASSERT v_count = 0 AND v_unknown >= 1, format('6466 esperado observed=0 y unknown>=1, obtenido observed=%s unknown=%s', v_count, v_unknown);
    END;

    -- Benchmark real en PostgreSQL 15: 500 variantes x 90 días + refresco incremental 7 días
    INSERT INTO integraciones.bsale_stock_daily_snapshots (company_id, office_id, variant_id, variant_code, snapshot_date, quantity, quantity_reserved, quantity_available)
    SELECT
        v_company,
        o.office_id,
        10000 + v.v_idx,
        'PERF-' || (10000 + v.v_idx),
        ('2026-09-15'::date + d.d_idx),
        CASE WHEN (v.v_idx + d.d_idx) % 29 = 0 THEN 0 ELSE 12 END,
        0,
        CASE WHEN (v.v_idx + d.d_idx) % 29 = 0 THEN 0 ELSE 12 END
    FROM generate_series(1, 500) AS v(v_idx)
    CROSS JOIN generate_series(0, 89) AS d(d_idx)
    CROSS JOIN (VALUES (1), (2)) AS o(office_id);

    DECLARE
        v_t0 timestamptz;
        v_t1 timestamptz;
        v_t2 timestamptz;
    BEGIN
        v_t0 := clock_timestamp();
        v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-09-15', '2026-12-13', NULL, NULL, false);
        v_t1 := clock_timestamp();
        v_res := public.proveedores_refresh_stock_break_intervals_12m_v1(v_company, '2026-12-07', '2026-12-13', NULL, NULL, false);
        v_t2 := clock_timestamp();

        RAISE NOTICE 'OK PG15: Backfill 500x90d = % ms | Incremental 500x7d = % ms | Cobertura = %',
            round(extract(epoch from (v_t1 - v_t0)) * 1000, 2),
            round(extract(epoch from (v_t2 - v_t1)) * 1000, 2),
            (SELECT count(*) FROM integraciones.bsale_stock_break_coverage_12m WHERE company_id = v_company);
    END;
END;
$$;
