-- CxP-10.11A — PROPUESTA DE REGULARIZACIÓN DE 26 OBLIGACIONES AUDITADAS (NO EJECUTADA EN PRODUCCIÓN)
-- Conserva íntegramente validation_status = 'VALIDATED', pagos, abonos, programaciones, saldos y NC/ND.
-- Autoriza cada actualización mediante cuentas_por_pagar.due_date_audit (allow_validated = true)
-- para que prepare_invoice() + is_audited_due_only() preserven validation_status = 'VALIDATED'.

BEGIN;

DO $$
DECLARE
    v_company_id constant uuid := 'd1000000-0000-0000-0000-000000000001'::uuid;
    v_target_ids constant uuid[] := ARRAY[
        '09f4c85a-0740-4071-b42a-c97a9b68e426'::uuid, -- folio 164860
        '237ec686-01d9-4e59-b2d1-3e3e01033ddc'::uuid, -- folio 111183
        'f76a0de2-4953-4ae5-b0fe-d858ee7f76a4'::uuid, -- folio 269510
        '12bcdbe2-a2f8-4f15-917a-778ea0e16f5c'::uuid, -- folio 269511
        '5c7c01f9-d974-45d9-b55a-e80914dca059'::uuid, -- folio 52202
        '5488e749-fb0a-4d26-8a3a-3f96418f0103'::uuid, -- folio 13485203
        '6432b652-b4b3-45b3-a745-0886cb86f20f'::uuid, -- folio 269126
        'fbd44377-03fe-411b-b3f5-07fbebafc22b'::uuid, -- folio 4169031
        '3de773e6-cf3e-4a93-9b5b-cbbca99bde30'::uuid, -- folio 78923
        'c7afe508-4172-428c-ac65-75b6726ae143'::uuid, -- folio 96418
        '860e694a-ab18-4c44-a6c9-75aad94994bd'::uuid, -- folio 96421
        'dc03f87a-86a8-4ddc-a729-011fb25fad0a'::uuid, -- folio 96422
        'c346bfcb-6d94-430a-821e-e5a15e47ca16'::uuid, -- folio 96424
        '8ab257c8-c7ef-4e70-a197-fb8512c78516'::uuid, -- folio 96426
        'b9d730ae-1391-43ee-84e3-298418d2ca24'::uuid, -- folio 1639
        '1d90db72-7dff-4f0a-9488-25c2f395fdeb'::uuid, -- folio 164018
        '9c0ba366-d9b2-4edc-b607-d997b93e334d'::uuid, -- folio 171966
        'e35f168a-4264-448b-9afe-3e2eab31ce01'::uuid, -- folio 171968
        'f89e7523-f371-43b4-be18-b5344730b054'::uuid, -- folio 4122
        '7a3dbd02-2110-4afb-bbbf-c9fc13c29aa6'::uuid, -- folio 10642870
        '629b8948-24ed-419f-89bd-9bb578ba545f'::uuid, -- folio 111064
        '91e0696e-eef2-47a4-826b-58f451037b41'::uuid, -- folio 1636
        '65845d3d-12c8-4f6c-873b-702e45244901'::uuid, -- folio 268825
        '43ad3956-256e-4c20-8025-b045ab42c7e6'::uuid, -- folio 268826
        '41a51c19-7155-4627-bd8c-cecdfa8c782c'::uuid, -- folio 881021
        '0856a2ad-e4f1-42c3-a221-dd177544f8bf'::uuid  -- folio 881022
    ];
    v_actor uuid;
    v_verified_count integer;
    v_updated_count integer;
    v_pending_count integer;
BEGIN
    FOR v_actor IN
        SELECT u.id
        FROM auth.users u
        JOIN portal.users pu ON pu.id = u.id
        WHERE coalesce(pu.is_active, true) = true
    LOOP
        PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
        PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
        EXIT WHEN coalesce(cuentas_por_pagar.can_access(v_company_id), false);
        v_actor := NULL;
    END LOOP;

    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'No se encontró actor autenticado válido para registrar due_date_audit';
    END IF;

    SELECT count(*) INTO v_verified_count
    FROM cuentas_por_pagar.invoices i
    LEFT JOIN integraciones.bsale_third_party_documents d
      ON d.company_id = i.company_id
     AND d.bsale_document_id = i.source_bsale_document_id
    WHERE i.company_id = v_company_id
      AND i.id = ANY(v_target_ids)
      AND i.validation_status = 'VALIDATED'
      AND i.due_date IS NOT NULL
      AND i.due_date <= i.issue_date
      AND NOT EXISTS (
          SELECT 1 FROM cuentas_por_pagar.due_date_audit a
          WHERE a.invoice_id = i.id AND a.actor_id IS NOT NULL
      )
      AND (
          d.id IS NULL
          OR NULLIF(d.raw_json ->> 'expirationDate', '') IS NULL
          OR NOT ((d.raw_json ->> 'expirationDate') ~ '^[0-9]+$')
          OR (to_timestamp((d.raw_json ->> 'expirationDate')::double precision) AT TIME ZONE 'America/Santiago')::date <= i.issue_date
      );

    IF v_verified_count <> 26 THEN
        RAISE EXCEPTION 'Se esperaban 26 registros elegibles exactos, se verificaron %', v_verified_count;
    END IF;

    INSERT INTO cuentas_por_pagar.due_date_audit (
        company_id, issuer_rut, document_type, document_folio, supplier_id,
        invoice_id, old_due_date, new_due_date, actor_id, allow_validated
    )
    SELECT
        i.company_id, i.issuer_rut, i.document_type, i.document_folio, i.supplier_id,
        i.id, i.due_date, NULL, v_actor, true
    FROM cuentas_por_pagar.invoices i
    WHERE i.company_id = v_company_id
      AND i.id = ANY(v_target_ids);

    UPDATE cuentas_por_pagar.invoices
    SET due_date = NULL
    WHERE company_id = v_company_id
      AND id = ANY(v_target_ids);

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    IF v_updated_count <> 26 THEN
        RAISE EXCEPTION 'Se esperaban 26 filas actualizadas, se actualizaron %', v_updated_count;
    END IF;

    SELECT count(*) INTO v_pending_count
    FROM cuentas_por_pagar.invoices
    WHERE company_id = v_company_id
      AND id = ANY(v_target_ids)
      AND validation_status <> 'VALIDATED';

    IF v_pending_count <> 0 THEN
        RAISE EXCEPTION 'Regresión: % registros perdieron validation_status = VALIDATED', v_pending_count;
    END IF;
END $$;

ROLLBACK;
