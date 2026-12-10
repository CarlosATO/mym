DO $$
DECLARE
  c constant uuid := 'd1000000-0000-0000-0000-000000000001';
  supplier uuid; rut text; actor uuid; invoice_id uuid;
  result jsonb; duplicate jsonb; processing uuid; note2 uuid; mismatch uuid;
  claim jsonb; lease uuid; cnt integer; amount numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM integraciones.bsale_third_party_documents WHERE company_id=c AND emission_date > '2099-01-01') THEN
    RAISE EXCEPTION 'Frontera sintética no aislada';
  END IF;
  SELECT s.id, upper(regexp_replace(coalesce(nullif(btrim(s.rut),''),nullif(btrim(s.rut_normalized),'')), '[.[:space:]-]', '', 'g'))
    INTO supplier, rut FROM adquisiciones.suppliers s
    WHERE (s.company_id IS NULL OR s.company_id=c) AND coalesce(s.supplier_kind,'REAL')='REAL'
      AND coalesce(s.is_active,true) AND coalesce(s.status,'ACTIVE')='ACTIVE'
      AND upper(regexp_replace(coalesce(nullif(btrim(s.rut),''),nullif(btrim(s.rut_normalized),'')), '[.[:space:]-]', '', 'g')) ~ '^[0-9]{7,8}[0-9K]$'
      AND (SELECT count(*) FROM adquisiciones.suppliers s2 WHERE (s2.company_id IS NULL OR s2.company_id=c)
        AND coalesce(s2.supplier_kind,'REAL')='REAL' AND coalesce(s2.is_active,true) AND coalesce(s2.status,'ACTIVE')='ACTIVE'
        AND upper(regexp_replace(coalesce(nullif(btrim(s2.rut),''),nullif(btrim(s2.rut_normalized),'')), '[.[:space:]-]', '', 'g')) =
            upper(regexp_replace(coalesce(nullif(btrim(s.rut),''),nullif(btrim(s.rut_normalized),'')), '[.[:space:]-]', '', 'g'))) = 1
    LIMIT 1;
  IF supplier IS NULL THEN RAISE EXCEPTION 'No hay proveedor de referencia válido'; END IF;
  SELECT id INTO actor FROM portal.users LIMIT 1;
  PERFORM set_config('request.jwt.claim.sub', actor::text, true);

  IF has_function_privilege('anon', 'public.cxp_claim_tributary_xml_work(uuid,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.cxp_claim_tributary_xml_work(uuid,integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.cxp_claim_tributary_xml_work(uuid,integer)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.cxp_persist_tributary_xml_evidence(uuid,bigint,text,text,smallint,bigint,numeric,text,text,text,text,text,jsonb,timestamp with time zone)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.cxp_persist_tributary_xml_evidence(uuid,bigint,text,text,smallint,bigint,numeric,text,text,text,text,text,jsonb,timestamp with time zone)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.cxp_persist_tributary_xml_evidence(uuid,bigint,text,text,smallint,bigint,numeric,text,text,text,text,text,jsonb,timestamp with time zone)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Permisos RPC incorrectos';
  END IF;
  IF jsonb_array_length(public.cxp_claim_tributary_xml_work(c,5)) <> 0 THEN RAISE EXCEPTION 'Cola activa por defecto'; END IF;
  UPDATE cuentas_por_pagar.tributary_financial_application_settings SET enabled=true, activation_cutoff_date='2099-01-01' WHERE company_id=c;

  INSERT INTO integraciones.bsale_third_party_documents (company_id,bsale_document_id,code_sii,document_number,document_folio,client_code,issuer_rut_normalized,client_activity,emission_timestamp,emission_date,book_type,tax_month,tax_year,total_amount,canceled,sii_status,raw_json,url_xml)
  SELECT c, x.id, x.code, x.id, x.id::text, rut, rut, 'Fixture', 1, x.emitted::date, 'PURCHASE', 2, 2099, x.amount, 0, ARRAY['ACD'], '{}'::jsonb, 'https://api.bsale.cl/fixture'
  FROM (VALUES (9981234501::bigint,'61','2099-02-01',100000), (9981234502::bigint,'56','2099-02-01',50000),
    (9981234503::bigint,'61','2099-02-01',30000), (9981234504::bigint,'61','2099-01-01',20000),
    (9981234510::bigint,'33','2099-02-01',1000000)) x(id,code,emitted,amount);

  claim := public.cxp_claim_tributary_xml_work(c,5);
  IF jsonb_array_length(claim) <> 3 THEN RAISE EXCEPTION 'Frontera o cola incorrecta: %', claim; END IF;
  IF jsonb_array_length(public.cxp_claim_tributary_xml_work(c,5)) <> 0 THEN RAISE EXCEPTION 'Reserva duplicada'; END IF;
  lease := (claim->0->>'leaseId')::uuid;
  IF public.cxp_finish_tributary_xml_work(c,9981234501,gen_random_uuid(),true,'PERSISTED') THEN RAISE EXCEPTION 'Reserva ajena aceptada'; END IF;
  IF NOT public.cxp_finish_tributary_xml_work(c,9981234501,lease,true,'PERSISTED') THEN RAISE EXCEPTION 'Reserva válida rechazada'; END IF;

  result := public.cxp_persist_tributary_xml_evidence(c,9981234501,rut,'761234567',61::smallint,9981234501,100000,repeat('a',64),repeat('b',64),'VALIDATED','ok',NULL,
    jsonb_build_array(jsonb_build_object('lineNumber',1,'documentType','33','folio',9981234510,'issueDate','2099-02-01','code','1','reason','fixture')),now());
  processing := (result->>'processing_id')::uuid;
  IF result->>'status' <> 'INSERTED' THEN RAISE EXCEPTION 'Persistencia fallida: %',result; END IF;
  duplicate := public.cxp_persist_tributary_xml_evidence(c,9981234501,rut,'761234567',61::smallint,9981234501,100000,repeat('a',64),repeat('b',64),'VALIDATED','ok',NULL,
    jsonb_build_array(jsonb_build_object('lineNumber',1,'documentType','33','folio',9981234510,'issueDate','2099-02-01','code','1','reason','fixture')),now());
  IF duplicate->>'status' <> 'DUPLICATE' OR duplicate->>'processing_id' <> processing::text THEN RAISE EXCEPTION 'Idempotencia XML incorrecta'; END IF;
  BEGIN
    PERFORM public.cxp_persist_tributary_xml_evidence(c,9981234501,rut,'761234567',61::smallint,9981234501,100001,repeat('a',64),repeat('b',64),'VALIDATED','ok',NULL,'[]'::jsonb,now());
    RAISE EXCEPTION 'Hash duplicado aceptó monto distinto';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  result := cuentas_por_pagar.apply_tributary_financial_adjustment(processing);
  IF result->>'status' <> 'PENDING_TARGET_INVOICE' THEN RAISE EXCEPTION 'Se esperaba pendiente: %',result; END IF;
  result := public.cxp_retry_tributary_pending(c,10);
  IF (result->>'attempted')::integer <> 0 THEN RAISE EXCEPTION 'Se gastó intento sin factura reconocida'; END IF;

  INSERT INTO cuentas_por_pagar.auto_recognition_capabilities(transaction_id,backend_pid) VALUES(txid_current(),pg_backend_pid()) ON CONFLICT DO NOTHING;
  INSERT INTO cuentas_por_pagar.invoices(company_id,supplier_id,issuer_rut,document_type,document_folio,issue_date,total_amount,prior_payment_status,origin,validation_status,discrepancy_status,purchase_type,source_bsale_document_id,auto_recognized,auto_recognized_at,auto_recognition_rule,auto_recognition_evidence)
  VALUES(c,supplier,rut,'33','9981234510','2099-02-01',1000000,'NO_PRIOR_PAYMENTS','BSALE_SYNC','VALIDATED','NONE','PRODUCTS',9981234510,true,now(),'BSALE_ACCEPTED','{}'::jsonb)
  RETURNING id INTO invoice_id;
  DELETE FROM cuentas_por_pagar.auto_recognition_capabilities WHERE transaction_id=txid_current() AND backend_pid=pg_backend_pid();
  result := public.cxp_retry_tributary_pending(c,10);
  SELECT credit_note_amount_clp INTO amount FROM cuentas_por_pagar.invoices WHERE id=invoice_id;
  IF (result->>'attempted')::integer <> 1 OR amount <> 100000 THEN RAISE EXCEPTION 'Reintento NC incorrecto: %, monto %',result,amount; END IF;
  PERFORM cuentas_por_pagar.apply_tributary_financial_adjustment(processing);
  SELECT credit_note_amount_clp INTO amount FROM cuentas_por_pagar.invoices WHERE id=invoice_id;
  IF amount <> 100000 THEN RAISE EXCEPTION 'NC duplicada'; END IF;

  result := public.cxp_persist_tributary_xml_evidence(c,9981234502,rut,'761234567',56::smallint,9981234502,50000,repeat('c',64),repeat('d',64),'VALIDATED','ok',NULL,
    jsonb_build_array(jsonb_build_object('lineNumber',1,'documentType','33','folio',9981234510,'issueDate','2099-02-01','code','1','reason','fixture')),now());
  note2 := (result->>'processing_id')::uuid;
  result := cuentas_por_pagar.apply_tributary_financial_adjustment(note2);
  SELECT debit_note_amount_clp INTO amount FROM cuentas_por_pagar.invoices WHERE id=invoice_id;
  IF result->>'status' <> 'APPLIED' OR amount <> 50000 THEN RAISE EXCEPTION 'Aplicación ND incorrecta: %',result; END IF;

  result := public.cxp_persist_tributary_xml_evidence(c,9981234503,rut,'761234567',61::smallint,9981234503,30001,repeat('e',64),repeat('f',64),'VALIDATED','ok',NULL,
    jsonb_build_array(jsonb_build_object('lineNumber',1,'documentType','33','folio',9981234510,'issueDate','2099-02-01','code','1','reason','fixture')),now());
  mismatch := (result->>'processing_id')::uuid;
  IF result->>'status' <> 'CONTRADICTORY' THEN RAISE EXCEPTION 'Discrepancia no detectada: %',result; END IF;
  result := cuentas_por_pagar.apply_tributary_financial_adjustment(mismatch);
  IF result->>'status' <> 'SKIPPED_INVALID' THEN RAISE EXCEPTION 'Aplicación contradictoria no bloqueada: %',result; END IF;
  INSERT INTO integraciones.bsale_third_party_documents (company_id,bsale_document_id,code_sii,document_number,document_folio,client_code,issuer_rut_normalized,client_activity,emission_timestamp,emission_date,book_type,tax_month,tax_year,total_amount,canceled,sii_status,raw_json)
  VALUES (c,9981234505,'61',9981234505,'9981234505',rut,rut,'Fixture',1,'2099-02-01','PURCHASE',2,2099,40000,0,ARRAY['ACD'],'{}'::jsonb);
  result := public.cxp_persist_tributary_xml_evidence(c,9981234505,rut,'761234567',61::smallint,9981234505,40000,repeat('1',64),repeat('2',64),'VALIDATED','ok',NULL,
    jsonb_build_array(jsonb_build_object('lineNumber',1,'documentType','33','folio',9981234510,'issueDate','2099-02-01','code','1','reason','fixture')),now());
  mismatch := (result->>'processing_id')::uuid;
  UPDATE integraciones.bsale_third_party_documents SET total_amount=40001 WHERE company_id=c AND bsale_document_id=9981234505;
  result := cuentas_por_pagar.apply_tributary_financial_adjustment(mismatch);
  IF result->>'status' <> 'SKIPPED_INVALID' THEN RAISE EXCEPTION 'Cambio antes de aplicar no bloqueado: %',result; END IF;
  SELECT count(*) INTO cnt FROM cuentas_por_pagar.tributary_financial_application_incidents WHERE source_processing_id=mismatch AND reason LIKE 'Importe Bsale distinto%';
  IF cnt <> 1 THEN RAISE EXCEPTION 'Cambio previo no generó incidencia'; END IF;
  UPDATE integraciones.bsale_third_party_documents SET total_amount=100001 WHERE company_id=c AND bsale_document_id=9981234501;
  SELECT count(*) INTO cnt FROM cuentas_por_pagar.tributary_financial_application_incidents WHERE source_processing_id=processing AND incident_type='POST_APPLICATION_BSALE_CHANGE';
  SELECT credit_note_amount_clp INTO amount FROM cuentas_por_pagar.invoices WHERE id=invoice_id;
  IF cnt <> 1 OR amount <> 100000 THEN RAISE EXCEPTION 'Incidencia posterior o preservación del ajuste incorrecta'; END IF;
  RAISE NOTICE 'Permisos, frontera, reservas, idempotencia, pendientes, NC/ND y discrepancias: OK';
END $$;
