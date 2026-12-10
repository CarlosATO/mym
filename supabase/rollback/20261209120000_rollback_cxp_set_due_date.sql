-- Respaldo de reversión CxP-10.12B para public.cxp_set_due_date
DROP FUNCTION IF EXISTS public.cxp_set_due_date(uuid, uuid, date, bigint);
DROP FUNCTION IF EXISTS public.cxp_set_due_date(uuid, uuid, bigint, date);

CREATE OR REPLACE FUNCTION public.cxp_set_due_date(p_candidate_id uuid, p_invoice_id uuid, p_due_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
    v_company constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_actor uuid := auth.uid();
    v_candidate record;
    v_invoice cuentas_por_pagar.invoices%ROWTYPE;
    v_old date;
    v_updated cuentas_por_pagar.invoices%ROWTYPE;
    v_lock_identity text;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_company), false) THEN
        RAISE EXCEPTION 'Acceso a Cuentas por Pagar denegado' USING ERRCODE = '42501';
    END IF;
    IF (p_candidate_id IS NULL) = (p_invoice_id IS NULL) THEN
        RAISE EXCEPTION 'Indique una sola factura o candidato' USING ERRCODE = 'P0001';
    END IF;
    IF p_candidate_id IS NOT NULL THEN
        SELECT * INTO v_candidate FROM public.cxp_receipt_candidates() WHERE candidate_id = p_candidate_id;
        IF NOT FOUND OR v_candidate.issuer_rut IS NULL OR v_candidate.folio IS NULL OR v_candidate.supplier_id IS NULL THEN
            RAISE EXCEPTION 'Identidad de factura incompleta o inexistente' USING ERRCODE = 'P0001';
        END IF;
        v_lock_identity := v_candidate.issuer_rut || ':' || v_candidate.folio;
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:' || v_lock_identity, 0));
        SELECT * INTO v_candidate FROM public.cxp_receipt_candidates() WHERE candidate_id = p_candidate_id;
        IF NOT FOUND OR v_candidate.issuer_rut || ':' || v_candidate.folio IS DISTINCT FROM v_lock_identity THEN
            RAISE EXCEPTION 'El candidato cambió; actualice la bandeja' USING ERRCODE = 'P0001';
        END IF;
        IF v_candidate.invoice_id IS NOT NULL THEN
            p_invoice_id := v_candidate.invoice_id;
        ELSE
            IF v_candidate.blocked_reason IS NOT NULL THEN RAISE EXCEPTION 'Identidad no incorporable: %', v_candidate.blocked_reason USING ERRCODE = 'P0001'; END IF;
            IF p_due_date IS NOT NULL AND (v_candidate.issue_date IS NULL OR p_due_date < v_candidate.issue_date) THEN
                RAISE EXCEPTION 'Vencimiento anterior a la emisión o emisión desconocida' USING ERRCODE = 'P0001';
            END IF;
            SELECT x.due_date INTO v_old FROM public.cxp_receipt_due_dates() x WHERE x.candidate_id = p_candidate_id;
            INSERT INTO cuentas_por_pagar.due_date_audit(company_id, issuer_rut, document_type, document_folio, supplier_id, old_due_date, new_due_date, actor_id)
            VALUES (v_company, v_candidate.issuer_rut, 'FA', v_candidate.folio, v_candidate.supplier_id, v_old, p_due_date, v_actor);
            INSERT INTO cuentas_por_pagar.pending_due_dates(company_id, issuer_rut, document_type, document_folio, supplier_id, due_date, updated_by)
            VALUES (v_company, v_candidate.issuer_rut, 'FA', v_candidate.folio, v_candidate.supplier_id, p_due_date, v_actor)
            ON CONFLICT (company_id, issuer_rut, document_type, document_folio) DO UPDATE
                SET due_date = EXCLUDED.due_date, updated_by = EXCLUDED.updated_by, updated_at = now()
                WHERE cuentas_por_pagar.pending_due_dates.supplier_id = EXCLUDED.supplier_id;
            IF NOT FOUND THEN RAISE EXCEPTION 'El proveedor de la corrección no coincide' USING ERRCODE = 'P0001'; END IF;
            RETURN jsonb_build_object('candidate_id', p_candidate_id, 'invoice_id', NULL, 'due_date', p_due_date);
        END IF;
    END IF;
    SELECT * INTO v_invoice FROM cuentas_por_pagar.invoices WHERE id = p_invoice_id AND company_id = v_company FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = 'P0001'; END IF;
    IF p_candidate_id IS NOT NULL THEN
        IF v_invoice.supplier_id <> v_candidate.supplier_id OR v_invoice.issuer_rut <> v_candidate.issuer_rut
            OR v_invoice.document_folio <> v_candidate.folio OR v_invoice.document_type NOT IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
            RAISE EXCEPTION 'Identidad de factura incompatible' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    IF p_due_date IS NOT NULL AND p_due_date < v_invoice.issue_date THEN
        RAISE EXCEPTION 'El vencimiento no puede ser anterior a la emisión' USING ERRCODE = 'P0001';
    END IF;
    IF v_invoice.validation_status = 'VALIDATED' AND p_due_date IS NULL THEN
        RAISE EXCEPTION 'Una factura validada requiere vencimiento' USING ERRCODE = 'P0001';
    END IF;
    IF v_invoice.due_date IS DISTINCT FROM p_due_date THEN
        INSERT INTO cuentas_por_pagar.due_date_audit(company_id, issuer_rut, document_type, document_folio, supplier_id, invoice_id, old_due_date, new_due_date, actor_id, allow_validated)
        VALUES (v_company, v_invoice.issuer_rut, v_invoice.document_type, v_invoice.document_folio, v_invoice.supplier_id, v_invoice.id, v_invoice.due_date, p_due_date, v_actor, v_invoice.validation_status = 'VALIDATED');
        UPDATE cuentas_por_pagar.invoices SET due_date = p_due_date WHERE id = v_invoice.id AND company_id = v_company RETURNING * INTO v_updated;
    ELSE
        v_updated := v_invoice;
        IF v_invoice.origin = 'RECEIPT' AND p_due_date IS NULL THEN
            SELECT x.due_date INTO v_old FROM public.cxp_receipt_due_dates() x WHERE x.invoice_id = v_invoice.id LIMIT 1;
            IF v_old IS DISTINCT FROM p_due_date THEN
                INSERT INTO cuentas_por_pagar.due_date_audit(company_id, issuer_rut, document_type, document_folio, supplier_id, invoice_id, old_due_date, new_due_date, actor_id)
                VALUES (v_company, v_invoice.issuer_rut, v_invoice.document_type, v_invoice.document_folio, v_invoice.supplier_id, v_invoice.id, v_old, p_due_date, v_actor);
            END IF;
        END IF;
    END IF;
    IF v_invoice.origin = 'RECEIPT' AND v_invoice.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
        INSERT INTO cuentas_por_pagar.pending_due_dates(company_id, issuer_rut, document_type, document_folio, supplier_id, due_date, updated_by)
        VALUES (v_company, v_invoice.issuer_rut, 'FA', v_invoice.document_folio, v_invoice.supplier_id, p_due_date, v_actor)
        ON CONFLICT (company_id, issuer_rut, document_type, document_folio) DO UPDATE
            SET due_date = EXCLUDED.due_date, updated_by = EXCLUDED.updated_by, updated_at = now()
            WHERE cuentas_por_pagar.pending_due_dates.supplier_id = EXCLUDED.supplier_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'El proveedor de la corrección no coincide' USING ERRCODE = 'P0001'; END IF;
    END IF;
    RETURN jsonb_build_object('candidate_id', p_candidate_id, 'invoice_id', v_invoice.id, 'due_date', v_updated.due_date, 'validation_status', v_updated.validation_status);
END;
$function$;

REVOKE ALL ON FUNCTION public.cxp_set_due_date(uuid, uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cxp_set_due_date(uuid, uuid, date) TO authenticated;
NOTIFY pgrst, 'reload schema';
