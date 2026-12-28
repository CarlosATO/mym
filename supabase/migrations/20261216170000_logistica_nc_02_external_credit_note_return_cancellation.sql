-- LOG-NC-02: Detección de anulaciones externas en Bsale mediante devolución física total
-- cuando no existe referencia documental en integraciones.bsale_document_references.
-- Preserva el comportamiento vigente para referencias documentales y mantiene intactos
-- la firma, los consumidores (Preparación de Pedidos y Guías de Rutas) y los datos.
BEGIN;

CREATE OR REPLACE FUNCTION logistica.invoice_fully_cancelled_by_credit_note(
  p_company_id uuid,
  p_invoice_id bigint
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT (
    -- Rama 1: Anulación total demostrada por referencia documental explícita (comportamiento vigente).
    EXISTS (
      SELECT 1
      FROM integraciones.bsale_documents invoice
      JOIN integraciones.bsale_document_references ref
        ON ref.company_id = invoice.company_id
       AND (ref.referenced_document_id = invoice.bsale_id
            OR (ref.referenced_document_id IS NULL
                AND btrim(ref.referenced_document_number) = invoice.number::text))
      JOIN integraciones.bsale_documents note
        ON note.company_id = ref.company_id
       AND note.bsale_id = ref.bsale_document_id
       AND note.document_type_id = 2
       AND note.state = 0
       AND coalesce(note.raw_json->>'cancellationStatus', '0') = '0'
      WHERE invoice.company_id = p_company_id
        AND invoice.bsale_id = p_invoice_id
        AND invoice.document_type_id = 5
        AND invoice.number IS NOT NULL
        AND invoice.total_amount > 0
        AND note.total_amount = invoice.total_amount
        AND (ref.reference_code IS NULL OR btrim(ref.reference_code) = '1')
        AND (ref.referenced_document_type_id IS NULL OR ref.referenced_document_type_id IN (5, 33))
        AND (ref.referenced_document_type IS NULL OR btrim(ref.referenced_document_type) IN ('5', '33'))
        AND (ref.referenced_document_number IS NULL OR btrim(ref.referenced_document_number) = invoice.number::text)
        -- Un folio duplicado o varias referencias hacen incierta la asociación.
        AND 1 = (
          SELECT count(*)
          FROM integraciones.bsale_documents other
          WHERE other.company_id = invoice.company_id
            AND other.document_type_id = 5
            AND other.number = invoice.number
        )
        AND 1 = (
          SELECT count(*)
          FROM integraciones.bsale_document_references other_ref
          WHERE other_ref.company_id = note.company_id
            AND other_ref.bsale_document_id = note.bsale_id
        )
        AND EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_details line
          WHERE line.company_id = invoice.company_id
            AND line.bsale_document_id = invoice.bsale_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_details line
          WHERE line.company_id = invoice.company_id
            AND line.bsale_document_id IN (invoice.bsale_id, note.bsale_id)
            AND (line.variant_id IS NULL OR line.quantity IS NULL OR line.quantity <= 0
                 OR line.net_amount IS NULL OR line.total_amount IS NULL)
        )
        -- Comparación multiconjunto: también detecta líneas repetidas o faltantes.
        AND NOT EXISTS (
          (SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = invoice.company_id AND bsale_document_id = invoice.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount
           EXCEPT
           SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = note.company_id AND bsale_document_id = note.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount)
          UNION ALL
          (SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = note.company_id AND bsale_document_id = note.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount
           EXCEPT
           SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = invoice.company_id AND bsale_document_id = invoice.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount)
        )
    )
    OR
    -- Rama 2: Evidencia alternativa por devolución física total cuando no existe referencia documental.
    EXISTS (
      SELECT 1
      FROM integraciones.bsale_documents invoice
      JOIN integraciones.bsale_credit_note_returns ret
        ON ret.company_id = invoice.company_id
       AND ret.referenced_document_id = invoice.bsale_id
      JOIN integraciones.bsale_documents note
        ON note.company_id = ret.company_id
       AND note.bsale_id = ret.bsale_credit_note_id
       AND note.document_type_id = 2
       AND note.state = 0
       AND coalesce(note.raw_json->>'cancellationStatus', '0') = '0'
      WHERE invoice.company_id = p_company_id
        AND invoice.bsale_id = p_invoice_id
        AND invoice.document_type_id = 5
        AND invoice.number IS NOT NULL
        AND invoice.total_amount > 0
        AND note.total_amount = invoice.total_amount
        AND ret.amount IS NOT NULL
        AND ret.amount = invoice.total_amount
        AND coalesce(ret.price_adjustment, false) = false
        AND coalesce(ret.edit_texts, false) = false
        -- Sin referencia documental en la NC ni referencias documentales activas contradictorias sobre la factura.
        AND NOT EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_references note_ref
          WHERE note_ref.company_id = note.company_id
            AND note_ref.bsale_document_id = note.bsale_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_references conflict_ref
          JOIN integraciones.bsale_documents conflict_note
            ON conflict_note.company_id = conflict_ref.company_id
           AND conflict_note.bsale_id = conflict_ref.bsale_document_id
           AND conflict_note.document_type_id = 2
           AND conflict_note.state = 0
           AND coalesce(conflict_note.raw_json->>'cancellationStatus', '0') = '0'
          WHERE conflict_ref.company_id = invoice.company_id
            AND (
              conflict_ref.referenced_document_id = invoice.bsale_id
              OR (
                conflict_ref.referenced_document_id IS NULL
                AND btrim(conflict_ref.referenced_document_number) = invoice.number::text
              )
            )
        )
        -- Folio único de factura y vinculación 1:1 inequívoca de la devolución con la NC y la factura.
        AND 1 = (
          SELECT count(*)
          FROM integraciones.bsale_documents other
          WHERE other.company_id = invoice.company_id
            AND other.document_type_id = 5
            AND other.number = invoice.number
        )
        AND 1 = (
          SELECT count(*)
          FROM integraciones.bsale_credit_note_returns r_nc
          WHERE r_nc.company_id = note.company_id
            AND r_nc.bsale_credit_note_id = note.bsale_id
        )
        AND 1 = (
          SELECT count(*)
          FROM integraciones.bsale_credit_note_returns r_inv
          WHERE r_inv.company_id = invoice.company_id
            AND r_inv.referenced_document_id = invoice.bsale_id
        )
        -- Detalles válidos de factura y NC, y coincidencia exacta de productos, cantidades y montos entre factura y NC.
        AND EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_details line
          WHERE line.company_id = invoice.company_id
            AND line.bsale_document_id = invoice.bsale_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_details line
          WHERE line.company_id = invoice.company_id
            AND line.bsale_document_id IN (invoice.bsale_id, note.bsale_id)
            AND (line.variant_id IS NULL OR line.quantity IS NULL OR line.quantity <= 0
                 OR line.net_amount IS NULL OR line.total_amount IS NULL)
        )
        AND NOT EXISTS (
          (SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = invoice.company_id AND bsale_document_id = invoice.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount
           EXCEPT
           SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = note.company_id AND bsale_document_id = note.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount)
          UNION ALL
          (SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = note.company_id AND bsale_document_id = note.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount
           EXCEPT
           SELECT variant_id, quantity, net_amount, total_amount, count(*)
           FROM integraciones.bsale_document_details
           WHERE company_id = invoice.company_id AND bsale_document_id = invoice.bsale_id
           GROUP BY variant_id, quantity, net_amount, total_amount)
        )
        -- Devolución física total: debe existir detalle de retorno, sin líneas ajenas/parciales/contradictorias,
        -- y cubriendo exactamente el 100% de cada línea de la factura.
        AND EXISTS (
          SELECT 1
          FROM integraciones.bsale_credit_note_return_details rd
          WHERE rd.company_id = ret.company_id
            AND rd.bsale_return_id = ret.bsale_return_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM integraciones.bsale_credit_note_return_details rd
          WHERE rd.company_id = ret.company_id
            AND rd.bsale_return_id = ret.bsale_return_id
            AND (
              rd.bsale_document_detail_id IS NULL
              OR rd.quantity IS NULL
              OR rd.quantity <= 0
              OR rd.quantity_dev_stock IS NULL
              OR rd.quantity_dev_stock <= 0
              OR rd.quantity_dev_stock <> rd.quantity
              OR NOT EXISTS (
                SELECT 1
                FROM integraciones.bsale_document_details inv_d
                WHERE inv_d.company_id = invoice.company_id
                  AND inv_d.bsale_document_id = invoice.bsale_id
                  AND inv_d.bsale_id = rd.bsale_document_detail_id
                  AND (rd.bsale_variant_id IS NULL OR inv_d.variant_id = rd.bsale_variant_id)
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM integraciones.bsale_document_details inv_d
          WHERE inv_d.company_id = invoice.company_id
            AND inv_d.bsale_document_id = invoice.bsale_id
            AND (
              coalesce((
                SELECT sum(rd.quantity)
                FROM integraciones.bsale_credit_note_return_details rd
                WHERE rd.company_id = ret.company_id
                  AND rd.bsale_return_id = ret.bsale_return_id
                  AND rd.bsale_document_detail_id = inv_d.bsale_id
              ), 0) <> inv_d.quantity
              OR coalesce((
                SELECT sum(rd.quantity_dev_stock)
                FROM integraciones.bsale_credit_note_return_details rd
                WHERE rd.company_id = ret.company_id
                  AND rd.bsale_return_id = ret.bsale_return_id
                  AND rd.bsale_document_detail_id = inv_d.bsale_id
              ), 0) <> inv_d.quantity
            )
        )
    )
  );
$function$;

ALTER FUNCTION logistica.invoice_fully_cancelled_by_credit_note(uuid, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION logistica.invoice_fully_cancelled_by_credit_note(uuid, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION logistica.invoice_fully_cancelled_by_credit_note(uuid, bigint) TO authenticated, service_role;

COMMIT;
