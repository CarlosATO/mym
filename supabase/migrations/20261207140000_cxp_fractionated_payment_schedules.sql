-- CxP-08: Programación individual, múltiple y fraccionada de obligaciones financieras
-- Elimina la dependencia exclusiva de bsale_document_id NOT NULL, soporta montos parciales,
-- múltiples fechas por obligación, historial de cumplidas/canceladas, concurrencia e idempotencia.

ALTER TABLE cuentas_por_pagar.invoice_payment_schedules
    ALTER COLUMN bsale_document_id DROP NOT NULL;

ALTER TABLE cuentas_por_pagar.invoice_payment_schedules
    DROP CONSTRAINT IF EXISTS invoice_payment_schedules_company_bsale_unique,
    DROP CONSTRAINT IF EXISTS invoice_payment_schedules_status_chk,
    DROP CONSTRAINT IF EXISTS invoice_payment_schedules_bsale_id_chk;

ALTER TABLE cuentas_por_pagar.invoice_payment_schedules
    ADD COLUMN IF NOT EXISTS invoice_id uuid NULL,
    ADD COLUMN IF NOT EXISTS scheduled_amount numeric(18,2) NULL,
    ADD COLUMN IF NOT EXISTS fulfilled_by uuid NULL,
    ADD COLUMN IF NOT EXISTS fulfilled_at timestamptz NULL,
    ADD COLUMN IF NOT EXISTS cancellation_reason text NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'cuentas_por_pagar'
          AND c.relname = 'invoice_payment_schedules'
          AND con.conname = 'invoice_payment_schedules_invoice_company_fkey'
    ) THEN
        ALTER TABLE cuentas_por_pagar.invoice_payment_schedules
            ADD CONSTRAINT invoice_payment_schedules_invoice_company_fkey
                FOREIGN KEY (invoice_id, company_id)
                REFERENCES cuentas_por_pagar.invoices(id, company_id)
                ON DELETE RESTRICT;
    END IF;
END;
$$;

-- Preservar y enriquecer programaciones existentes sin perder registros ni asignar montos ficticios.
DO $$
DECLARE
    v_sched RECORD;
    v_doc RECORD;
    v_folio text;
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_count integer;
    v_module_paid numeric(18,2);
    v_balance jsonb;
    v_amount numeric(18,2);
    v_is_paid boolean;
    v_hist_pending numeric(18,2);
BEGIN
    FOR v_sched IN
        SELECT s.*
        FROM cuentas_por_pagar.invoice_payment_schedules s
        WHERE s.scheduled_amount IS NULL
           OR (s.invoice_id IS NULL AND s.bsale_document_id IS NOT NULL)
    LOOP
        v_inv_count := 0;
        v_inv := NULL;
        v_amount := NULL;
        v_is_paid := false;

        IF v_sched.invoice_id IS NOT NULL THEN
            SELECT * INTO v_inv
            FROM cuentas_por_pagar.invoices
            WHERE id = v_sched.invoice_id
              AND company_id = v_sched.company_id;
            IF FOUND THEN
                v_inv_count := 1;
            END IF;
        ELSIF v_sched.bsale_document_id IS NOT NULL THEN
            SELECT d.bsale_document_id, d.document_folio, d.document_number, d.issuer_rut_normalized, d.total_amount
            INTO v_doc
            FROM integraciones.bsale_third_party_documents d
            WHERE d.company_id = v_sched.company_id
              AND d.bsale_document_id = v_sched.bsale_document_id;

            IF FOUND THEN
                v_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio, ''), v_doc.document_number::text)), '^0+([0-9])', '\1');

                SELECT count(*)::integer INTO v_inv_count
                FROM cuentas_por_pagar.invoices i
                WHERE i.company_id = v_sched.company_id
                  AND (
                      i.source_bsale_document_id = v_sched.bsale_document_id
                      OR (
                          i.issuer_rut = v_doc.issuer_rut_normalized
                          AND i.document_folio = v_folio
                          AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
                      )
                  );

                IF v_inv_count = 1 THEN
                    SELECT i.* INTO v_inv
                    FROM cuentas_por_pagar.invoices i
                    WHERE i.company_id = v_sched.company_id
                      AND (
                          i.source_bsale_document_id = v_sched.bsale_document_id
                          OR (
                              i.issuer_rut = v_doc.issuer_rut_normalized
                              AND i.document_folio = v_folio
                              AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
                          )
                      )
                    LIMIT 1;
                END IF;
            END IF;
        END IF;

        IF v_inv_count = 1 AND v_inv.id IS NOT NULL THEN
            IF v_inv.validation_status = 'VALIDATED' THEN
                SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
                INTO v_module_paid
                FROM cuentas_por_pagar.invoice_payments p
                LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
                    ON r.company_id = p.company_id AND r.payment_id = p.id
                WHERE p.company_id = v_sched.company_id
                  AND p.invoice_id = v_inv.id;

                v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
                v_is_paid := coalesce((v_balance->>'is_fully_paid')::boolean, false);
                v_amount := coalesce(
                    nullif((v_balance->>'current_balance')::numeric, 0),
                    nullif((v_balance->>'initial_balance')::numeric, 0),
                    v_inv.total_amount
                );
            ELSE
                v_amount := v_inv.total_amount;
            END IF;
        END IF;

        IF v_amount IS NULL AND v_sched.bsale_document_id IS NOT NULL THEN
            SELECT hp.pending_balance_clp::numeric(18,2)
            INTO v_hist_pending
            FROM cuentas_por_pagar.historical_pending_excel_records hp
            JOIN integraciones.bsale_third_party_documents d
              ON d.company_id = hp.company_id
             AND d.issuer_rut_normalized = hp.issuer_rut_normalized
             AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = hp.document_folio
            WHERE hp.company_id = v_sched.company_id
              AND d.bsale_document_id = v_sched.bsale_document_id
            LIMIT 1;

            v_amount := coalesce(v_hist_pending, v_doc.total_amount);
        END IF;

        IF v_amount IS NULL OR round(v_amount, 2) <= 0 THEN
            RAISE EXCEPTION 'No existe evidencia de monto válido para preservar la programación % (bsale_document_id=%).',
                v_sched.id, v_sched.bsale_document_id
                USING ERRCODE = 'P0001';
        END IF;

        v_amount := round(v_amount, 2);

        UPDATE cuentas_por_pagar.invoice_payment_schedules
        SET
            invoice_id = coalesce(invoice_id, CASE WHEN v_inv_count = 1 THEN v_inv.id ELSE NULL END),
            scheduled_amount = coalesce(scheduled_amount, v_amount),
            status = CASE
                WHEN status = 'ACTIVE' AND v_is_paid THEN 'FULFILLED'
                ELSE status
            END,
            fulfilled_at = CASE
                WHEN status = 'ACTIVE' AND v_is_paid THEN coalesce(fulfilled_at, now())
                ELSE fulfilled_at
            END,
            fulfilled_by = CASE
                WHEN status = 'ACTIVE' AND v_is_paid THEN coalesce(fulfilled_by, updated_by)
                ELSE fulfilled_by
            END
        WHERE id = v_sched.id;
    END LOOP;
END;
$$;

ALTER TABLE cuentas_por_pagar.invoice_payment_schedules
    ALTER COLUMN scheduled_amount SET NOT NULL;

ALTER TABLE cuentas_por_pagar.invoice_payment_schedules
    ADD CONSTRAINT invoice_payment_schedules_status_chk
        CHECK (status IN ('ACTIVE', 'FULFILLED', 'CANCELLED')),
    ADD CONSTRAINT invoice_payment_schedules_bsale_id_chk
        CHECK (bsale_document_id IS NULL OR bsale_document_id > 0),
    ADD CONSTRAINT invoice_payment_schedules_identity_chk
        CHECK (bsale_document_id IS NOT NULL OR invoice_id IS NOT NULL),
    ADD CONSTRAINT invoice_payment_schedules_amount_chk
        CHECK (scheduled_amount > 0);

CREATE INDEX IF NOT EXISTS invoice_payment_schedules_company_invoice_status_idx
    ON cuentas_por_pagar.invoice_payment_schedules (company_id, invoice_id, status)
    WHERE invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS invoice_payment_schedules_company_bsale_status_idx
    ON cuentas_por_pagar.invoice_payment_schedules (company_id, bsale_document_id, status)
    WHERE bsale_document_id IS NOT NULL;

COMMENT ON TABLE cuentas_por_pagar.invoice_payment_schedules IS
    'Programaciones de pago fraccionadas o totales por obligación en Cuentas por Pagar (Bsale, Bodega o gastos directos). No registra pagos ni altera saldos.';

CREATE TABLE IF NOT EXISTS cuentas_por_pagar.payment_schedule_operations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES core.companies(id) ON DELETE CASCADE,
    operation_id uuid NOT NULL,
    operation_kind text NOT NULL CHECK (operation_kind IN ('SAVE_OBLIGATION', 'BULK_SCHEDULE')),
    payload_hash text NOT NULL,
    result_payload jsonb NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT payment_schedule_operations_company_op_uidx UNIQUE (company_id, operation_id)
);

ALTER TABLE cuentas_por_pagar.payment_schedule_operations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE cuentas_por_pagar.payment_schedule_operations FROM PUBLIC, anon, authenticated, service_role;

-- Resuelve, valida identidad y bloquea una obligación programable reconocida o excepción histórica aprobada.
CREATE OR REPLACE FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(
    p_company_id uuid,
    p_invoice_id uuid,
    p_bsale_document_id bigint
)
RETURNS TABLE (
    resolved_invoice_id uuid,
    resolved_bsale_document_id bigint,
    pending_balance numeric(18,2),
    display_label text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_inv_count integer := 0;
    v_doc record;
    v_folio text;
    v_module_paid numeric(18,2);
    v_balance jsonb;
    v_pending numeric(18,2);
    v_is_hist_paid boolean := false;
    v_hist_pending_clp numeric(18,2);
    v_bsale_id bigint := p_bsale_document_id;
    v_matches_bsale boolean := false;
BEGIN
    IF p_invoice_id IS NULL AND (p_bsale_document_id IS NULL OR p_bsale_document_id <= 0) THEN
        RAISE EXCEPTION 'Debe indicar una obligación financiera válida (factura o gasto directo).' USING ERRCODE = '22023';
    END IF;

    IF p_bsale_document_id IS NOT NULL AND p_bsale_document_id <= 0 THEN
        RAISE EXCEPTION 'El identificador Bsale indicado no es válido.' USING ERRCODE = '22023';
    END IF;

    IF p_invoice_id IS NOT NULL THEN
        SELECT * INTO v_inv
        FROM cuentas_por_pagar.invoices i
        WHERE i.id = p_invoice_id
          AND i.company_id = p_company_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'La obligación financiera indicada no existe en Caylo.' USING ERRCODE = 'P0002';
        END IF;

        IF p_bsale_document_id IS NOT NULL THEN
            IF v_inv.source_bsale_document_id IS NOT NULL THEN
                v_matches_bsale := (v_inv.source_bsale_document_id = p_bsale_document_id);
            ELSE
                SELECT EXISTS (
                    SELECT 1
                    FROM integraciones.bsale_third_party_documents d
                    WHERE d.company_id = p_company_id
                      AND d.bsale_document_id = p_bsale_document_id
                      AND coalesce(d.canceled, 0) = 0
                      AND d.code_sii IN ('33', '34')
                      AND d.issuer_rut_normalized = v_inv.issuer_rut
                      AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_inv.document_folio
                      AND v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
                ) INTO v_matches_bsale;
            END IF;

            IF NOT v_matches_bsale THEN
                RAISE EXCEPTION 'La obligación % no corresponde al documento Bsale #%.',
                    v_inv.id, p_bsale_document_id
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;

        v_bsale_id := coalesce(p_bsale_document_id, v_inv.source_bsale_document_id);
        IF v_bsale_id IS NULL AND v_inv.document_folio IS NOT NULL AND v_inv.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34') THEN
            SELECT d.bsale_document_id INTO v_bsale_id
            FROM integraciones.bsale_third_party_documents d
            WHERE d.company_id = p_company_id
              AND coalesce(d.canceled, 0) = 0
              AND d.code_sii IN ('33', '34')
              AND d.issuer_rut_normalized = v_inv.issuer_rut
              AND regexp_replace(btrim(coalesce(nullif(d.document_folio, ''), d.document_number::text)), '^0+([0-9])', '\1') = v_inv.document_folio
            LIMIT 1;
        END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv.id::text, 0));
        IF v_bsale_id IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
        END IF;

        IF v_inv.validation_status <> 'VALIDATED' THEN
            RAISE EXCEPTION 'La obligación aún no está validada para programar pagos.' USING ERRCODE = 'P0001';
        END IF;

        SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
        INTO v_module_paid
        FROM cuentas_por_pagar.invoice_payments p
        LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
            ON r.company_id = p.company_id AND r.payment_id = p.id
        WHERE p.company_id = p_company_id
          AND p.invoice_id = v_inv.id;

        v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
        v_pending := round(coalesce((v_balance->>'current_balance')::numeric, 0), 2);

        IF coalesce((v_balance->>'is_fully_paid')::boolean, false)
           OR v_pending <= 0
           OR NOT coalesce((v_balance->>'can_register_payment')::boolean, false) THEN
            RAISE EXCEPTION 'La obligación % ya se encuentra pagada o sin saldo pendiente.',
                coalesce(nullif(v_inv.document_folio, ''), left(v_inv.service_description, 40), v_inv.id::text)
                USING ERRCODE = 'P0001';
        END IF;

        RETURN QUERY SELECT
            v_inv.id,
            v_bsale_id,
            v_pending,
            coalesce(
                CASE WHEN v_inv.document_folio IS NOT NULL THEN 'Folio ' || v_inv.document_folio ELSE NULL END,
                nullif(btrim(v_inv.service_description), ''),
                'Gasto directo'
            );
        RETURN;
    END IF;

    -- Caso Bsale sin p_invoice_id explícito.
    SELECT d.id, d.bsale_document_id, d.code_sii, d.document_number, d.document_folio,
           d.issuer_rut_normalized, d.total_amount, coalesce(d.canceled, 0) AS canceled_code
    INTO v_doc
    FROM integraciones.bsale_third_party_documents d
    WHERE d.company_id = p_company_id
      AND d.bsale_document_id = v_bsale_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Factura Bsale #% no existe en Caylo.', v_bsale_id USING ERRCODE = 'P0002';
    END IF;

    v_folio := regexp_replace(btrim(coalesce(nullif(v_doc.document_folio, ''), v_doc.document_number::text)), '^0+([0-9])', '\1');

    IF v_doc.canceled_code <> 0 THEN
        RAISE EXCEPTION 'La factura FA % está anulada en SII y no puede programarse.', v_folio USING ERRCODE = 'P0001';
    END IF;

    IF v_doc.code_sii IS NULL OR v_doc.code_sii NOT IN ('33', '34') THEN
        RAISE EXCEPTION 'El documento % (SII %) no corresponde a una factura programable.', v_folio, v_doc.code_sii USING ERRCODE = 'P0001';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.cxp_historical_paid_excel_sii_matches() hp
        WHERE hp.sii_document_id = v_bsale_id
          AND hp.sii_match_status = 'EXACT'
          AND hp.sii_matches = 1
          AND hp.declared_payment_status = 'FULLY_PAID_PRIOR'
          AND hp.declared_pending_balance_clp = 0
    ) OR EXISTS (
        SELECT 1
        FROM cuentas_por_pagar.historical_paid_excel_records hp
        WHERE hp.company_id = p_company_id
          AND hp.issuer_rut_normalized = v_doc.issuer_rut_normalized
          AND hp.document_folio = v_folio
    )
    INTO v_is_hist_paid;

    IF v_is_hist_paid THEN
        RAISE EXCEPTION 'La factura FA % figura pagada históricamente y no puede programarse.', v_folio USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*)::integer INTO v_inv_count
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = p_company_id
      AND (
          i.source_bsale_document_id = v_bsale_id
          OR (
              i.issuer_rut = v_doc.issuer_rut_normalized
              AND i.document_folio = v_folio
              AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
          )
      );

    IF v_inv_count > 1 THEN
        RAISE EXCEPTION 'Identidad documental ambigua para FA % en Cuentas por Pagar.', v_folio USING ERRCODE = 'P0001';
    END IF;

    IF v_inv_count = 1 THEN
        SELECT i.* INTO v_inv
        FROM cuentas_por_pagar.invoices i
        WHERE i.company_id = p_company_id
          AND (
              i.source_bsale_document_id = v_bsale_id
              OR (
                  i.issuer_rut = v_doc.issuer_rut_normalized
                  AND i.document_folio = v_folio
                  AND i.document_type IN ('FA', 'FACTURA', 'INVOICE', '33', '34')
              )
          )
        LIMIT 1
        FOR UPDATE;

        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:inv:' || v_inv.id::text, 0));
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));

        IF v_inv.validation_status = 'VALIDATED' THEN
            SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
            INTO v_module_paid
            FROM cuentas_por_pagar.invoice_payments p
            LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
                ON r.company_id = p.company_id AND r.payment_id = p.id
            WHERE p.company_id = p_company_id
              AND p.invoice_id = v_inv.id;

            v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
            v_pending := round(coalesce((v_balance->>'current_balance')::numeric, 0), 2);

            IF coalesce((v_balance->>'is_fully_paid')::boolean, false)
               OR v_pending <= 0
               OR NOT coalesce((v_balance->>'can_register_payment')::boolean, false) THEN
                RAISE EXCEPTION 'La factura FA % ya se encuentra pagada o sin saldo pendiente.', v_folio USING ERRCODE = 'P0001';
            END IF;

            RETURN QUERY SELECT v_inv.id, v_bsale_id, v_pending, 'FA ' || v_folio;
            RETURN;
        END IF;
    ELSE
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:bsale:' || v_bsale_id::text, 0));
    END IF;

    -- Única excepción sin fila VALIDATED en invoices: pendiente histórico Excel previamente aprobado.
    SELECT hp.pending_balance_clp::numeric(18,2)
    INTO v_hist_pending_clp
    FROM public.cxp_historical_pending_excel_sii_matches() hp
    WHERE hp.sii_document_id = v_bsale_id
      AND hp.sii_match_status = 'EXACT'
      AND hp.sii_matches = 1
      AND hp.declared_payment_status = 'HISTORICAL_PENDING_EXCEL'
      AND hp.pending_balance_clp > 0
    LIMIT 1;

    IF v_hist_pending_clp IS NOT NULL THEN
        RETURN QUERY SELECT NULL::uuid, v_bsale_id, round(v_hist_pending_clp, 2), 'FA ' || v_folio;
        RETURN;
    END IF;

    RAISE EXCEPTION 'La factura FA % no corresponde a una obligación reconocida y habilitada para programar pagos.', v_folio USING ERRCODE = 'P0001';
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.resolve_schedulable_obligation(uuid, uuid, bigint)
    FROM PUBLIC, anon, authenticated, service_role;

-- Sincronización automática de programaciones cuando pagos, reversas o ajustes alteran el estado de pago total.
-- No asigna abonos parciales a cuotas individuales ni elimina historial.
CREATE OR REPLACE FUNCTION cuentas_por_pagar.sync_payment_schedules_for_invoice(
    p_company_id uuid,
    p_invoice_id uuid,
    p_actor uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
DECLARE
    v_inv cuentas_por_pagar.invoices%ROWTYPE;
    v_module_paid numeric(18,2) := 0;
    v_balance jsonb;
    v_is_fully_paid boolean := false;
    v_actor uuid := coalesce(p_actor, auth.uid());
BEGIN
    SELECT * INTO v_inv
    FROM cuentas_por_pagar.invoices
    WHERE id = p_invoice_id
      AND company_id = p_company_id;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT coalesce(sum(p.amount) FILTER (WHERE r.id IS NULL), 0)::numeric(18,2)
    INTO v_module_paid
    FROM cuentas_por_pagar.invoice_payments p
    LEFT JOIN cuentas_por_pagar.invoice_payment_reversals r
        ON r.company_id = p.company_id AND r.payment_id = p.id
    WHERE p.company_id = p_company_id
      AND p.invoice_id = v_inv.id;

    v_balance := cuentas_por_pagar.compute_invoice_balance(v_inv, v_module_paid);
    v_is_fully_paid := coalesce((v_balance->>'is_fully_paid')::boolean, false);

    IF v_is_fully_paid THEN
        UPDATE cuentas_por_pagar.invoice_payment_schedules s
        SET
            status = 'FULFILLED',
            invoice_id = coalesce(s.invoice_id, v_inv.id),
            fulfilled_by = coalesce(v_actor, s.updated_by),
            fulfilled_at = coalesce(s.fulfilled_at, now()),
            updated_by = coalesce(v_actor, s.updated_by),
            updated_at = now()
        WHERE s.company_id = p_company_id
          AND s.status = 'ACTIVE'
          AND (
              s.invoice_id = v_inv.id
              OR (v_inv.source_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_inv.source_bsale_document_id)
          );
    ELSE
        UPDATE cuentas_por_pagar.invoice_payment_schedules s
        SET
            status = 'ACTIVE',
            fulfilled_by = NULL,
            fulfilled_at = NULL,
            updated_by = coalesce(v_actor, s.updated_by),
            updated_at = now()
        WHERE s.company_id = p_company_id
          AND s.status = 'FULFILLED'
          AND (
              s.invoice_id = v_inv.id
              OR (v_inv.source_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_inv.source_bsale_document_id)
          );
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.sync_payment_schedules_for_invoice(uuid, uuid, uuid)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
BEGIN
    PERFORM cuentas_por_pagar.sync_payment_schedules_for_invoice(NEW.company_id, NEW.invoice_id, NEW.created_by);
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.trg_sync_schedules_on_payment()
    FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS invoice_payments_sync_schedules ON cuentas_por_pagar.invoice_payments;
CREATE TRIGGER invoice_payments_sync_schedules
    AFTER INSERT ON cuentas_por_pagar.invoice_payments
    FOR EACH ROW
    EXECUTE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_payment();

DROP TRIGGER IF EXISTS invoice_payment_reversals_sync_schedules ON cuentas_por_pagar.invoice_payment_reversals;
CREATE TRIGGER invoice_payment_reversals_sync_schedules
    AFTER INSERT ON cuentas_por_pagar.invoice_payment_reversals
    FOR EACH ROW
    EXECUTE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_payment();

CREATE OR REPLACE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_invoice_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar
AS $$
BEGIN
    IF (NEW.total_amount, NEW.credit_note_amount_clp, NEW.debit_note_amount_clp, NEW.validation_status)
       IS DISTINCT FROM
       (OLD.total_amount, OLD.credit_note_amount_clp, OLD.debit_note_amount_clp, OLD.validation_status) THEN
        PERFORM cuentas_por_pagar.sync_payment_schedules_for_invoice(NEW.company_id, NEW.id, NEW.updated_by);
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION cuentas_por_pagar.trg_sync_schedules_on_invoice_update()
    FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS invoices_sync_schedules ON cuentas_por_pagar.invoices;
CREATE TRIGGER invoices_sync_schedules
    AFTER UPDATE OF total_amount, credit_note_amount_clp, debit_note_amount_clp, validation_status
    ON cuentas_por_pagar.invoices
    FOR EACH ROW
    EXECUTE FUNCTION cuentas_por_pagar.trg_sync_schedules_on_invoice_update();

-- Lectura completa de programaciones (activas, cumplidas y canceladas) para Caylo.
DROP FUNCTION IF EXISTS public.cxp_payment_schedules();

CREATE OR REPLACE FUNCTION public.cxp_payment_schedules()
RETURNS TABLE (
    id uuid,
    company_id uuid,
    invoice_id uuid,
    bsale_document_id bigint,
    scheduled_payment_date date,
    scheduled_amount numeric(18,2),
    status text,
    created_by uuid,
    created_at timestamptz,
    updated_by uuid,
    updated_at timestamptz,
    cancelled_by uuid,
    cancelled_at timestamptz,
    cancellation_reason text,
    fulfilled_by uuid,
    fulfilled_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
BEGIN
    IF auth.uid() IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'Acceso denegado a programación de pagos de Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        s.id,
        s.company_id,
        s.invoice_id,
        s.bsale_document_id,
        s.scheduled_payment_date,
        s.scheduled_amount,
        s.status,
        s.created_by,
        s.created_at,
        s.updated_by,
        s.updated_at,
        s.cancelled_by,
        s.cancelled_at,
        s.cancellation_reason,
        s.fulfilled_by,
        s.fulfilled_at
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.company_id = v_caylo_company_id
    ORDER BY s.scheduled_payment_date ASC, s.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_payment_schedules() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_payment_schedules() TO authenticated;

-- Guardar / modificar / fraccionar programaciones de una obligación (individual).
CREATE OR REPLACE FUNCTION public.cxp_save_obligation_payment_schedules(
    p_invoice_id uuid DEFAULT NULL,
    p_bsale_document_id bigint DEFAULT NULL,
    p_items jsonb DEFAULT '[]'::jsonb,
    p_operation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_op cuentas_por_pagar.payment_schedule_operations%ROWTYPE;
    v_payload_hash text;
    v_resolved record;
    v_item jsonb;
    v_item_id uuid;
    v_item_date date;
    v_item_amount numeric(18,2);
    v_total_requested numeric(18,2) := 0;
    v_keep_ids uuid[] := ARRAY[]::uuid[];
    v_existing_row cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
    v_result_rows jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
        RAISE EXCEPTION 'El detalle de programaciones debe ser una lista válida.' USING ERRCODE = '22023';
    END IF;

    v_payload_hash := md5(coalesce(p_invoice_id::text, '') || '|' || coalesce(p_bsale_document_id::text, '') || '|' || p_items::text);

    IF p_operation_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:op:' || p_operation_id::text, 0));
        SELECT * INTO v_op
        FROM cuentas_por_pagar.payment_schedule_operations
        WHERE company_id = v_caylo_company_id
          AND operation_id = p_operation_id;

        IF FOUND THEN
            IF v_op.operation_kind <> 'SAVE_OBLIGATION' OR v_op.payload_hash <> v_payload_hash THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros.' USING ERRCODE = 'P0001';
            END IF;
            RETURN v_op.result_payload || jsonb_build_object('idempotent_replay', true);
        END IF;
    END IF;

    SELECT * INTO v_resolved
    FROM cuentas_por_pagar.resolve_schedulable_obligation(v_caylo_company_id, p_invoice_id, p_bsale_document_id);

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'Cada programación debe ser un objeto válido.' USING ERRCODE = '22023';
        END IF;

        v_item_date := (v_item->>'scheduled_payment_date')::date;
        IF v_item_date IS NULL OR NOT isfinite(v_item_date) THEN
            RAISE EXCEPTION 'Cada programación debe indicar una fecha válida.' USING ERRCODE = '22023';
        END IF;

        IF (v_item->>'scheduled_amount') IS NULL OR (v_item->>'scheduled_amount')::numeric <= 0 THEN
            RAISE EXCEPTION 'El monto programado debe ser mayor a 0.' USING ERRCODE = '22023';
        END IF;

        IF (v_item->>'scheduled_amount')::numeric <> round((v_item->>'scheduled_amount')::numeric, 2) THEN
            RAISE EXCEPTION 'El monto programado no puede tener más de 2 decimales.' USING ERRCODE = '22023';
        END IF;

        v_item_amount := round((v_item->>'scheduled_amount')::numeric, 2);
        v_total_requested := v_total_requested + v_item_amount;
    END LOOP;

    IF v_total_requested > v_resolved.pending_balance THEN
        RAISE EXCEPTION 'La suma programada ($%) excede el saldo pendiente ($%) para %.',
            v_total_requested, v_resolved.pending_balance, v_resolved.display_label
            USING ERRCODE = 'P0001';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        IF nullif(btrim(coalesce(v_item->>'id', '')), '') IS NOT NULL THEN
            v_item_id := (v_item->>'id')::uuid;
            v_keep_ids := array_append(v_keep_ids, v_item_id);
        END IF;
    END LOOP;

    UPDATE cuentas_por_pagar.invoice_payment_schedules s
    SET
        status = 'CANCELLED',
        cancelled_by = v_actor,
        cancelled_at = now(),
        updated_by = v_actor,
        updated_at = now()
    WHERE s.company_id = v_caylo_company_id
      AND s.status = 'ACTIVE'
      AND (
          (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
          OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
      )
      AND NOT (s.id = ANY(v_keep_ids));

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_item_id := nullif(btrim(coalesce(v_item->>'id', '')), '')::uuid;
        v_item_date := (v_item->>'scheduled_payment_date')::date;
        v_item_amount := round((v_item->>'scheduled_amount')::numeric, 2);

        IF v_item_id IS NOT NULL THEN
            SELECT * INTO v_existing_row
            FROM cuentas_por_pagar.invoice_payment_schedules s
            WHERE s.id = v_item_id
              AND s.company_id = v_caylo_company_id
              AND s.status = 'ACTIVE'
              AND (
                  (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
                  OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
              );

            IF NOT FOUND THEN
                RAISE EXCEPTION 'La programación a modificar no existe o ya no está activa.' USING ERRCODE = 'P0002';
            END IF;

            UPDATE cuentas_por_pagar.invoice_payment_schedules s
            SET
                invoice_id = coalesce(s.invoice_id, v_resolved.resolved_invoice_id),
                bsale_document_id = coalesce(s.bsale_document_id, v_resolved.resolved_bsale_document_id),
                scheduled_payment_date = v_item_date,
                scheduled_amount = v_item_amount,
                updated_by = v_actor,
                updated_at = now()
            WHERE s.id = v_existing_row.id;
        ELSE
            INSERT INTO cuentas_por_pagar.invoice_payment_schedules (
                company_id,
                invoice_id,
                bsale_document_id,
                scheduled_payment_date,
                scheduled_amount,
                status,
                created_by,
                updated_by
            ) VALUES (
                v_caylo_company_id,
                v_resolved.resolved_invoice_id,
                v_resolved.resolved_bsale_document_id,
                v_item_date,
                v_item_amount,
                'ACTIVE',
                v_actor,
                v_actor
            );
        END IF;
    END LOOP;

    SELECT coalesce(
        jsonb_agg(
            jsonb_build_object(
                'id', s.id,
                'company_id', s.company_id,
                'invoice_id', s.invoice_id,
                'bsale_document_id', s.bsale_document_id,
                'scheduled_payment_date', s.scheduled_payment_date,
                'scheduled_amount', s.scheduled_amount,
                'status', s.status,
                'created_at', s.created_at,
                'updated_at', s.updated_at,
                'cancelled_at', s.cancelled_at,
                'cancellation_reason', s.cancellation_reason,
                'fulfilled_at', s.fulfilled_at
            )
            ORDER BY s.scheduled_payment_date ASC, s.created_at ASC
        ),
        '[]'::jsonb
    )
    INTO v_result_rows
    FROM cuentas_por_pagar.invoice_payment_schedules s
    WHERE s.company_id = v_caylo_company_id
      AND (
          (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
          OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
      );

    IF p_operation_id IS NOT NULL THEN
        INSERT INTO cuentas_por_pagar.payment_schedule_operations (
            company_id, operation_id, operation_kind, payload_hash, result_payload, created_by
        ) VALUES (
            v_caylo_company_id,
            p_operation_id,
            'SAVE_OBLIGATION',
            v_payload_hash,
            jsonb_build_object('schedules', v_result_rows),
            v_actor
        );
    END IF;

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'schedules', v_result_rows
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_save_obligation_payment_schedules(uuid, bigint, jsonb, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_save_obligation_payment_schedules(uuid, bigint, jsonb, uuid) TO authenticated;

-- Programación múltiple con fecha común y montos editables individualmente.
CREATE OR REPLACE FUNCTION public.cxp_bulk_schedule_payment_obligations(
    p_scheduled_payment_date date,
    p_items jsonb,
    p_operation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_op cuentas_por_pagar.payment_schedule_operations%ROWTYPE;
    v_payload_hash text;
    v_item jsonb;
    v_inv_id uuid;
    v_bsale_id bigint;
    v_amount numeric(18,2);
    v_resolved record;
    v_existing_active_sum numeric(18,2);
    v_inserted cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
    v_inserted_rows jsonb := '[]'::jsonb;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;

    IF p_scheduled_payment_date IS NULL OR NOT isfinite(p_scheduled_payment_date) THEN
        RAISE EXCEPTION 'Debe indicar una fecha de pago programada válida.' USING ERRCODE = '22023';
    END IF;

    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Debe seleccionar al menos una obligación para programar.' USING ERRCODE = '22023';
    END IF;

    v_payload_hash := md5(p_scheduled_payment_date::text || '|' || p_items::text);

    IF p_operation_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('cxp:sched:op:' || p_operation_id::text, 0));
        SELECT * INTO v_op
        FROM cuentas_por_pagar.payment_schedule_operations
        WHERE company_id = v_caylo_company_id
          AND operation_id = p_operation_id;

        IF FOUND THEN
            IF v_op.operation_kind <> 'BULK_SCHEDULE' OR v_op.payload_hash <> v_payload_hash THEN
                RAISE EXCEPTION 'El identificador de operación ya fue utilizado con otros parámetros.' USING ERRCODE = 'P0001';
            END IF;
            RETURN v_op.result_payload || jsonb_build_object('idempotent_replay', true);
        END IF;
    END IF;

    FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(p_items) AS elem
        ORDER BY coalesce(elem->>'invoice_id', ''), coalesce(elem->>'bsale_document_id', '')
    LOOP
        v_inv_id := nullif(btrim(coalesce(v_item->>'invoice_id', '')), '')::uuid;
        v_bsale_id := nullif(btrim(coalesce(v_item->>'bsale_document_id', '')), '')::bigint;

        IF (v_item->>'scheduled_amount') IS NULL OR (v_item->>'scheduled_amount')::numeric <= 0 THEN
            RAISE EXCEPTION 'Todos los montos programados deben ser mayores a 0.' USING ERRCODE = '22023';
        END IF;

        IF (v_item->>'scheduled_amount')::numeric <> round((v_item->>'scheduled_amount')::numeric, 2) THEN
            RAISE EXCEPTION 'Los montos programados no pueden tener más de 2 decimales.' USING ERRCODE = '22023';
        END IF;

        v_amount := round((v_item->>'scheduled_amount')::numeric, 2);

        SELECT * INTO v_resolved
        FROM cuentas_por_pagar.resolve_schedulable_obligation(v_caylo_company_id, v_inv_id, v_bsale_id);

        SELECT coalesce(sum(s.scheduled_amount), 0)::numeric(18,2)
        INTO v_existing_active_sum
        FROM cuentas_por_pagar.invoice_payment_schedules s
        WHERE s.company_id = v_caylo_company_id
          AND s.status = 'ACTIVE'
          AND (
              (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
              OR (v_resolved.resolved_bsale_document_id IS NOT NULL AND s.bsale_document_id = v_resolved.resolved_bsale_document_id)
          );

        IF v_existing_active_sum + v_amount > v_resolved.pending_balance THEN
            RAISE EXCEPTION 'El monto a programar ($%) sumado a lo ya programado ($%) excede el saldo pendiente ($%) para %.',
                v_amount, v_existing_active_sum, v_resolved.pending_balance, v_resolved.display_label
                USING ERRCODE = 'P0001';
        END IF;

        INSERT INTO cuentas_por_pagar.invoice_payment_schedules (
            company_id,
            invoice_id,
            bsale_document_id,
            scheduled_payment_date,
            scheduled_amount,
            status,
            created_by,
            updated_by
        ) VALUES (
            v_caylo_company_id,
            v_resolved.resolved_invoice_id,
            v_resolved.resolved_bsale_document_id,
            p_scheduled_payment_date,
            v_amount,
            'ACTIVE',
            v_actor,
            v_actor
        )
        RETURNING * INTO v_inserted;

        v_inserted_rows := v_inserted_rows || jsonb_build_array(
            jsonb_build_object(
                'id', v_inserted.id,
                'company_id', v_inserted.company_id,
                'invoice_id', v_inserted.invoice_id,
                'bsale_document_id', v_inserted.bsale_document_id,
                'scheduled_payment_date', v_inserted.scheduled_payment_date,
                'scheduled_amount', v_inserted.scheduled_amount,
                'status', v_inserted.status,
                'created_at', v_inserted.created_at,
                'updated_at', v_inserted.updated_at
            )
        );
    END LOOP;

    IF p_operation_id IS NOT NULL THEN
        INSERT INTO cuentas_por_pagar.payment_schedule_operations (
            company_id, operation_id, operation_kind, payload_hash, result_payload, created_by
        ) VALUES (
            v_caylo_company_id,
            p_operation_id,
            'BULK_SCHEDULE',
            v_payload_hash,
            jsonb_build_object('schedules', v_inserted_rows),
            v_actor
        );
    END IF;

    RETURN jsonb_build_object(
        'idempotent_replay', false,
        'schedules', v_inserted_rows
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_bulk_schedule_payment_obligations(date, jsonb, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_bulk_schedule_payment_obligations(date, jsonb, uuid) TO authenticated;

-- Cancelación individual de una programación por ID con trazabilidad.
CREATE OR REPLACE FUNCTION public.cxp_cancel_payment_schedule_by_id(
    p_schedule_id uuid,
    p_reason text DEFAULT NULL
)
RETURNS TABLE (
    id uuid,
    invoice_id uuid,
    bsale_document_id bigint,
    status text,
    cancelled_at timestamptz,
    cancellation_reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_reason text := nullif(btrim(p_reason), '');
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para cancelar programaciones de pago en Caylo.' USING ERRCODE = '42501';
    END IF;

    IF p_schedule_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar una programación válida para cancelar.' USING ERRCODE = '22023';
    END IF;

    RETURN QUERY
    UPDATE cuentas_por_pagar.invoice_payment_schedules s
    SET
        status = 'CANCELLED',
        cancelled_by = v_actor,
        cancelled_at = now(),
        cancellation_reason = coalesce(v_reason, s.cancellation_reason),
        updated_by = v_actor,
        updated_at = now()
    WHERE s.company_id = v_caylo_company_id
      AND s.id = p_schedule_id
      AND s.status = 'ACTIVE'
    RETURNING s.id, s.invoice_id, s.bsale_document_id, s.status, s.cancelled_at, s.cancellation_reason;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_cancel_payment_schedule_by_id(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_cancel_payment_schedule_by_id(uuid, text) TO authenticated;

-- Compatibilidad con la firma anterior de cxp_upsert_payment_schedules:
-- considera todas las cuotas activas de la obligación (por invoice_id o bsale_document_id).
CREATE OR REPLACE FUNCTION public.cxp_upsert_payment_schedules(
    p_bsale_document_ids bigint[],
    p_scheduled_payment_date date
)
RETURNS TABLE (
    id uuid,
    company_id uuid,
    bsale_document_id bigint,
    scheduled_payment_date date,
    status text,
    created_at timestamptz,
    updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, cuentas_por_pagar, integraciones
AS $$
DECLARE
    v_caylo_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001';
    v_actor uuid := auth.uid();
    v_doc_ids bigint[];
    v_bsale_id bigint;
    v_resolved record;
    v_active_count integer;
    v_active_sum numeric(18,2);
    v_row cuentas_por_pagar.invoice_payment_schedules%ROWTYPE;
BEGIN
    IF v_actor IS NULL OR NOT coalesce(cuentas_por_pagar.can_access(v_caylo_company_id), false) THEN
        RAISE EXCEPTION 'No autorizado para programar pagos en Cuentas por Pagar Caylo.' USING ERRCODE = '42501';
    END IF;
    IF p_scheduled_payment_date IS NULL OR NOT isfinite(p_scheduled_payment_date) THEN
        RAISE EXCEPTION 'Debe indicar una fecha de pago programada válida.' USING ERRCODE = '22023';
    END IF;
    IF coalesce(cardinality(p_bsale_document_ids), 0) = 0
       OR EXISTS (SELECT 1 FROM unnest(p_bsale_document_ids) AS x WHERE x IS NULL OR x <= 0) THEN
        RAISE EXCEPTION 'Debe seleccionar al menos una factura válida para programar.' USING ERRCODE = '22023';
    END IF;

    SELECT array_agg(DISTINCT x ORDER BY x) INTO v_doc_ids FROM unnest(p_bsale_document_ids) AS x;

    FOREACH v_bsale_id IN ARRAY v_doc_ids LOOP
        SELECT * INTO v_resolved
        FROM cuentas_por_pagar.resolve_schedulable_obligation(v_caylo_company_id, NULL, v_bsale_id);

        SELECT count(*)::integer, coalesce(sum(s.scheduled_amount), 0)::numeric(18,2)
        INTO v_active_count, v_active_sum
        FROM cuentas_por_pagar.invoice_payment_schedules s
        WHERE s.company_id = v_caylo_company_id
          AND s.status = 'ACTIVE'
          AND (
              (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
              OR s.bsale_document_id = v_bsale_id
          );

        IF v_active_count = 1 THEN
            IF v_active_sum > v_resolved.pending_balance THEN
                RAISE EXCEPTION 'La programación activa ($%) excede el saldo pendiente ($%) para %.',
                    v_active_sum, v_resolved.pending_balance, v_resolved.display_label
                    USING ERRCODE = 'P0001';
            END IF;

            UPDATE cuentas_por_pagar.invoice_payment_schedules s
            SET
                invoice_id = coalesce(s.invoice_id, v_resolved.resolved_invoice_id),
                bsale_document_id = coalesce(s.bsale_document_id, v_bsale_id),
                scheduled_payment_date = p_scheduled_payment_date,
                updated_by = v_actor,
                updated_at = now()
            WHERE s.company_id = v_caylo_company_id
              AND s.status = 'ACTIVE'
              AND (
                  (v_resolved.resolved_invoice_id IS NOT NULL AND s.invoice_id = v_resolved.resolved_invoice_id)
                  OR s.bsale_document_id = v_bsale_id
              )
            RETURNING * INTO v_row;
        ELSIF v_active_count = 0 THEN
            INSERT INTO cuentas_por_pagar.invoice_payment_schedules (
                company_id, invoice_id, bsale_document_id, scheduled_payment_date, scheduled_amount, status, created_by, updated_by
            ) VALUES (
                v_caylo_company_id, v_resolved.resolved_invoice_id, v_bsale_id, p_scheduled_payment_date, v_resolved.pending_balance, 'ACTIVE', v_actor, v_actor
            )
            RETURNING * INTO v_row;
        ELSE
            RAISE EXCEPTION 'La obligación ya tiene múltiples programaciones activas; edítelas desde el detalle de programación.' USING ERRCODE = 'P0001';
        END IF;

        id := v_row.id;
        company_id := v_row.company_id;
        bsale_document_id := v_row.bsale_document_id;
        scheduled_payment_date := v_row.scheduled_payment_date;
        status := v_row.status;
        created_at := v_row.created_at;
        updated_at := v_row.updated_at;
        RETURN NEXT;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.cxp_upsert_payment_schedules(bigint[], date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cxp_upsert_payment_schedules(bigint[], date) TO authenticated;
