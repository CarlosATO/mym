-- PREP-01: Inicio de preparación con versión comercial vigente verificada en Bsale.
-- Conserva bsale_nv_id histórico, actualiza current_bsale_nv_id, materializa líneas
-- y registra la versión comercial inicial (sequence_no = 1) con acciones KEEP.
-- Distingue un inicio nuevo de una tarjeta devuelta previamente a Pendientes.

BEGIN;

DROP FUNCTION IF EXISTS logistica.move_sales_order_preparation_card(uuid, uuid, text, text, uuid, text);

CREATE OR REPLACE FUNCTION logistica.move_sales_order_preparation_card(
  p_company_id uuid,
  p_card_id uuid,
  p_to_status text,
  p_observation text,
  p_user_id uuid,
  p_user_name text,
  p_initial_commercial_version jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = logistica, integraciones, core, portal, public
AS $$
DECLARE
  v_card logistica.sales_order_preparation_cards%ROWTYPE;
  v_from_status text;
  v_active_lines integer;
  v_pending integer;
  v_incident_lines integer;
  v_open_incidents integer;
  v_latest_accepted_nv_id bigint;
  v_latest_accepted_at timestamptz;
  v_known_bsale_nv_id bigint;
  v_canonical_current_nv_id bigint;
  v_pending_acceptance_requests integer;
  v_effective_bsale_nv_id bigint;
  v_bsale_doc_state integer;
  v_bsale_doc_found boolean := false;
  v_bsale_detail_count integer := 0;
  v_known_doc_found boolean := false;
  v_known_detail_count integer := 0;
  v_commercial_header_diff boolean := false;
  v_commercial_version_diff_count integer := 0;
  v_bsale_diff_count integer := 0;
  v_assigned_user_name text;
  v_locked_by_user_name text;
  v_interrupted_audit_id uuid;
  v_interrupted_at timestamptz := now();
  v_initial_fingerprint text;
  v_initial_snapshot jsonb;
  v_initial_nv_id bigint;
  v_initial_client_id bigint;
  v_initial_actions jsonb;
  v_is_new_start boolean := false;
BEGIN
  SELECT * INTO v_card
  FROM logistica.sales_order_preparation_cards
  WHERE id = p_card_id
  FOR UPDATE;
  IF NOT FOUND OR v_card.company_id <> p_company_id THEN
    RAISE EXCEPTION 'Tarjeta no encontrada o empresa invalida.';
  END IF;
  v_from_status := v_card.status;

  IF p_to_status = 'AUDITED' THEN
    RAISE EXCEPTION 'El estado Auditada sólo se obtiene finalizando la Auditoría.';
  END IF;
  IF v_from_status = 'AUDITED' THEN
    RAISE EXCEPTION 'Una Nota de Venta Auditada es terminal y no puede moverse manualmente.';
  END IF;
  IF v_from_status = 'IN_PREPARATION' AND p_to_status = 'IN_PREPARATION' THEN
    RAISE EXCEPTION 'Esta Nota de Venta ya fue tomada por otro preparador.';
  END IF;

  IF v_from_status = 'PENDING_ROUTE_PREP' AND p_to_status <> 'IN_PREPARATION' THEN
    RAISE EXCEPTION 'Desde Pendiente solo se puede pasar a En Preparacion.';
  END IF;
  IF v_from_status = 'IN_PREPARATION' AND p_to_status NOT IN ('IN_AUDIT', 'PENDING_ROUTE_PREP') THEN
    RAISE EXCEPTION 'Transicion invalida desde En Preparacion.';
  END IF;
  IF v_from_status = 'IN_AUDIT' AND p_to_status NOT IN ('IN_PREPARATION', 'PENDING_ROUTE_PREP') THEN
    RAISE EXCEPTION 'Transicion invalida desde Auditoria.';
  END IF;
  IF p_to_status = v_from_status THEN
    RAISE EXCEPTION 'La tarjeta ya se encuentra en el estado indicado.';
  END IF;

  IF v_from_status = 'IN_PREPARATION' THEN
    IF v_card.locked_by_user_id IS NULL THEN
      RAISE EXCEPTION 'Esta preparación aún no tiene responsable. Tómala antes de moverla.';
    END IF;
    IF v_card.locked_by_user_id <> p_user_id THEN
      RAISE EXCEPTION 'Esta preparación está asignada a otro usuario.';
    END IF;
  END IF;

  IF (p_to_status IN ('PENDING_ROUTE_PREP', 'IN_PREPARATION') AND v_from_status = 'IN_AUDIT')
     OR p_to_status = 'PENDING_ROUTE_PREP' THEN
    IF p_observation IS NULL OR btrim(p_observation) = '' THEN
      RAISE EXCEPTION 'Se requiere observacion para retroceder.';
    END IF;
  END IF;

  -- El snapshot OPEN deja de ser operativo antes de que la tarjeta vuelva a
  -- Preparacion. La siguiente toma calculara max(cycle_no) + 1.
  IF v_from_status = 'IN_AUDIT' AND p_to_status IN ('IN_PREPARATION', 'PENDING_ROUTE_PREP') THEN
    SELECT id INTO v_interrupted_audit_id
    FROM logistica.sales_order_audits
    WHERE company_id = p_company_id
      AND card_id = p_card_id
      AND status = 'OPEN'
    ORDER BY cycle_no DESC
    LIMIT 1
    FOR UPDATE;

    IF v_interrupted_audit_id IS NOT NULL THEN
      UPDATE logistica.sales_order_audits
         SET status = 'CLOSED',
             completed_at = v_interrupted_at,
             locked_by_user_id = NULL,
             locked_at = NULL,
             updated_at = v_interrupted_at
       WHERE id = v_interrupted_audit_id;

      UPDATE logistica.sales_order_audit_incidents
         SET status = 'SUPERSEDED',
             metadata = metadata || jsonb_build_object(
               'superseded_reason', 'AUDIT_INTERRUPTED_RETURN_TO_PREPARATION',
               'superseded_at', v_interrupted_at,
               'superseded_by', p_user_id
             ),
             updated_at = v_interrupted_at
       WHERE company_id = p_company_id
         AND audit_id = v_interrupted_audit_id
         AND status = 'OPEN';
    END IF;
  END IF;

  IF p_to_status = 'IN_PREPARATION' THEN
    v_is_new_start := (
      v_from_status = 'PENDING_ROUTE_PREP'
      AND NOT EXISTS (
        SELECT 1
        FROM logistica.sales_order_preparation_lines pl
        WHERE pl.company_id = p_company_id
          AND pl.card_id = p_card_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM logistica.sales_order_preparation_commercial_versions v
        WHERE v.company_id = p_company_id
          AND v.card_id = p_card_id
      )
    );

    IF v_is_new_start THEN
      IF p_initial_commercial_version IS NULL THEN
        RAISE EXCEPTION 'Se requiere verificar la versión comercial vigente en Bsale para iniciar una nueva preparación.';
      END IF;

      IF NULLIF(btrim(v_card.canonical_bsale_token), '') IS NULL
         OR NULLIF(btrim(v_card.bsale_nv_folio), '') IS NULL THEN
        RAISE EXCEPTION 'No se pudo verificar la identidad canónica de la Nota de Venta para iniciar preparación.';
      END IF;

      v_initial_fingerprint := NULLIF(btrim(p_initial_commercial_version->>'fingerprint'), '');
      v_initial_snapshot := p_initial_commercial_version->'versionSnapshot';

      IF v_initial_fingerprint IS NULL
         OR jsonb_typeof(v_initial_snapshot) IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_initial_snapshot->'identity') IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_initial_snapshot->'lines') IS DISTINCT FROM 'array'
         OR jsonb_array_length(v_initial_snapshot->'lines') = 0 THEN
        RAISE EXCEPTION 'La versión comercial inicial verificada de Bsale es incompleta.';
      END IF;

      IF v_initial_snapshot->'identity'->>'canonicalToken' IS DISTINCT FROM v_card.canonical_bsale_token
         OR NULLIF(btrim(v_initial_snapshot->>'physicalId'), '') IS NULL
         OR NULLIF(btrim(v_initial_snapshot->>'physicalId'), '') !~ '^[0-9]+$'
         OR NULLIF(btrim(v_initial_snapshot->'identity'->>'currentBsaleId'), '') IS NULL
         OR NULLIF(btrim(v_initial_snapshot->'identity'->>'currentBsaleId'), '') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'La identidad de la versión comercial inicial no coincide con la tarjeta.';
      END IF;

      v_initial_nv_id := (v_initial_snapshot->>'physicalId')::bigint;
      IF (v_initial_snapshot->'identity'->>'currentBsaleId')::bigint IS DISTINCT FROM v_initial_nv_id THEN
        RAISE EXCEPTION 'La versión comercial inicial tiene un ID físico inconsistente.';
      END IF;

      IF NULLIF(btrim(p_initial_commercial_version->>'clientId'), '') IS NULL
         OR NULLIF(btrim(p_initial_commercial_version->>'clientId'), '') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'El cliente de la versión comercial inicial es obligatorio y debe ser válido.';
      END IF;
      v_initial_client_id := (p_initial_commercial_version->>'clientId')::bigint;
      IF v_initial_client_id <= 0 THEN
        RAISE EXCEPTION 'El cliente de la versión comercial inicial es inválido.';
      END IF;

      IF NULLIF(btrim(v_initial_snapshot->>'netAmount'), '') IS NULL
         OR NULLIF(btrim(v_initial_snapshot->>'taxAmount'), '') IS NULL
         OR NULLIF(btrim(v_initial_snapshot->>'totalAmount'), '') IS NULL THEN
        RAISE EXCEPTION 'La versión comercial inicial no contiene totales comerciales obligatorios.';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_initial_snapshot->'lines') AS item(value)
        WHERE jsonb_typeof(item.value) <> 'object'
           OR NULLIF(btrim(item.value->>'detailId'), '') IS NULL
           OR (item.value->>'detailId') !~ '^[0-9]+$'
           OR NULLIF(btrim(item.value->>'quantity'), '') IS NULL
           OR (item.value->>'quantity')::numeric <= 0
           OR NULLIF(btrim(item.value->>'unitNetValue'), '') IS NULL
           OR NULLIF(btrim(item.value->>'lineNetAmount'), '') IS NULL
           OR NULLIF(btrim(item.value->>'lineTaxAmount'), '') IS NULL
           OR NULLIF(btrim(item.value->>'lineGrossAmount'), '') IS NULL
      ) THEN
        RAISE EXCEPTION 'La versión comercial inicial contiene líneas incompletas o inválidas.';
      END IF;

      -- Verificar bajo el bloqueo FOR UPDATE que el ID físico siga siendo la última
      -- versión canónica vigente en el espejo local ante sincronizaciones concurrentes.
      SELECT current_bsale_id INTO v_canonical_current_nv_id
      FROM integraciones.vw_bsale_sales_order_documents_canonical
      WHERE company_id = p_company_id
        AND canonical_bsale_token = v_card.canonical_bsale_token;

      IF v_canonical_current_nv_id IS NULL
         OR v_canonical_current_nv_id IS DISTINCT FROM v_initial_nv_id THEN
        RAISE EXCEPTION 'La versión comercial verificada no corresponde a la última versión canónica vigente de Bsale. Reintenta iniciar la preparación.';
      END IF;

      IF NOT EXISTS (
        SELECT 1
        FROM integraciones.bsale_documents d
        WHERE d.company_id = p_company_id
          AND d.bsale_id = v_initial_nv_id
          AND d.document_type_id = 23
          AND d.state = 0
          AND d.number::text = v_card.bsale_nv_folio
          AND NULLIF(btrim(d.raw_json ->> 'token'), '') = v_card.canonical_bsale_token
          AND d.client_id = v_initial_client_id
          AND d.net_amount = (v_initial_snapshot->>'netAmount')::numeric
          AND d.tax_amount = (v_initial_snapshot->>'taxAmount')::numeric
          AND d.total_amount = (v_initial_snapshot->>'totalAmount')::numeric
      ) THEN
        RAISE EXCEPTION 'La versión vigente verificada en Bsale no coincide con el espejo operativo vigente (cliente, estado o totales).';
      END IF;

      IF v_card.current_bsale_nv_id IS DISTINCT FROM v_initial_nv_id THEN
        UPDATE logistica.sales_order_preparation_cards
           SET current_bsale_nv_id = v_initial_nv_id,
               updated_at = now()
         WHERE id = p_card_id
           AND company_id = p_company_id;
        v_card.current_bsale_nv_id := v_initial_nv_id;
      END IF;

      PERFORM logistica.materialize_sales_order_preparation_snapshot(p_company_id, p_card_id);

      IF EXISTS (
        WITH expected_lines AS (
          SELECT
            (item.value->>'detailId')::bigint AS detail_id,
            NULLIF(item.value->>'variantId', '')::bigint AS variant_id,
            NULLIF(upper(btrim(item.value->>'sku')), '') AS sku,
            (item.value->>'quantity')::numeric AS quantity,
            NULLIF(btrim(item.value->>'unitNetValue'), '')::numeric AS unit_net_value,
            NULLIF(btrim(item.value->>'lineNetAmount'), '')::numeric AS line_net_amount,
            NULLIF(btrim(item.value->>'lineTaxAmount'), '')::numeric AS line_tax_amount,
            NULLIF(btrim(item.value->>'lineGrossAmount'), '')::numeric AS line_gross_amount
          FROM jsonb_array_elements(v_initial_snapshot->'lines') AS item(value)
        ),
        materialized_lines AS (
          SELECT
            pl.bsale_detail_id AS detail_id,
            pl.bsale_variant_id AS variant_id,
            NULLIF(upper(btrim(pl.sku)), '') AS sku,
            pl.requested_quantity AS quantity,
            NULLIF(btrim(pl.source_snapshot->>'unit_net_value'), '')::numeric AS unit_net_value,
            NULLIF(btrim(pl.source_snapshot->>'line_net_amount'), '')::numeric AS line_net_amount,
            NULLIF(btrim(pl.source_snapshot->>'line_tax_amount'), '')::numeric AS line_tax_amount,
            NULLIF(btrim(pl.source_snapshot->>'line_gross_amount'), '')::numeric AS line_gross_amount
          FROM logistica.sales_order_preparation_lines pl
          WHERE pl.company_id = p_company_id
            AND pl.card_id = p_card_id
            AND pl.retired_at IS NULL
        ),
        diffs AS (
          (SELECT detail_id, variant_id, sku, quantity, unit_net_value, line_net_amount, line_tax_amount, line_gross_amount FROM expected_lines
           EXCEPT ALL
           SELECT detail_id, variant_id, sku, quantity, unit_net_value, line_net_amount, line_tax_amount, line_gross_amount FROM materialized_lines)
          UNION ALL
          (SELECT detail_id, variant_id, sku, quantity, unit_net_value, line_net_amount, line_tax_amount, line_gross_amount FROM materialized_lines
           EXCEPT ALL
           SELECT detail_id, variant_id, sku, quantity, unit_net_value, line_net_amount, line_tax_amount, line_gross_amount FROM expected_lines)
        )
        SELECT 1 FROM diffs
      ) THEN
        RAISE EXCEPTION 'Las líneas materializadas no coinciden comercialmente con la versión comercial vigente verificada en Bsale.';
      END IF;

      SELECT COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'kind', 'KEEP',
            'preparationLineId', pl.id::text,
            'previous', NULL,
            'current', item.value,
            'previousRequestedQuantity', NULL,
            'newRequestedQuantity', pl.requested_quantity,
            'preparedQuantity', pl.prepared_quantity,
            'quantityDelta', 0,
            'incidentIds', '[]'::jsonb,
            'conflict', NULL
          )
          ORDER BY pl.bsale_detail_id
        ),
        '[]'::jsonb
      )
      INTO v_initial_actions
      FROM logistica.sales_order_preparation_lines pl
      JOIN jsonb_array_elements(v_initial_snapshot->'lines') AS item(value)
        ON (item.value->>'detailId')::bigint = pl.bsale_detail_id
      WHERE pl.company_id = p_company_id
        AND pl.card_id = p_card_id
        AND pl.retired_at IS NULL;

      INSERT INTO logistica.sales_order_preparation_commercial_versions (
        company_id,
        card_id,
        sequence_no,
        canonical_bsale_token,
        historical_bsale_nv_id,
        current_bsale_nv_id,
        previous_fingerprint,
        fingerprint,
        version_snapshot,
        applied_actions,
        accepted_by,
        accepted_at
      ) VALUES (
        p_company_id,
        p_card_id,
        1,
        v_card.canonical_bsale_token,
        v_card.bsale_nv_id,
        v_initial_nv_id,
        NULL,
        v_initial_fingerprint,
        v_initial_snapshot,
        v_initial_actions,
        p_user_id,
        now()
      );
    ELSE
      PERFORM logistica.materialize_sales_order_preparation_snapshot(p_company_id, p_card_id);
    END IF;
  ELSIF p_to_status = 'IN_AUDIT' THEN
    PERFORM logistica.materialize_sales_order_preparation_snapshot(p_company_id, p_card_id);

    SELECT * INTO v_card
    FROM logistica.sales_order_preparation_cards
    WHERE id = p_card_id;

    -- 1. Líneas activas: ninguna línea puede estar pendiente ni con diferencias/exclusiones sin reconciliar.
    --    Tras aceptar una reducción parcial comercial (20261104140000), la línea conserva
    --    line_status = 'INCIDENT' pero con requested_quantity = prepared_quantity > 0 e incidencia RESOLVED + MATCHED.
    SELECT
      count(*),
      count(*) FILTER (WHERE pl.line_status = 'PENDING' OR pl.prepared_quantity IS NULL),
      count(*) FILTER (
        WHERE NOT (pl.line_status = 'PENDING' OR pl.prepared_quantity IS NULL)
          AND (
            pl.prepared_quantity <= 0
            OR pl.prepared_quantity <> pl.requested_quantity
            OR COALESCE(pl.excluded_from_dispatch, false) = true
            OR pl.line_status NOT IN ('CONFIRMED', 'INCIDENT')
            OR (
              pl.line_status = 'INCIDENT'
              AND NOT EXISTS (
                SELECT 1
                FROM logistica.sales_order_preparation_incidents ri
                WHERE ri.company_id = p_company_id
                  AND ri.card_id = p_card_id
                  AND ri.preparation_line_id = pl.id
                  AND ri.status = 'RESOLVED'
                  AND ri.verification_status = 'MATCHED'
              )
            )
          )
      )
    INTO v_active_lines, v_pending, v_incident_lines
    FROM logistica.sales_order_preparation_lines pl
    WHERE pl.company_id = p_company_id
      AND pl.card_id = p_card_id
      AND pl.retired_at IS NULL;

    IF v_active_lines = 0 THEN
      RAISE EXCEPTION 'La Nota de Venta no tiene líneas activas confirmadas para enviar a Auditoría.';
    END IF;

    IF v_pending > 0 THEN
      RAISE EXCEPTION 'Faltan % productos por confirmar.', v_pending;
    END IF;

    IF v_incident_lines > 0 THEN
      RAISE EXCEPTION 'Preparación con incidencias. La nota permanecerá En preparación mientras se regularizan las diferencias en Bsale. Puedes continuar preparando los demás productos. Una vez reconciliados todos los cambios y confirmadas las líneas, se habilitará el envío a Auditoría.';
    END IF;

    -- 2. Incidencias comerciales abiertas bloquean el paso a Auditoría.
    SELECT count(*) INTO v_open_incidents
    FROM logistica.sales_order_preparation_incidents
    WHERE company_id = p_company_id
      AND card_id = p_card_id
      AND status = 'OPEN';

    IF v_open_incidents > 0 THEN
      RAISE EXCEPTION 'Preparación con incidencias. La nota permanecerá En preparación mientras se regularizan las diferencias en Bsale. Puedes continuar preparando los demás productos. Una vez reconciliados todos los cambios y confirmadas las líneas, se habilitará el envío a Auditoría.';
    END IF;

    -- 3. Identidad canónica Bsale y solicitudes comerciales pendientes (fail-closed).
    SELECT current_bsale_nv_id, accepted_at
      INTO v_latest_accepted_nv_id, v_latest_accepted_at
    FROM logistica.sales_order_preparation_commercial_versions
    WHERE company_id = p_company_id
      AND card_id = p_card_id
    ORDER BY sequence_no DESC
    LIMIT 1;

    v_known_bsale_nv_id := COALESCE(v_latest_accepted_nv_id, v_card.bsale_nv_id);

    IF NULLIF(btrim(v_card.canonical_bsale_token), '') IS NULL THEN
      RAISE EXCEPTION 'No se pudo verificar la identidad canónica vigente de la Nota de Venta en Bsale. Sincroniza e intenta nuevamente antes de enviar a Auditoría.';
    END IF;

    SELECT current_bsale_id INTO v_canonical_current_nv_id
    FROM integraciones.vw_bsale_sales_order_documents_canonical
    WHERE company_id = p_company_id
      AND canonical_bsale_token = v_card.canonical_bsale_token;

    IF v_canonical_current_nv_id IS NULL THEN
      RAISE EXCEPTION 'No se encontró la identidad canónica vigente de la Nota de Venta en el espejo Bsale. Sincroniza antes de enviar a Auditoría.';
    END IF;

    IF v_card.current_bsale_nv_id IS NOT NULL
       AND v_card.current_bsale_nv_id IS DISTINCT FROM v_canonical_current_nv_id
       AND v_card.current_bsale_nv_id IS DISTINCT FROM v_known_bsale_nv_id THEN
      RAISE EXCEPTION 'La Nota de Venta fue modificada en Bsale y todavía tiene cambios comerciales sin aceptar. Acepta y reconcilia los cambios antes de enviar a Auditoría.';
    END IF;

    SELECT count(*) INTO v_pending_acceptance_requests
    FROM logistica.sales_order_preparation_commercial_acceptance_requests r
    WHERE r.company_id = p_company_id
      AND r.card_id = p_card_id
      AND (v_latest_accepted_at IS NULL OR r.created_at > v_latest_accepted_at)
      AND NOT EXISTS (
        SELECT 1
        FROM logistica.sales_order_preparation_commercial_versions v
        WHERE v.company_id = r.company_id
          AND v.card_id = r.card_id
          AND v.fingerprint = r.expected_fingerprint
      );

    IF v_pending_acceptance_requests > 0 THEN
      RAISE EXCEPTION 'La Nota de Venta fue modificada en Bsale y todavía tiene cambios comerciales sin aceptar. Acepta y reconcilia los cambios antes de enviar a Auditoría.';
    END IF;

    -- 4. Consistencia verificable contra el espejo local vigente de Bsale (fail-closed).
    v_effective_bsale_nv_id := v_canonical_current_nv_id;

    SELECT d.state, true INTO v_bsale_doc_state, v_bsale_doc_found
    FROM integraciones.bsale_documents d
    WHERE d.company_id = p_company_id
      AND d.bsale_id = v_effective_bsale_nv_id
      AND d.document_type_id = 23
      AND d.number::text = v_card.bsale_nv_folio
      AND NULLIF(btrim(d.raw_json ->> 'token'), '') = v_card.canonical_bsale_token
    LIMIT 1;

    IF NOT COALESCE(v_bsale_doc_found, false) THEN
      RAISE EXCEPTION 'No se encontró el documento vigente de la Nota de Venta en el espejo Bsale. Sincroniza antes de enviar a Auditoría.';
    END IF;

    IF v_bsale_doc_state IS DISTINCT FROM 0 THEN
      RAISE EXCEPTION 'La Nota de Venta no está vigente en Bsale y no puede enviarse a Auditoría.';
    END IF;

    SELECT count(*) INTO v_bsale_detail_count
    FROM integraciones.bsale_document_details det
    WHERE det.company_id = p_company_id
      AND det.bsale_document_id = v_effective_bsale_nv_id;

    IF v_bsale_detail_count = 0 THEN
      RAISE EXCEPTION 'La Nota de Venta vigente en Bsale no tiene detalles verificables. Sincroniza antes de enviar a Auditoría.';
    END IF;

    -- Si Bsale recreó la NV con un nuevo ID físico, sólo permitir avanzar
    -- sin aceptación comercial cuando se verifique equivalencia comercial total
    -- (encabezado + totales + multiconjunto exacto de líneas) contra la versión conocida.
    IF v_effective_bsale_nv_id IS DISTINCT FROM v_known_bsale_nv_id THEN
      SELECT
        true,
        (
          known_doc.net_amount IS DISTINCT FROM current_doc.net_amount
          OR known_doc.tax_amount IS DISTINCT FROM current_doc.tax_amount
          OR known_doc.total_amount IS DISTINCT FROM current_doc.total_amount
          OR known_doc.exempt_amount IS DISTINCT FROM current_doc.exempt_amount
          OR known_doc.client_id IS DISTINCT FROM current_doc.client_id
          OR known_doc.office_id IS DISTINCT FROM current_doc.office_id
        )
      INTO v_known_doc_found, v_commercial_header_diff
      FROM integraciones.bsale_documents known_doc
      JOIN integraciones.bsale_documents current_doc
        ON current_doc.company_id = known_doc.company_id
       AND current_doc.bsale_id = v_effective_bsale_nv_id
      WHERE known_doc.company_id = p_company_id
        AND known_doc.bsale_id = v_known_bsale_nv_id
        AND known_doc.document_type_id = 23
        AND known_doc.number::text = v_card.bsale_nv_folio
        AND NULLIF(btrim(known_doc.raw_json ->> 'token'), '') = v_card.canonical_bsale_token
      LIMIT 1;

      IF NOT COALESCE(v_known_doc_found, false) OR COALESCE(v_commercial_header_diff, true) THEN
        RAISE EXCEPTION 'La Nota de Venta fue modificada en Bsale y todavía tiene cambios comerciales sin aceptar. Acepta y reconcilia los cambios antes de enviar a Auditoría.';
      END IF;

      SELECT count(*) INTO v_known_detail_count
      FROM integraciones.bsale_document_details det
      WHERE det.company_id = p_company_id
        AND det.bsale_document_id = v_known_bsale_nv_id;

      IF v_known_detail_count = 0 THEN
        RAISE EXCEPTION 'La Nota de Venta fue modificada en Bsale y todavía tiene cambios comerciales sin aceptar. Acepta y reconcilia los cambios antes de enviar a Auditoría.';
      END IF;

      WITH known_lines AS (
        SELECT
          det.variant_id,
          NULLIF(upper(btrim(det.variant_code)), '') AS sku,
          det.quantity,
          det.net_unit_value,
          det.net_amount,
          det.tax_amount,
          det.total_amount,
          COALESCE(det.net_discount, 0) AS net_discount
        FROM integraciones.bsale_document_details det
        WHERE det.company_id = p_company_id
          AND det.bsale_document_id = v_known_bsale_nv_id
      ),
      current_lines AS (
        SELECT
          det.variant_id,
          NULLIF(upper(btrim(det.variant_code)), '') AS sku,
          det.quantity,
          det.net_unit_value,
          det.net_amount,
          det.tax_amount,
          det.total_amount,
          COALESCE(det.net_discount, 0) AS net_discount
        FROM integraciones.bsale_document_details det
        WHERE det.company_id = p_company_id
          AND det.bsale_document_id = v_effective_bsale_nv_id
      ),
      commercial_diffs AS (
        (SELECT * FROM known_lines EXCEPT ALL SELECT * FROM current_lines)
        UNION ALL
        (SELECT * FROM current_lines EXCEPT ALL SELECT * FROM known_lines)
      )
      SELECT count(*) INTO v_commercial_version_diff_count
      FROM commercial_diffs;

      IF v_commercial_version_diff_count > 0 THEN
        RAISE EXCEPTION 'La Nota de Venta fue modificada en Bsale y todavía tiene cambios comerciales sin aceptar. Acepta y reconcilia los cambios antes de enviar a Auditoría.';
      END IF;
    END IF;

    WITH prepared_keys AS (
      SELECT
        CASE
          WHEN NULLIF(btrim(pl.sku), '') IS NOT NULL THEN 'SKU:' || upper(btrim(pl.sku))
          WHEN pl.bsale_variant_id IS NOT NULL THEN 'VARIANT:' || pl.bsale_variant_id::text
          ELSE 'LINE:' || pl.id::text
        END AS product_key,
        sum(COALESCE(pl.prepared_quantity, 0)) AS qty
      FROM logistica.sales_order_preparation_lines pl
      WHERE pl.company_id = p_company_id
        AND pl.card_id = p_card_id
        AND pl.retired_at IS NULL
      GROUP BY 1
    ),
    bsale_keys AS (
      SELECT
        CASE
          WHEN NULLIF(btrim(det.variant_code), '') IS NOT NULL THEN 'SKU:' || upper(btrim(det.variant_code))
          WHEN det.variant_id IS NOT NULL THEN 'VARIANT:' || det.variant_id::text
          ELSE 'DETAIL:' || det.bsale_id::text
        END AS product_key,
        sum(COALESCE(det.quantity, 0)) AS qty
      FROM integraciones.bsale_document_details det
      WHERE det.company_id = p_company_id
        AND det.bsale_document_id = v_effective_bsale_nv_id
      GROUP BY 1
    )
    SELECT count(*) INTO v_bsale_diff_count
    FROM prepared_keys p
    FULL JOIN bsale_keys b ON b.product_key = p.product_key
    WHERE COALESCE(p.qty, 0) <> COALESCE(b.qty, 0);

    IF v_bsale_diff_count > 0 THEN
      RAISE EXCEPTION 'Preparación con incidencias. La nota permanecerá En preparación mientras se regularizan las diferencias en Bsale. Puedes continuar preparando los demás productos. Una vez reconciliados todos los cambios y confirmadas las líneas, se habilitará el envío a Auditoría.';
    END IF;
  END IF;

  INSERT INTO logistica.sales_order_preparation_movements (
    company_id, card_id, from_status, to_status, moved_by, movement_source,
    observation, metadata
  ) VALUES (
    p_company_id, p_card_id, v_from_status, p_to_status, p_user_id, 'USER',
    p_observation,
    jsonb_build_object(
      'moved_by_name', p_user_name,
      'lock_acquired', p_to_status = 'IN_PREPARATION',
      'lock_released', v_from_status = 'IN_PREPARATION'
        AND p_to_status IN ('IN_AUDIT', 'PENDING_ROUTE_PREP'),
      'interrupted_audit_id', v_interrupted_audit_id
    )
  );

  UPDATE logistica.sales_order_preparation_cards
     SET status = p_to_status,
         assigned_user_id = CASE
           WHEN p_to_status IN ('IN_PREPARATION', 'IN_AUDIT') THEN p_user_id
           ELSE assigned_user_id
         END,
         locked_by_user_id = CASE WHEN p_to_status = 'IN_PREPARATION' THEN p_user_id ELSE NULL END,
         locked_at = CASE WHEN p_to_status = 'IN_PREPARATION' THEN now() ELSE NULL END,
         last_moved_by = p_user_id,
         last_moved_at = now(),
         updated_at = now()
   WHERE id = p_card_id
   RETURNING * INTO v_card;

  SELECT NULLIF(btrim(concat_ws(' ', u.nombre, u.apellido)), '')
    INTO v_assigned_user_name FROM portal.users u WHERE u.id = v_card.assigned_user_id;
  SELECT NULLIF(btrim(concat_ws(' ', u.nombre, u.apellido)), '')
    INTO v_locked_by_user_name FROM portal.users u WHERE u.id = v_card.locked_by_user_id;

  RETURN jsonb_build_object(
    'card_id', p_card_id,
    'from_status', v_from_status,
    'to_status', p_to_status,
    'current_bsale_nv_id', COALESCE(v_card.current_bsale_nv_id, v_card.bsale_nv_id),
    'assigned_user_id', v_card.assigned_user_id,
    'assigned_user_name', v_assigned_user_name,
    'locked_by_user_id', v_card.locked_by_user_id,
    'locked_by_user_name', v_locked_by_user_name,
    'locked_at', v_card.locked_at,
    'interrupted_audit_id', v_interrupted_audit_id
  );
END;
$$;

REVOKE ALL ON FUNCTION logistica.move_sales_order_preparation_card(uuid, uuid, text, text, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.move_sales_order_preparation_card(uuid, uuid, text, text, uuid, text, jsonb) TO service_role;


-- Permitir secuencia A -> B -> A en aceptación comercial de preparación (mismo fingerprint sobre nuevo physicalId):
CREATE OR REPLACE FUNCTION logistica.accept_sales_order_preparation_commercial_changes(
  p_request_id uuid,
  p_company_id uuid,
  p_card_id uuid,
  p_expected_fingerprint text,
  p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = logistica, public
AS $$
DECLARE
  v_request logistica.sales_order_preparation_commercial_acceptance_requests%ROWTYPE;
  v_card logistica.sales_order_preparation_cards%ROWTYPE;
  v_line logistica.sales_order_preparation_lines%ROWTYPE;
  v_current jsonb;
  v_previous jsonb;
  v_action jsonb;
  v_kind text;
  v_line_id uuid;
  v_new_quantity numeric;
  v_prepared numeric;
  v_sequence integer;
  v_version_id uuid;
  v_conflicts integer;
  v_latest_fingerprint text;
  v_action_index integer := 0;
  v_active_action_count integer := 0;
  v_has_conflict boolean := false;
  v_validation_number numeric;
  v_validation_bigint bigint;
BEGIN
  IF p_actor_id IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_ACTOR_REQUIRED';
  END IF;
  IF auth.uid() IS NOT NULL AND auth.uid() IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_ACTOR_MISMATCH';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM portal.users u
     WHERE u.id = p_actor_id
       AND u.is_active = true
       AND u.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_ACTOR_INACTIVE';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM core.companies c
     WHERE c.id = p_company_id
       AND c.is_active = true
  ) OR NOT core.has_company_access(p_actor_id, p_company_id) THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_COMPANY_ACCESS_DENIED';
  END IF;
  IF NOT core.has_permission_for_company(p_actor_id, p_company_id, 'logistica.preparation.manage') THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_PERMISSION_DENIED';
  END IF;

  v_version_id := gen_random_uuid();
  SELECT * INTO v_request
    FROM logistica.sales_order_preparation_commercial_acceptance_requests
   WHERE id = p_request_id
     AND company_id = p_company_id
     AND card_id = p_card_id
   FOR UPDATE;
  IF NOT FOUND OR v_request.expected_fingerprint IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'VERSION_CHANGED');
  END IF;
  IF v_request.requested_by IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_ACTOR_MISMATCH';
  END IF;

  SELECT * INTO v_card
    FROM logistica.sales_order_preparation_cards
   WHERE id = p_card_id AND company_id = p_company_id
   FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'ERROR', 'detail', 'Tarjeta no encontrada.'); END IF;
  IF v_card.status <> 'IN_PREPARATION' THEN
    RETURN jsonb_build_object('status', 'INVALID_STATUS', 'current_status', v_card.status);
  END IF;
  IF v_card.locked_by_user_id IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_LOCK_REQUIRED';
  END IF;
  IF v_card.locked_by_user_id IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_LOCK_OWNER_REQUIRED';
  END IF;
  IF v_card.canonical_bsale_token IS NULL
     OR v_card.canonical_bsale_token <> v_request.version_snapshot->'identity'->>'canonicalToken' THEN
    RETURN jsonb_build_object('status', 'AMBIGUOUS', 'detail', 'La identidad canónica no coincide.');
  END IF;
  IF v_request.verified_current_bsale_nv_id IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint THEN
    RETURN jsonb_build_object('status', 'VERSION_CHANGED');
  END IF;

  IF jsonb_typeof(v_request.plan_snapshot->'conflicts') = 'array' THEN
    SELECT count(*) INTO v_conflicts FROM jsonb_array_elements(v_request.plan_snapshot->'conflicts');
    IF v_conflicts > 0 OR v_request.plan_snapshot->>'status' <> 'READY' THEN
      RETURN jsonb_build_object('status', 'REQUIRES_RESOLUTION');
    END IF;
  ELSE
    RETURN jsonb_build_object('status', 'REQUIRES_RESOLUTION');
  END IF;

  -- La versión comercial aceptada debe contener al menos una línea vigente con
  -- cantidad positiva; nunca se acepta una NV vacía ni líneas con cantidad <= 0.
  IF jsonb_typeof(v_request.version_snapshot->'lines') IS DISTINCT FROM 'array'
     OR jsonb_array_length(v_request.version_snapshot->'lines') = 0
     OR EXISTS (
       SELECT 1
         FROM jsonb_array_elements(v_request.version_snapshot->'lines') AS snap_line(value)
        WHERE jsonb_typeof(snap_line.value) IS DISTINCT FROM 'object'
           OR jsonb_typeof(snap_line.value->'quantity') IS DISTINCT FROM 'number'
           OR (snap_line.value->>'quantity')::numeric <= 0
     ) THEN
    RETURN jsonb_build_object('status', 'REQUIRES_RESOLUTION');
  END IF;

  IF jsonb_typeof(v_request.plan_snapshot->'actions') IS DISTINCT FROM 'array'
     OR jsonb_array_length(v_request.plan_snapshot->'actions') = 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_INVALID_ACTIONS: el plan debe contener acciones.';
  END IF;

  -- Se valida el plan completo antes de tocar líneas. Los códigos coinciden
  -- con PreparationCommercialReconciliationActionKind; no se acepta ningún
  -- valor implícito o desconocido.
  FOR v_action IN SELECT value FROM jsonb_array_elements(v_request.plan_snapshot->'actions') LOOP
    v_action_index := v_action_index + 1;
    IF jsonb_typeof(v_action) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s no es un objeto.', v_action_index);
    END IF;

    v_kind := NULLIF(btrim(v_action->>'kind'), '');
    IF v_kind IS NULL OR v_kind NOT IN ('KEEP', 'ADD', 'REMOVE', 'UPDATE_QUANTITY', 'CONFLICT') THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = format('COMMERCIAL_ACCEPTANCE_UNKNOWN_ACTION: acción %s tiene un código no permitido.', v_action_index);
    END IF;

    IF v_kind IN ('KEEP', 'REMOVE', 'UPDATE_QUANTITY') THEN
      IF jsonb_typeof(v_action->'preparationLineId') IS DISTINCT FROM 'string'
         OR NULLIF(btrim(v_action->>'preparationLineId'), '') IS NULL
         OR (v_action->>'preparationLineId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere preparationLineId válido.', v_action_index);
      END IF;
      BEGIN
        v_line_id := (v_action->>'preparationLineId')::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene preparationLineId inválido.', v_action_index);
      END;
    END IF;

    IF v_kind = 'KEEP' THEN
      v_active_action_count := v_active_action_count + 1;
    ELSIF v_kind = 'ADD' THEN
      IF jsonb_typeof(v_action->'current') IS DISTINCT FROM 'object'
         OR NULLIF(v_action->'current'->>'detailId', '') IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere current.detailId.', v_action_index);
      END IF;
      BEGIN
        v_validation_bigint := (v_action->'current'->>'detailId')::bigint;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene current.detailId inválido.', v_action_index);
      END;
      IF v_validation_bigint < 0 OR v_action->'current'->>'quantity' IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere quantity positiva.', v_action_index);
      END IF;
      BEGIN
        v_validation_number := (v_action->'current'->>'quantity')::numeric;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene quantity inválida.', v_action_index);
      END;
      IF v_validation_number <= 0 THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere quantity positiva.', v_action_index);
      END IF;
      IF NULLIF(v_action->'current'->>'variantId', '') IS NOT NULL THEN
        BEGIN
          v_validation_bigint := (v_action->'current'->>'variantId')::bigint;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene variantId inválido.', v_action_index);
        END;
      END IF;
      v_active_action_count := v_active_action_count + 1;
    ELSIF v_kind = 'REMOVE' THEN
      IF jsonb_typeof(v_action->'previous') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere previous válido.', v_action_index);
      END IF;
      IF v_action ? 'current' AND v_action->'current' IS DISTINCT FROM 'null'::jsonb THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere current ausente o nulo en REMOVE.', v_action_index);
      END IF;
      IF v_action->'previous'->>'quantity' IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere previous.quantity.', v_action_index);
      END IF;
      BEGIN
        v_validation_number := (v_action->'previous'->>'quantity')::numeric;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene previous.quantity inválida.', v_action_index);
      END;
      IF v_validation_number <= 0 THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere previous.quantity positiva.', v_action_index);
      END IF;
      IF v_action ? 'newRequestedQuantity' AND v_action->'newRequestedQuantity' IS DISTINCT FROM 'null'::jsonb THEN
        BEGIN
          v_validation_number := (v_action->>'newRequestedQuantity')::numeric;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene newRequestedQuantity inválida.', v_action_index);
        END;
        IF v_validation_number <> 0 THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere newRequestedQuantity = 0 en REMOVE.', v_action_index);
        END IF;
      END IF;
      IF NULLIF(v_action->'previous'->>'detailId', '') IS NOT NULL THEN
        BEGIN
          v_validation_bigint := (v_action->'previous'->>'detailId')::bigint;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene previous.detailId inválido.', v_action_index);
        END;
      END IF;
      IF NULLIF(v_action->'previous'->>'variantId', '') IS NOT NULL THEN
        BEGIN
          v_validation_bigint := (v_action->'previous'->>'variantId')::bigint;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene previous.variantId inválido.', v_action_index);
        END;
      END IF;
    ELSIF v_kind = 'UPDATE_QUANTITY' THEN
      IF v_action->>'newRequestedQuantity' IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere newRequestedQuantity.', v_action_index);
      END IF;
      BEGIN
        v_validation_number := (v_action->>'newRequestedQuantity')::numeric;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene newRequestedQuantity inválida.', v_action_index);
      END;
      IF v_validation_number <= 0 OR jsonb_typeof(v_action->'current') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s requiere current y cantidad positiva.', v_action_index);
      END IF;
      IF NULLIF(v_action->'current'->>'detailId', '') IS NOT NULL THEN
        BEGIN
          v_validation_bigint := (v_action->'current'->>'detailId')::bigint;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene current.detailId inválido.', v_action_index);
        END;
      END IF;
      IF NULLIF(v_action->'current'->>'variantId', '') IS NOT NULL THEN
        BEGIN
          v_validation_bigint := (v_action->'current'->>'variantId')::bigint;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene variantId inválido.', v_action_index);
        END;
      END IF;
      v_active_action_count := v_active_action_count + 1;
    ELSIF v_kind = 'CONFLICT' THEN
      IF jsonb_typeof(v_action->'conflict') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format('COMMERCIAL_ACCEPTANCE_INVALID_ACTION: acción %s tiene conflicto incompleto.', v_action_index);
      END IF;
      v_has_conflict := true;
    END IF;
  END LOOP;

  IF v_has_conflict OR v_active_action_count = 0 THEN
    RETURN jsonb_build_object('status', 'REQUIRES_RESOLUTION');
  END IF;

  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(v_request.plan_snapshot->'actions') AS act(value)
     WHERE act.value->>'kind' IN ('KEEP', 'REMOVE', 'UPDATE_QUANTITY')
     GROUP BY act.value->>'preparationLineId'
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_INVALID_ACTION: el plan referencia más de una vez la misma línea.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM logistica.sales_order_preparation_commercial_versions
     WHERE company_id = p_company_id AND card_id = p_card_id
       AND current_bsale_nv_id = (v_request.version_snapshot->>'physicalId')::bigint
  ) THEN
    RETURN jsonb_build_object('status', 'ALREADY_ACCEPTED');
  END IF;

  SELECT fingerprint INTO v_latest_fingerprint
    FROM logistica.sales_order_preparation_commercial_versions
   WHERE company_id = p_company_id AND card_id = p_card_id
   ORDER BY sequence_no DESC
   LIMIT 1;
  IF v_latest_fingerprint IS NOT DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'ALREADY_ACCEPTED');
  END IF;
  IF v_latest_fingerprint IS NOT NULL
     AND v_request.previous_fingerprint IS DISTINCT FROM v_latest_fingerprint THEN
    RETURN jsonb_build_object('status', 'VERSION_CHANGED');
  END IF;

  -- El bloqueo de la tarjeta ocurre antes de estas filas. Así, la RPC de
  -- movimiento no puede intercalarse entre la validación y la escritura.
  PERFORM 1 FROM logistica.sales_order_preparation_lines
   WHERE company_id = p_company_id AND card_id = p_card_id AND retired_at IS NULL
   FOR UPDATE;

  IF EXISTS (SELECT 1 FROM logistica.sales_order_audits WHERE company_id = p_company_id AND card_id = p_card_id)
     OR EXISTS (SELECT 1 FROM logistica.sales_order_audit_lines WHERE company_id = p_company_id AND card_id = p_card_id)
     OR EXISTS (SELECT 1 FROM logistica.sales_order_audit_incidents WHERE company_id = p_company_id AND card_id = p_card_id) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la línea tiene evidencia de Auditoría.';
  END IF;

  FOR v_action IN SELECT value FROM jsonb_array_elements(v_request.plan_snapshot->'actions') LOOP
    v_kind := v_action->>'kind';
    v_line_id := NULLIF(v_action->>'preparationLineId', '')::uuid;
    IF v_kind = 'CONFLICT' THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: el plan contiene un conflicto.';
    ELSIF v_kind = 'KEEP' THEN
      IF NOT EXISTS (
        SELECT 1 FROM logistica.sales_order_preparation_lines
         WHERE id = v_line_id
           AND company_id = p_company_id
           AND card_id = p_card_id
           AND retired_at IS NULL
      ) THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'COMMERCIAL_ACCEPTANCE_CONCURRENT_MODIFICATION: la línea KEEP ya no está activa.';
      END IF;
      CONTINUE;
    ELSIF v_kind = 'ADD' THEN
      v_current := v_action->'current';
      IF v_current IS NULL OR (v_current->>'detailId') IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'COMMERCIAL_ACCEPTANCE_INVALID_ACTION: ADD sin current.detailId.';
      END IF;
      IF NULLIF(v_current->>'variantId', '') IS NULL AND NULLIF(btrim(v_current->>'sku'), '') IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: ADD requiere variante o SKU identificable.';
      END IF;
      IF EXISTS (
        SELECT 1 FROM logistica.sales_order_preparation_lines
         WHERE company_id = p_company_id AND card_id = p_card_id
            AND bsale_detail_id = (v_current->>'detailId')::bigint
      ) THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'COMMERCIAL_ACCEPTANCE_CONCURRENT_MODIFICATION: la línea ADD ya existe.';
      END IF;
      INSERT INTO logistica.sales_order_preparation_lines (
        company_id, card_id, bsale_nv_id, bsale_detail_id, bsale_variant_id,
        sku, product_name, requested_quantity, line_status, source_snapshot
      ) VALUES (
        p_company_id, p_card_id, (v_request.version_snapshot->>'physicalId')::bigint,
        (v_current->>'detailId')::bigint, NULLIF(v_current->>'variantId', '')::bigint,
        NULLIF(v_current->>'sku', ''), COALESCE(NULLIF(v_current->>'productName', ''), 'Producto sin descripción'),
        (v_current->>'quantity')::numeric, 'PENDING', v_current
      );
    ELSIF v_kind IN ('UPDATE_QUANTITY', 'REMOVE') THEN
      SELECT * INTO v_line FROM logistica.sales_order_preparation_lines
       WHERE id = v_line_id AND company_id = p_company_id AND card_id = p_card_id
        FOR UPDATE;
      IF NOT FOUND OR v_line.retired_at IS NOT NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'COMMERCIAL_ACCEPTANCE_CONCURRENT_MODIFICATION: la línea ya no está activa.';
      END IF;
      IF EXISTS (SELECT 1 FROM logistica.sales_order_audit_lines WHERE preparation_line_id = v_line.id)
         OR EXISTS (SELECT 1 FROM logistica.sales_order_audit_incidents WHERE preparation_line_id = v_line.id)
         OR EXISTS (SELECT 1 FROM logistica.sales_order_audits WHERE company_id = p_company_id AND card_id = p_card_id) THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la línea tiene evidencia de Auditoría.';
      END IF;
      IF v_kind = 'REMOVE' THEN
        v_previous := v_action->'previous';
        IF jsonb_typeof(v_previous) IS DISTINCT FROM 'object'
           OR (v_action ? 'current' AND v_action->'current' IS DISTINCT FROM 'null'::jsonb)
           OR (v_action ? 'newRequestedQuantity' AND v_action->'newRequestedQuantity' IS DISTINCT FROM 'null'::jsonb AND (v_action->>'newRequestedQuantity')::numeric IS DISTINCT FROM 0) THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'COMMERCIAL_ACCEPTANCE_INVALID_ACTION: REMOVE requiere previous válido y current nulo.';
        END IF;
        IF (NULLIF(v_previous->>'variantId', '') IS NULL AND NULLIF(btrim(v_previous->>'sku'), '') IS NULL)
           OR NULLIF(v_previous->>'variantId', '')::bigint IS DISTINCT FROM v_line.bsale_variant_id
           OR NULLIF(upper(btrim(v_previous->>'sku')), '') IS DISTINCT FROM NULLIF(upper(btrim(v_line.sku)), '')
           OR NULLIF(v_previous->>'quantity', '') IS NULL
           OR (v_previous->>'quantity')::numeric IS DISTINCT FROM v_line.requested_quantity THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la identidad canónica del producto eliminado no coincide con la línea operativa.';
        END IF;
        IF EXISTS (
          SELECT 1
            FROM jsonb_array_elements(v_request.version_snapshot->'lines') AS snap_line(value)
           WHERE (
             NULLIF(snap_line.value->>'detailId', '') IS NOT NULL
             AND (snap_line.value->>'detailId')::bigint = v_line.bsale_detail_id
           )
           OR (
             v_line.bsale_variant_id IS NOT NULL
             AND NULLIF(snap_line.value->>'variantId', '') IS NOT NULL
             AND (snap_line.value->>'variantId')::bigint = v_line.bsale_variant_id
           )
           OR (
             NULLIF(upper(btrim(v_line.sku)), '') IS NOT NULL
             AND NULLIF(upper(btrim(snap_line.value->>'sku')), '') IS NOT NULL
             AND NULLIF(upper(btrim(snap_line.value->>'sku')), '') = NULLIF(upper(btrim(v_line.sku)), '')
           )
        ) THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: el producto eliminado aún figura en la versión comercial.';
        END IF;

        IF v_line.line_status = 'INCIDENT'
           OR v_line.excluded_from_dispatch
           OR EXISTS (SELECT 1 FROM logistica.sales_order_preparation_incidents WHERE preparation_line_id = v_line.id) THEN
          IF v_line.line_status <> 'INCIDENT'
             OR NOT v_line.excluded_from_dispatch
             OR v_line.prepared_quantity IS NULL
             OR v_line.prepared_quantity <> 0
             OR v_line.requested_quantity <= 0
             OR v_line.confirmed_by IS NULL
             OR v_line.confirmed_at IS NULL
             OR EXISTS (
               SELECT 1
                 FROM logistica.sales_order_preparation_incidents i
                WHERE i.preparation_line_id = v_line.id
                  AND (
                    i.company_id IS DISTINCT FROM p_company_id
                    OR i.card_id IS DISTINCT FROM p_card_id
                    OR i.status NOT IN ('RESOLVED', 'SUPERSEDED')
                  )
             )
             OR NOT EXISTS (
               SELECT 1
                 FROM logistica.sales_order_preparation_incidents i
                WHERE i.preparation_line_id = v_line.id
                  AND i.company_id = p_company_id
                  AND i.card_id = p_card_id
                  AND i.status = 'RESOLVED'
             )
             OR EXISTS (
               SELECT 1
                 FROM logistica.sales_order_preparation_incidents i
                WHERE i.preparation_line_id = v_line.id
                  AND i.status = 'RESOLVED'
                  AND (
                    i.company_id IS DISTINCT FROM p_company_id
                    OR i.card_id IS DISTINCT FROM p_card_id
                    OR i.incident_type IS DISTINCT FROM 'LINE_EXCLUDED'
                    OR i.required_bsale_action IS DISTINCT FROM 'REMOVE_LINE'
                    OR i.verification_status IS DISTINCT FROM 'MATCHED'
                    OR i.requested_quantity IS DISTINCT FROM v_line.requested_quantity
                    OR i.prepared_quantity IS DISTINCT FROM 0
                    OR i.expected_bsale_quantity IS DISTINCT FROM 0
                    OR i.bsale_observed_quantity IS DISTINCT FROM 0
                    OR (i.bsale_variant_id IS NULL AND NULLIF(btrim(i.sku), '') IS NULL)
                    OR i.bsale_variant_id IS DISTINCT FROM v_line.bsale_variant_id
                    OR NULLIF(upper(btrim(i.sku)), '') IS DISTINCT FROM NULLIF(upper(btrim(v_line.sku)), '')
                    OR i.bsale_observed_snapshot IS NULL
                    OR jsonb_typeof(i.bsale_observed_snapshot) IS DISTINCT FROM 'object'
                    OR jsonb_typeof(i.bsale_observed_snapshot->'verification_basis') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'verification_basis') IS DISTINCT FROM 'FULL_CARD_AND_INCIDENT_ACTION_WITH_PHYSICAL_LINE'
                    OR (
                      i.bsale_observed_snapshot ? 'verification_error'
                      AND i.bsale_observed_snapshot->'verification_error' IS DISTINCT FROM 'null'::jsonb
                      AND i.bsale_observed_snapshot->'verification_error' IS DISTINCT FROM '""'::jsonb
                    )
                    OR jsonb_typeof(i.bsale_observed_snapshot->'document_state') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'document_state') !~ '^[0-9]+$'
                    OR (i.bsale_observed_snapshot->>'document_state')::integer IS DISTINCT FROM 0
                    OR i.bsale_observed_snapshot->'canonical_identity_matched' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'sync_proven' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'line_link_valid' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'full_card_matched' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'incident_action_matched' IS DISTINCT FROM 'true'::jsonb
                    OR jsonb_typeof(i.bsale_observed_snapshot->'required_bsale_action') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'required_bsale_action') IS DISTINCT FROM 'REMOVE_LINE'
                    OR jsonb_typeof(i.bsale_observed_snapshot->'preparation_line_id') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'preparation_line_id') IS DISTINCT FROM v_line.id::text
                    OR jsonb_typeof(i.bsale_observed_snapshot->'matched_preparation_line_id') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'matched_preparation_line_id') IS DISTINCT FROM v_line.id::text
                    OR jsonb_typeof(i.bsale_observed_snapshot->'expected_bsale_quantity') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'expected_bsale_quantity')::numeric IS DISTINCT FROM 0
                    OR jsonb_typeof(i.bsale_observed_snapshot->'bsale_observed_quantity') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'bsale_observed_quantity')::numeric IS DISTINCT FROM 0
                    OR jsonb_typeof(i.bsale_observed_snapshot->'physically_prepared_quantity') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'physically_prepared_quantity')::numeric IS DISTINCT FROM 0
                    OR jsonb_typeof(i.bsale_observed_snapshot->'document_id') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'document_id') !~ '^[0-9]+$'
                    OR (i.bsale_observed_snapshot->>'document_id')::bigint <= 0
                    OR (i.bsale_observed_snapshot->>'document_id')::bigint IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint
                    OR jsonb_typeof(i.bsale_observed_snapshot->'current_nv_id') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'current_nv_id') !~ '^[0-9]+$'
                    OR (i.bsale_observed_snapshot->>'current_nv_id')::bigint <= 0
                    OR (i.bsale_observed_snapshot->>'current_nv_id')::bigint IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint
                    OR EXISTS (
                      SELECT 1
                        FROM unnest(ARRAY['physical_id', 'physicalId', 'documentId', 'currentNvId', 'nv_id', 'nvId']) AS extra_key(k)
                       WHERE i.bsale_observed_snapshot ? extra_key.k
                         AND (
                           jsonb_typeof(i.bsale_observed_snapshot->extra_key.k) IS DISTINCT FROM 'number'
                           OR (i.bsale_observed_snapshot->>extra_key.k) !~ '^[0-9]+$'
                           OR (i.bsale_observed_snapshot->>extra_key.k)::bigint <= 0
                           OR (i.bsale_observed_snapshot->>extra_key.k)::bigint IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint
                         )
                    )
                  )
             ) THEN
            RAISE EXCEPTION USING
              ERRCODE = 'P0001',
              MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la línea excluida o con incidencia no cumple el contrato de eliminación comercial.';
          END IF;
        ELSE
          IF v_line.line_status <> 'PENDING'
             OR v_line.prepared_quantity IS NOT NULL
             OR v_line.excluded_from_dispatch
             OR v_line.confirmed_by IS NOT NULL
             OR v_line.confirmed_at IS NOT NULL THEN
            RAISE EXCEPTION USING
              ERRCODE = 'P0001',
              MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: REMOVE descartaría trabajo operativo.';
          END IF;
        END IF;

        UPDATE logistica.sales_order_preparation_lines
           SET retired_at = now(), retired_by = p_actor_id,
               retirement_acceptance_id = v_version_id, updated_at = now()
         WHERE id = v_line.id;
      ELSE
        v_new_quantity := (v_action->>'newRequestedQuantity')::numeric;
        v_prepared := COALESCE(v_line.prepared_quantity, 0);
        v_current := v_action->'current';
        IF v_line.excluded_from_dispatch THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la línea está excluida del despacho.';
        END IF;
        IF v_new_quantity IS NULL
           OR v_new_quantity <= 0
           OR v_current IS NULL
           OR (v_current->>'quantity') IS NULL
           OR v_new_quantity IS DISTINCT FROM (v_current->>'quantity')::numeric
           OR v_new_quantity < v_prepared THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: UPDATE_QUANTITY es incompatible con lo preparado.';
        END IF;
        IF (NULLIF(v_current->>'variantId', '') IS NULL AND NULLIF(btrim(v_current->>'sku'), '') IS NULL)
           OR NULLIF(v_current->>'variantId', '')::bigint IS DISTINCT FROM v_line.bsale_variant_id
           OR NULLIF(upper(btrim(v_current->>'sku')), '') IS DISTINCT FROM NULLIF(upper(btrim(v_line.sku)), '') THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la identidad canónica del producto no coincide con la línea operativa.';
        END IF;
        IF v_line.line_status = 'INCIDENT'
           OR EXISTS (SELECT 1 FROM logistica.sales_order_preparation_incidents WHERE preparation_line_id = v_line.id) THEN
          IF v_line.line_status <> 'INCIDENT'
             OR v_line.prepared_quantity IS NULL
             OR v_line.prepared_quantity <= 0
             OR v_line.requested_quantity <= v_line.prepared_quantity
             OR v_new_quantity <> v_line.prepared_quantity
             OR EXISTS (
               SELECT 1
                 FROM logistica.sales_order_preparation_incidents i
                WHERE i.preparation_line_id = v_line.id
                  AND (
                    i.company_id IS DISTINCT FROM p_company_id
                    OR i.card_id IS DISTINCT FROM p_card_id
                    OR i.status NOT IN ('RESOLVED', 'SUPERSEDED')
                  )
             )
             OR NOT EXISTS (
               SELECT 1
                 FROM logistica.sales_order_preparation_incidents i
                WHERE i.preparation_line_id = v_line.id
                  AND i.company_id = p_company_id
                  AND i.card_id = p_card_id
                  AND i.status = 'RESOLVED'
             )
             OR EXISTS (
               SELECT 1
                 FROM logistica.sales_order_preparation_incidents i
                WHERE i.preparation_line_id = v_line.id
                  AND i.status = 'RESOLVED'
                  AND (
                    i.company_id IS DISTINCT FROM p_company_id
                    OR i.card_id IS DISTINCT FROM p_card_id
                    OR i.incident_type IS DISTINCT FROM 'QUANTITY_REDUCTION'
                    OR i.required_bsale_action IS DISTINCT FROM 'SET_QUANTITY'
                    OR i.verification_status IS DISTINCT FROM 'MATCHED'
                    OR i.requested_quantity IS DISTINCT FROM v_line.requested_quantity
                    OR i.prepared_quantity IS DISTINCT FROM v_line.prepared_quantity
                    OR i.expected_bsale_quantity IS DISTINCT FROM v_new_quantity
                    OR i.bsale_observed_quantity IS DISTINCT FROM v_new_quantity
                    OR (i.bsale_variant_id IS NULL AND NULLIF(btrim(i.sku), '') IS NULL)
                    OR i.bsale_variant_id IS DISTINCT FROM v_line.bsale_variant_id
                    OR NULLIF(upper(btrim(i.sku)), '') IS DISTINCT FROM NULLIF(upper(btrim(v_line.sku)), '')
                    OR i.bsale_observed_snapshot IS NULL
                    OR jsonb_typeof(i.bsale_observed_snapshot) IS DISTINCT FROM 'object'
                    OR jsonb_typeof(i.bsale_observed_snapshot->'verification_basis') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'verification_basis') IS DISTINCT FROM 'FULL_CARD_AND_INCIDENT_ACTION_WITH_PHYSICAL_LINE'
                    OR (
                      i.bsale_observed_snapshot ? 'verification_error'
                      AND i.bsale_observed_snapshot->'verification_error' IS DISTINCT FROM 'null'::jsonb
                      AND i.bsale_observed_snapshot->'verification_error' IS DISTINCT FROM '""'::jsonb
                    )
                    OR jsonb_typeof(i.bsale_observed_snapshot->'document_state') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'document_state') !~ '^[0-9]+$'
                    OR (i.bsale_observed_snapshot->>'document_state')::integer IS DISTINCT FROM 0
                    OR i.bsale_observed_snapshot->'canonical_identity_matched' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'sync_proven' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'line_link_valid' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'full_card_matched' IS DISTINCT FROM 'true'::jsonb
                    OR i.bsale_observed_snapshot->'incident_action_matched' IS DISTINCT FROM 'true'::jsonb
                    OR jsonb_typeof(i.bsale_observed_snapshot->'required_bsale_action') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'required_bsale_action') IS DISTINCT FROM 'SET_QUANTITY'
                    OR jsonb_typeof(i.bsale_observed_snapshot->'preparation_line_id') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'preparation_line_id') IS DISTINCT FROM v_line.id::text
                    OR jsonb_typeof(i.bsale_observed_snapshot->'matched_preparation_line_id') IS DISTINCT FROM 'string'
                    OR (i.bsale_observed_snapshot->>'matched_preparation_line_id') IS DISTINCT FROM v_line.id::text
                    OR jsonb_typeof(i.bsale_observed_snapshot->'expected_bsale_quantity') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'expected_bsale_quantity')::numeric IS DISTINCT FROM v_new_quantity
                    OR jsonb_typeof(i.bsale_observed_snapshot->'bsale_observed_quantity') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'bsale_observed_quantity')::numeric IS DISTINCT FROM v_new_quantity
                    OR jsonb_typeof(i.bsale_observed_snapshot->'physically_prepared_quantity') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'physically_prepared_quantity')::numeric IS DISTINCT FROM v_line.prepared_quantity
                    OR jsonb_typeof(i.bsale_observed_snapshot->'document_id') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'document_id') !~ '^[0-9]+$'
                    OR (i.bsale_observed_snapshot->>'document_id')::bigint <= 0
                    OR (i.bsale_observed_snapshot->>'document_id')::bigint IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint
                    OR jsonb_typeof(i.bsale_observed_snapshot->'current_nv_id') IS DISTINCT FROM 'number'
                    OR (i.bsale_observed_snapshot->>'current_nv_id') !~ '^[0-9]+$'
                    OR (i.bsale_observed_snapshot->>'current_nv_id')::bigint <= 0
                    OR (i.bsale_observed_snapshot->>'current_nv_id')::bigint IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint
                    OR EXISTS (
                      SELECT 1
                        FROM unnest(ARRAY['physical_id', 'physicalId', 'documentId', 'currentNvId', 'nv_id', 'nvId']) AS extra_key(k)
                       WHERE i.bsale_observed_snapshot ? extra_key.k
                         AND (
                           jsonb_typeof(i.bsale_observed_snapshot->extra_key.k) IS DISTINCT FROM 'number'
                           OR (i.bsale_observed_snapshot->>extra_key.k) !~ '^[0-9]+$'
                           OR (i.bsale_observed_snapshot->>extra_key.k)::bigint <= 0
                           OR (i.bsale_observed_snapshot->>extra_key.k)::bigint IS DISTINCT FROM (v_request.version_snapshot->>'physicalId')::bigint
                         )
                    )
                  )
             ) THEN
            RAISE EXCEPTION USING
              ERRCODE = 'P0001',
              MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la línea tiene una incidencia operativa.';
          END IF;
        END IF;
        UPDATE logistica.sales_order_preparation_lines
           SET requested_quantity = v_new_quantity,
               bsale_nv_id = (v_request.version_snapshot->>'physicalId')::bigint,
               bsale_detail_id = COALESCE(NULLIF(v_current->>'detailId', '')::bigint, bsale_detail_id),
               bsale_variant_id = NULLIF(v_current->>'variantId', '')::bigint,
               sku = NULLIF(v_current->>'sku', ''),
               product_name = COALESCE(NULLIF(v_current->>'productName', ''), product_name),
               source_snapshot = v_current,
               updated_at = now()
         WHERE id = v_line.id;
      END IF;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
      FROM logistica.sales_order_preparation_lines
     WHERE company_id = p_company_id
       AND card_id = p_card_id
       AND retired_at IS NULL
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: la aceptación dejaría el pedido sin líneas activas.';
  END IF;

  IF EXISTS (
    WITH accepted_lines AS (
      SELECT
        NULLIF(value->>'variantId', '')::bigint AS variant_id,
        NULLIF(upper(btrim(value->>'sku')), '') AS sku,
        (value->>'quantity')::numeric AS quantity
      FROM jsonb_array_elements(v_request.version_snapshot->'lines') AS item(value)
    ), active_lines AS (
      SELECT
        bsale_variant_id AS variant_id,
        NULLIF(upper(btrim(sku)), '') AS sku,
        requested_quantity AS quantity
      FROM logistica.sales_order_preparation_lines
      WHERE company_id = p_company_id
        AND card_id = p_card_id
        AND retired_at IS NULL
    ), differences AS (
      (SELECT variant_id, sku, quantity FROM accepted_lines
       EXCEPT ALL
       SELECT variant_id, sku, quantity FROM active_lines)
      UNION ALL
      (SELECT variant_id, sku, quantity FROM active_lines
       EXCEPT ALL
       SELECT variant_id, sku, quantity FROM accepted_lines)
    )
    SELECT 1 FROM differences
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'COMMERCIAL_ACCEPTANCE_REQUIRES_RESOLUTION: las líneas activas no corresponden comercialmente a la versión aceptada.';
  END IF;

  SELECT COALESCE(max(sequence_no), 0) + 1 INTO v_sequence
    FROM logistica.sales_order_preparation_commercial_versions
   WHERE company_id = p_company_id AND card_id = p_card_id;
  INSERT INTO logistica.sales_order_preparation_commercial_versions (
    id, company_id, card_id, sequence_no, canonical_bsale_token,
    historical_bsale_nv_id, current_bsale_nv_id, previous_fingerprint,
    fingerprint, version_snapshot, applied_actions, accepted_by
  ) VALUES (
    v_version_id, p_company_id, p_card_id, v_sequence, v_card.canonical_bsale_token,
    v_card.bsale_nv_id, (v_request.version_snapshot->>'physicalId')::bigint,
    v_request.previous_fingerprint, p_expected_fingerprint,
    v_request.version_snapshot, v_request.plan_snapshot->'actions', p_actor_id
  );

  UPDATE logistica.sales_order_preparation_cards
     SET current_bsale_nv_id = (v_request.version_snapshot->>'physicalId')::bigint,
         updated_at = now()
   WHERE id = p_card_id;

  RETURN jsonb_build_object('status', 'ACCEPTED', 'version_id', v_version_id,
                            'fingerprint', p_expected_fingerprint);
END;
$$;

REVOKE ALL ON FUNCTION logistica.accept_sales_order_preparation_commercial_changes(uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION logistica.accept_sales_order_preparation_commercial_changes(uuid, uuid, uuid, text, uuid) TO service_role;

COMMIT;
