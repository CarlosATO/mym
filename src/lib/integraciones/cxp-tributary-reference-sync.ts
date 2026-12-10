import { createHash } from 'node:crypto'
// @ts-expect-error Standalone Node strip-types runner resolves explicit source extensions.
import { extractTributaryReferencesFromXml, type ExpectedBsaleDocumentIdentity } from './cxp-tributary-reference-extractor.ts'
// @ts-expect-error Standalone Node strip-types runner resolves explicit source extensions.
import { fetchTributaryXml, type FetchTributaryXmlOptions, type RecoverTributaryXmlUrl } from './cxp-tributary-xml-fetcher.ts'
import type { CxpTributaryEvidence, CxpTributaryReferencePersistence } from './cxp-tributary-reference-persistence.ts'
// @ts-expect-error Standalone Node strip-types runner resolves explicit source extensions.
import { bsaleFetchResourceForCompany } from '../bsale/client.ts'

export const CXP_TRIBUTARY_REFERENCE_SYNC_ENABLED = false

/** Recuperación única y bajo demanda; el llamador decide cuándo habilitarla. */
export function createBsaleTributaryXmlUrlRecovery(companyId: string): RecoverTributaryXmlUrl {
  return async ({ bsaleDocumentId, signal }) => {
    const document = await bsaleFetchResourceForCompany<{ urlXml?: string | null; url_xml?: string | null }>({
      companyId,
      path: `/third_party_documents/${encodeURIComponent(String(bsaleDocumentId))}.json`,
      signal,
    })
    const url = document.urlXml ?? document.url_xml ?? null
    return typeof url === 'string' && url.trim() ? url.trim() : null
  }
}

export type CxpTributaryDocumentInput = {
  companyId: string
  bsaleDocumentId: number
  codeSii: number | string
  folio: number
  emitterRut: string
  receiverRut: string
  issueDate: string
  totalAmount: number
  urlXml?: string | null
}

export type CxpTributaryReferenceSyncResult =
  | { status: 'DISABLED' | 'UNSUPPORTED_DOCUMENT_TYPE' | 'ALREADY_PROCESSED'; processingId?: string }
  | { status: 'URL_MISSING' | 'URL_EXPIRED' | 'INVALID_URL' | 'UNAUTHORIZED_ORIGIN' | 'TIMEOUT' | 'HTTP_ERROR' | 'SIZE_EXCEEDED' | 'DOWNLOAD_ERROR' }
  | { status: 'INVALID_XML' | 'IDENTITY_INCORRECT' | 'DOCUMENT_AMBIGUOUS' | 'UNSUPPORTED_XML_FORMAT' | 'PERSISTENCE_ERROR' }
  | { status: 'PERSISTED'; references: number; discrepancy: boolean }

function urlDigest(url: string): string {
  return createHash('sha256').update(url).digest('hex')
}

export async function processCxpTributaryDocument(
  document: CxpTributaryDocumentInput,
  options: {
    enabled?: boolean
    allowedOrigins?: FetchTributaryXmlOptions['allowedOrigins']
    recoverUrl?: RecoverTributaryXmlUrl
    persistence: CxpTributaryReferencePersistence
    fetchImpl?: typeof fetch
    signal?: AbortSignal
    now?: string
  },
): Promise<CxpTributaryReferenceSyncResult> {
  if (!(options.enabled ?? CXP_TRIBUTARY_REFERENCE_SYNC_ENABLED)) return { status: 'DISABLED' }
  const code = Number(document.codeSii)
  if (code !== 56 && code !== 61) return { status: 'UNSUPPORTED_DOCUMENT_TYPE' }
  const expected: ExpectedBsaleDocumentIdentity = {
    bsaleDocumentId: document.bsaleDocumentId,
    emitterRut: document.emitterRut,
    receiverRut: document.receiverRut,
    documentType: code,
    folio: document.folio,
    issueDate: document.issueDate,
    totalAmount: document.totalAmount,
  }
  let url = document.urlXml ?? null
  if (!url && options.recoverUrl) url = await options.recoverUrl({ bsaleDocumentId: document.bsaleDocumentId, signal: options.signal ?? AbortSignal.timeout(15_000) })
  if (!url) return { status: 'URL_MISSING' }
  let download = await fetchTributaryXml({ url, allowedOrigins: options.allowedOrigins, fetchImpl: options.fetchImpl, signal: options.signal })
  if (download.status === 'URL_EXPIRED' && options.recoverUrl) {
    const recovered = await options.recoverUrl({ bsaleDocumentId: document.bsaleDocumentId, signal: options.signal ?? AbortSignal.timeout(15_000) })
    if (recovered && recovered !== url) {
      url = recovered
      download = await fetchTribaryXmlAfterRecovery(url, options)
    }
  }
  if (download.status !== 'DOWNLOADED') return { status: download.status }
  const extracted = extractTributaryReferencesFromXml(download.bytes, expected)
  const statusMap = { invalid_xml: 'INVALID_XML', identity_incorrect: 'IDENTITY_INCORRECT', document_ambiguous: 'DOCUMENT_AMBIGUOUS', unsupported_format: 'UNSUPPORTED_XML_FORMAT' } as const
  if (extracted.status in statusMap) return { status: statusMap[extracted.status as keyof typeof statusMap] }
  if (extracted.validatedTotalAmount === null || extracted.validatedTotalAmount <= 0) return { status: 'IDENTITY_INCORRECT' }
  const evidence: CxpTributaryEvidence = {
    companyId: document.companyId,
    bsaleDocumentId: document.bsaleDocumentId,
    emitterRut: document.emitterRut,
    receiverRut: document.receiverRut,
    sourceDocumentType: code,
    sourceDocumentFolio: document.folio,
    validatedTotalAmount: extracted.validatedTotalAmount,
    xmlSha256: download.sha256,
    sourceUrlSha256: urlDigest(url),
    processingStatus: extracted.status === 'no_references' || extracted.status === 'amount_mismatch' ? 'NO_REFERENCES' : 'VALIDATED',
    validationStatus: extracted.status,
    processingError: null,
    references: extracted.references,
    validatedAt: options.now ?? new Date().toISOString(),
  }
  try {
    const persisted = await options.persistence.persistEvidence(evidence)
    if (persisted.status === 'DUPLICATE') return { status: 'ALREADY_PROCESSED', processingId: persisted.processingId }
    return { status: 'PERSISTED', references: extracted.references.length, discrepancy: persisted.status === 'CONTRADICTORY' }
  } catch {
    return { status: 'PERSISTENCE_ERROR' }
  }
}

async function fetchTribaryXmlAfterRecovery(url: string, options: Parameters<typeof processCxpTributaryDocument>[1]) {
  return fetchTributaryXml({ url, allowedOrigins: options.allowedOrigins, fetchImpl: options.fetchImpl, signal: options.signal })
}
