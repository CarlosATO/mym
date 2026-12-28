-- CxP-10.12C: Validación de los 5 casos reportados en PostgreSQL remoto (ROLLBACK obligatorio)
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

\i supabase/migrations/20261209130000_cxp_due_date_sii_precedence.sql

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor_id uuid;
    v_cand_98958 record;
    v_cand_95014 record;
    v_cand_4079 record;
    v_cand_881021 record;
    v_cand_881022 record;
    v_res jsonb;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_rejected boolean := false;
BEGIN
    SELECT u.id INTO v_actor_id FROM auth.users u ORDER BY u.created_at ASC LIMIT 1;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor_id::text, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_actor_id::text, true);

    PERFORM set_config('role', 'authenticated', true);
    SELECT * INTO v_cand_98958 FROM public.cxp_receipt_candidates() WHERE folio = '98958' AND issuer_rut = '766614868' LIMIT 1;
    SELECT * INTO v_cand_95014 FROM public.cxp_receipt_candidates() WHERE folio = '95014' AND issuer_rut = '966429801' LIMIT 1;
    SELECT * INTO v_cand_4079 FROM public.cxp_receipt_candidates() WHERE folio = '4079' AND issuer_rut = '77763917K' LIMIT 1;
    SELECT * INTO v_cand_881021 FROM public.cxp_receipt_candidates() WHERE folio = '881021' AND issuer_rut = '763630609' LIMIT 1;
    SELECT * INTO v_cand_881022 FROM public.cxp_receipt_candidates() WHERE folio = '881022' AND issuer_rut = '763630609' LIMIT 1;
    RESET ROLE;

    -- 1. FA 98958 (Southernking): candidate_id + bsale_document_id = 9484 -> 28/11/2026 (rechaza < 28/10/2026)
    v_rejected := false;
    BEGIN
        PERFORM set_config('role', 'authenticated', true);
        PERFORM public.cxp_set_due_date(
            p_candidate_id => v_cand_98958.candidate_id,
            p_due_date => '2026-10-27'::date,
            p_bsale_document_id => 9484
        );
    EXCEPTION WHEN OTHERS THEN
        v_rejected := true;
    END;
    RESET ROLE;
    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FALLO FA 98958: permitió vencimiento anterior a emisión SII';
    END IF;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_candidate_id => v_cand_98958.candidate_id,
        p_due_date => '2026-11-28'::date,
        p_bsale_document_id => 9484
    );
    RESET ROLE;
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = (v_res ->> 'invoice_id')::uuid;
    IF v_inv.issue_date <> '2026-10-28'::date OR v_inv.due_date <> '2026-11-28'::date OR v_inv.total_amount <> 3980148.00 THEN
        RAISE EXCEPTION 'FALLO FA 98958: issue=%, due=%, total=%', v_inv.issue_date, v_inv.due_date, v_inv.total_amount;
    END IF;

    -- 2. FA 95014 (Servicios Financieros): candidate_id + bsale_document_id = 9514 -> 05/12/2026
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_candidate_id => v_cand_95014.candidate_id,
        p_due_date => '2026-12-05'::date,
        p_bsale_document_id => 9514
    );
    RESET ROLE;
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = (v_res ->> 'invoice_id')::uuid;
    IF v_inv.issue_date <> '2026-11-05'::date OR v_inv.due_date <> '2026-12-05'::date THEN
        RAISE EXCEPTION 'FALLO FA 95014: issue=%, due=%', v_inv.issue_date, v_inv.due_date;
    END IF;

    -- 3. FA 4079 (ATOMPET): debe pasar de PENDING a VALIDATED conservando saldo histórico/total -> 20/12/2026
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = v_cand_4079.invoice_id;
    IF v_inv.validation_status <> 'PENDING' THEN
        RAISE EXCEPTION 'Precondición FA 4079 inesperada: validation_status=%', v_inv.validation_status;
    END IF;

    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_candidate_id => v_cand_4079.candidate_id,
        p_invoice_id => v_cand_4079.invoice_id,
        p_due_date => '2026-12-20'::date,
        p_bsale_document_id => 9578
    );
    RESET ROLE;
    SELECT * INTO v_inv FROM cuentas_por_pagar.invoices WHERE id = v_cand_4079.invoice_id;
    IF v_inv.validation_status <> 'VALIDATED' OR v_inv.due_date <> '2026-12-20'::date OR coalesce(v_inv.total_amount, 0) <= 0 THEN
        RAISE EXCEPTION 'FALLO FA 4079: status=%, due=%, total=%', v_inv.validation_status, v_inv.due_date, v_inv.total_amount;
    END IF;

    -- 4. FA 881021 (ANASAC): candidate_id + invoice_id + bsale_document_id = 9580 -> 24/12/2026
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_candidate_id => v_cand_881021.candidate_id,
        p_invoice_id => v_cand_881021.invoice_id,
        p_due_date => '2026-12-24'::date,
        p_bsale_document_id => 9580
    );
    RESET ROLE;
    IF (v_res ->> 'due_date')::date <> '2026-12-24'::date THEN
        RAISE EXCEPTION 'FALLO FA 881021: res=%', v_res;
    END IF;

    -- 5. FA 881022 (ANASAC): candidate_id + invoice_id + bsale_document_id = 9581 -> 24/12/2026
    PERFORM set_config('role', 'authenticated', true);
    v_res := public.cxp_set_due_date(
        p_candidate_id => v_cand_881022.candidate_id,
        p_invoice_id => v_cand_881022.invoice_id,
        p_due_date => '2026-12-24'::date,
        p_bsale_document_id => 9581
    );
    RESET ROLE;
    IF (v_res ->> 'due_date')::date <> '2026-12-24'::date THEN
        RAISE EXCEPTION 'FALLO FA 881022: res=%', v_res;
    END IF;
END;
$$;

ROLLBACK;

SELECT
    (SELECT due_date FROM cuentas_por_pagar.invoices WHERE document_folio = '4079' LIMIT 1) AS due_4079_after_rollback,
    (SELECT due_date FROM cuentas_por_pagar.invoices WHERE document_folio = '881021' LIMIT 1) AS due_881021_after_rollback,
    (SELECT due_date FROM cuentas_por_pagar.invoices WHERE document_folio = '881022' LIMIT 1) AS due_881022_after_rollback,
    (SELECT count(*) FROM cuentas_por_pagar.invoices WHERE document_folio IN ('98958', '95014')) AS inv_98958_95014_after_rollback;
