-- Amplía el tope de lectura de facturas/boletas Bsale para memorizar el listado
-- completo en cliente sin consultas repetidas. No modifica la migración previa.

CREATE OR REPLACE FUNCTION public.cxp_bank_list_bsale_documents(
    p_search text DEFAULT NULL,
    p_only_cash boolean DEFAULT false,
    p_limit integer DEFAULT 50,
    p_offset integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_search text := NULLIF(btrim(COALESCE(p_search, '')), '');
    v_only_cash boolean := COALESCE(p_only_cash, false);
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 10000);
    v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
    v_result jsonb;
BEGIN
    IF auth.uid() IS NULL OR NOT COALESCE(cuentas_por_pagar.can_access_bank(v_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a Control de Efectivo de Banco / Conciliación.' USING ERRCODE = '42501';
    END IF;

    WITH base_docs AS (
        SELECT
            d.bsale_id::bigint AS bsale_document_id,
            d.document_type_id,
            CASE
                WHEN d.document_type_id = 5 THEN 'Factura'
                WHEN d.document_type_id = 1 THEN 'Boleta'
                ELSE 'Documento'
            END AS document_type,
            d.number::text AS folio,
            d.number AS folio_number,
            d.emission_date,
            COALESCE(
                NULLIF(btrim(bc.business_name), ''),
                NULLIF(btrim(concat_ws(' ', bc.first_name, bc.last_name)), ''),
                'Cliente no informado'
            ) AS client_name,
            COALESCE(d.total_amount, 0)::numeric(18, 2) AS total_amount,
            COALESCE(f.is_cash, false) AS is_cash,
            CASE WHEN COALESCE(f.is_cash, false) THEN f.deposit_status ELSE NULL END AS deposit_status,
            f.marked_at
        FROM integraciones.bsale_documents d
        LEFT JOIN integraciones.bsale_clients bc
          ON bc.company_id = d.company_id
         AND bc.bsale_client_id = d.client_id
        LEFT JOIN cuentas_por_pagar.bank_cash_document_flags f
          ON f.company_id = d.company_id
         AND f.bsale_document_id = d.bsale_id::bigint
        WHERE d.company_id = v_company_id
          AND d.state = 0
          AND d.emission_date >= DATE '2026-01-01'
          AND d.document_type_id IN (1, 5)
    ),
    summary AS (
        SELECT
            count(*) FILTER (WHERE is_cash = true AND deposit_status = 'PENDING')::integer AS pending_cash_count,
            COALESCE(sum(total_amount) FILTER (WHERE is_cash = true AND deposit_status = 'PENDING'), 0)::numeric(18, 2) AS pending_cash_total
        FROM base_docs
    ),
    filtered AS (
        SELECT *
        FROM base_docs
        WHERE (
            NOT v_only_cash
            OR (is_cash = true AND deposit_status = 'PENDING')
        )
          AND (
            v_search IS NULL
            OR folio ILIKE '%' || v_search || '%'
            OR client_name ILIKE '%' || v_search || '%'
          )
    )
    SELECT jsonb_build_object(
        'total', (SELECT count(*) FROM filtered),
        'limit', v_limit,
        'offset', v_offset,
        'summary', jsonb_build_object(
            'pending_cash_count', (SELECT pending_cash_count FROM summary),
            'pending_cash_total', (SELECT pending_cash_total FROM summary)
        ),
        'documents', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'bsale_document_id', doc.bsale_document_id,
                'document_type_id', doc.document_type_id,
                'document_type', doc.document_type,
                'folio', doc.folio,
                'emission_date', doc.emission_date,
                'client_name', doc.client_name,
                'total_amount', doc.total_amount,
                'is_cash', doc.is_cash,
                'deposit_status', doc.deposit_status,
                'marked_at', doc.marked_at
            ) ORDER BY doc.emission_date DESC, doc.folio_number DESC, doc.bsale_document_id DESC)
            FROM (
                SELECT *
                FROM filtered
                ORDER BY emission_date DESC, folio_number DESC, bsale_document_id DESC
                LIMIT v_limit OFFSET v_offset
            ) doc
        ), '[]'::jsonb)
    )
    INTO v_result;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bank_list_bsale_documents(text, boolean, integer, integer)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_bank_list_bsale_documents(text, boolean, integer, integer)
    TO authenticated, service_role;
