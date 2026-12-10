import type { TributaryReference } from './cxp-tributary-reference-extractor.ts'

type PersistenceSchema = {
  rpc: (name: string, parameters: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>
}

export type CxpTributaryProcessingStatus = 'VALIDATED' | 'NO_REFERENCES' | 'FAILED' | 'PENDING'
export type CxpTributaryDiscrepancyStatus = 'NONE' | 'CONTRADICTORY'

export type CxpTributaryEvidence = {
  companyId: string
  bsaleDocumentId: number
  emitterRut: string
  receiverRut: string
  sourceDocumentType: 56 | 61
  sourceDocumentFolio: number
  validatedTotalAmount: number
  xmlSha256: string
  sourceUrlSha256: string
  processingStatus: CxpTributaryProcessingStatus
  validationStatus: string
  processingError: string | null
  references: TributaryReference[]
  validatedAt: string
}

export type CxpTributaryPersistenceResult = {
  status: 'INSERTED' | 'DUPLICATE' | 'CONTRADICTORY'
  processingId?: string
}

export type CxpTributaryReferencePersistence = {
  persistEvidence(evidence: CxpTributaryEvidence): Promise<CxpTributaryPersistenceResult>
}

export function createSupabaseCxpTributaryReferencePersistence(
  admin: { schema: (name: string) => PersistenceSchema },
): CxpTributaryReferencePersistence {
  return {
    async persistEvidence(evidence) {
      const { data, error } = await admin.schema('public')
        .rpc('cxp_persist_tributary_xml_evidence', {
          p_company_id: evidence.companyId,
          p_bsale_document_id: evidence.bsaleDocumentId,
          p_emitter_rut: evidence.emitterRut,
          p_receiver_rut: evidence.receiverRut,
          p_source_document_type: evidence.sourceDocumentType,
          p_source_document_folio: evidence.sourceDocumentFolio,
          p_validated_total_amount_clp: evidence.validatedTotalAmount,
          p_xml_sha256: evidence.xmlSha256,
          p_source_url_sha256: evidence.sourceUrlSha256,
          p_processing_status: evidence.processingStatus,
          p_validation_status: evidence.validationStatus,
          p_processing_error: evidence.processingError,
          p_references: evidence.references,
          p_validated_at: evidence.validatedAt,
        })
      if (error) throw new Error('No fue posible persistir evidencia XML tributaria')
      const result = data as { status?: string; processing_id?: string; processing_status?: string; discrepancy_status?: string } | null
      if (!result?.processing_id || !['INSERTED', 'DUPLICATE', 'CONTRADICTORY'].includes(result.status ?? '')) {
        throw new Error('La evidencia XML tributaria no fue aceptada')
      }
      if (result.status === 'DUPLICATE') {
        if (!['VALIDATED', 'NO_REFERENCES'].includes(result.processing_status ?? '')) {
          throw new Error('La evidencia XML duplicada no está validada')
        }
        if (result.discrepancy_status === 'CONTRADICTORY') {
          return { status: 'CONTRADICTORY', processingId: result.processing_id }
        }
      }
      return { status: result.status as CxpTributaryPersistenceResult['status'], processingId: result.processing_id }
    },
  }
}
