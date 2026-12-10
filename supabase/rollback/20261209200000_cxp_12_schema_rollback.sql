-- CxP-12: reversión de esquema 160000–200000. Ejecutar dentro de una transacción.
-- Requiere pg_temp.cxp_rollback_before(signature text, definition text,
-- owner_name text, acl text), capturada ANTES del despliegue en este mismo destino.
-- No elimina evidencia ni revierte ajustes financieros: con datos, aborta.
DO $$
DECLARE r record; n integer;
BEGIN
  IF to_regclass('pg_temp.cxp_rollback_before') IS NULL THEN
    RAISE EXCEPTION 'Falta respaldo de funciones predespliegue';
  END IF;
  SELECT count(*) INTO n FROM pg_temp.cxp_rollback_before
  WHERE signature IN (
    'cuentas_por_pagar.prepare_invoice()',
    'cuentas_por_pagar.compute_invoice_balance(cuentas_por_pagar.invoices,numeric)',
    'cuentas_por_pagar.resolve_schedulable_obligation(uuid,uuid,bigint)',
    'public.cxp_reverse_invoice_payment(uuid,uuid,text)'
  );
  IF n <> 4 OR (SELECT count(*) FROM pg_temp.cxp_rollback_before) <> 4 THEN
    RAISE EXCEPTION 'Respaldo de funciones incompleto o ambiguo';
  END IF;
  -- Evitar que aparezcan datos o se reactive la aplicación entre la guardia y DROP.
  LOCK TABLE cuentas_por_pagar.tributary_financial_application_settings,
    cuentas_por_pagar.tributary_xml_processing,
    cuentas_por_pagar.tributary_xml_references,
    cuentas_por_pagar.tributary_financial_adjustment_applications,
    cuentas_por_pagar.tributary_financial_application_incidents,
    cuentas_por_pagar.tributary_xml_work,
    cuentas_por_pagar.payment_schedule_balance_adjustments,
    cuentas_por_pagar.tributary_adjustment_capabilities IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_financial_application_settings WHERE enabled)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_xml_processing)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_xml_references)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_financial_adjustment_applications)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_financial_application_incidents)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_xml_work)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.payment_schedule_balance_adjustments)
     OR EXISTS (SELECT 1 FROM cuentas_por_pagar.tributary_adjustment_capabilities) THEN
    RAISE EXCEPTION 'NC/ND activo o con datos: preservar evidencia y aplicar contingencia financiera';
  END IF;

  DROP FUNCTION public.cxp_claim_tributary_xml_work(uuid, integer);
  DROP FUNCTION public.cxp_finish_tributary_xml_work(uuid, bigint, uuid, boolean, text);
  DROP FUNCTION public.cxp_retry_tributary_pending(uuid, integer);
  DROP FUNCTION public.cxp_persist_tributary_xml_evidence(uuid, bigint, text, text, smallint, bigint, numeric, text, text, text, text, text, jsonb, timestamptz);
  DROP TRIGGER tributary_financial_application_after_reference ON cuentas_por_pagar.tributary_xml_references;
  DROP TRIGGER tributary_financial_incident_after_xml_processing ON cuentas_por_pagar.tributary_xml_processing;
  DROP TRIGGER tributary_financial_incident_after_bsale_update ON integraciones.bsale_third_party_documents;
  DROP TRIGGER invoice_payments_guard_balance ON cuentas_por_pagar.invoice_payments;
  DROP FUNCTION cuentas_por_pagar.trigger_tributary_financial_application();
  DROP FUNCTION cuentas_por_pagar.record_tributary_xml_post_evidence_incident();
  DROP FUNCTION cuentas_por_pagar.record_bsale_post_application_incident();
  DROP FUNCTION cuentas_por_pagar.apply_tributary_financial_adjustment(uuid);
  DROP FUNCTION cuentas_por_pagar.reduce_payment_schedules_to_balance(uuid, uuid, uuid, text);
  DROP FUNCTION cuentas_por_pagar.guard_invoice_payment_balance();

  FOR r IN SELECT * FROM pg_temp.cxp_rollback_before ORDER BY signature LOOP
    EXECUTE r.definition;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(r.signature)
      AND pg_get_functiondef(p.oid) = r.definition
      AND pg_get_userbyid(p.proowner) = r.owner_name AND p.proacl::text IS NOT DISTINCT FROM r.acl) THEN
      RAISE EXCEPTION 'Definición, propietario o permisos no restaurados: %', r.signature;
    END IF;
  END LOOP;

  DROP TABLE cuentas_por_pagar.payment_schedule_balance_adjustments;
  DROP TABLE cuentas_por_pagar.tributary_financial_application_incidents;
  DROP TABLE cuentas_por_pagar.tributary_financial_adjustment_applications;
  DROP TABLE cuentas_por_pagar.tributary_xml_references;
  DROP TABLE cuentas_por_pagar.tributary_xml_processing;
  DROP TABLE cuentas_por_pagar.tributary_financial_application_settings;
  DROP TABLE cuentas_por_pagar.tributary_adjustment_capabilities;
  DROP TABLE cuentas_por_pagar.tributary_xml_work;
END $$;
