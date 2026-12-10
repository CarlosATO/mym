import { XMLParser, XMLValidator } from 'fast-xml-parser'

export type TributaryDocumentType = 33 | 34 | 39 | 41 | 43 | 46 | 52 | 56 | 61 | 801 | number

export type ExpectedBsaleDocumentIdentity = {
  bsaleDocumentId: string | number
  emitterRut: string
  receiverRut: string
  documentType: TributaryDocumentType
  folio: number
  issueDate: string
  totalAmount: number
}

export type TributaryReference = {
  lineNumber: number | null
  documentType: string | null
  folio: number | null
  issueDate: string | null
  code: string | null
  reason: string | null
}

export type TributaryValidation = {
  emitterRut: boolean
  receiverRut: boolean
  documentType: boolean
  folio: boolean
  issueDate: boolean
  totalAmount: boolean
}

export type TributaryExtractionStatus =
  | 'ok'
  | 'no_references'
  | 'identity_incorrect'
  | 'amount_mismatch'
  | 'document_ambiguous'
  | 'invalid_xml'
  | 'unsupported_format'

export type TributaryExtractionResult = {
  status: TributaryExtractionStatus
  bsaleDocumentId: string | number
  references: TributaryReference[]
  validation: TributaryValidation | null
  selectedDocumentCount: number
  validatedTotalAmount: number | null
  isCryptographicSignatureVerified: false
}

const MAX_XML_BYTES = 5 * 1024 * 1024
const MAX_XML_DEPTH = 32
const MAX_DTE_COUNT = 100
const MAX_REFERENCE_COUNT = 1_000
const XML_DECLARATION_LIMIT = 512
const EMPTY_VALIDATION: TributaryValidation = {
  emitterRut: false,
  receiverRut: false,
  documentType: false,
  folio: false,
  issueDate: false,
  totalAmount: false,
}

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  processEntities: false,
  parseTagValue: false,
  trimValues: true,
  preserveOrder: false,
})

function text(value: unknown): string | null {
  if (typeof value === 'string' || typeof value === 'number') {
    const normalized = String(value).trim()
    return normalized || null
  }
  return null
}

function one(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value
}

function numberValue(value: unknown): number | null {
  const raw = text(value)
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return null
  const result = Number(raw)
  return Number.isSafeInteger(result) || Number.isFinite(result) ? result : null
}

function dateValue(value: unknown): string | null {
  const result = text(value)
  return result && /^\d{4}-\d{2}-\d{2}$/.test(result) ? result : null
}

function normalizeRut(value: string): string {
  return value.replace(/[^0-9kK]/g, '').toUpperCase()
}

function normalizeDocumentType(value: unknown): number | null {
  const result = numberValue(value)
  return result !== null && Number.isInteger(result) ? result : null
}

function decodeXml(bytes: Uint8Array): { xml: string; supported: boolean } {
  const prefix = new TextDecoder('ascii').decode(bytes.subarray(0, XML_DECLARATION_LIMIT))
  const declaration = prefix.match(/<\?xml\b[^>]*encoding\s*=\s*["']([^"']+)["']/i)
  const encoding = (declaration?.[1] ?? 'utf-8').toLowerCase().replace(/_/g, '-')
  if (!['utf-8', 'utf8', 'iso-8859-1', 'latin1', 'windows-1252', 'us-ascii'].includes(encoding)) {
    return { xml: '', supported: false }
  }
  try {
    return { xml: new TextDecoder(encoding, { fatal: true }).decode(bytes), supported: true }
  } catch {
    return { xml: '', supported: false }
  }
}

function invalidResult(identity: ExpectedBsaleDocumentIdentity, status: TributaryExtractionStatus): TributaryExtractionResult {
  return {
    status,
    bsaleDocumentId: identity.bsaleDocumentId,
    references: [],
    validation: null,
    selectedDocumentCount: 0,
    validatedTotalAmount: null,
    isCryptographicSignatureVerified: false,
  }
}

function dteNodes(parsed: Record<string, unknown>): Record<string, unknown>[] {
  const dtes: Record<string, unknown>[] = []
  const seen = new Set<Record<string, unknown>>()
  const visit = (value: unknown, isDte = false): void => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      value.forEach(item => visit(item))
      return
    }
    const record = value as Record<string, unknown>
    const candidates = record.DTE ? (Array.isArray(record.DTE) ? record.DTE : [record.DTE]) : []
    candidates.forEach(candidate => {
      if (candidate && typeof candidate === 'object') {
        const dte = candidate as Record<string, unknown>
        if (!seen.has(dte)) {
          seen.add(dte)
          dtes.push(dte)
        }
      }
    })
    if (isDte && record.Documento && !seen.has(record)) {
      seen.add(record)
      dtes.push(record)
    }
    Object.entries(record).forEach(([key, child]) => {
      if (key === 'DTE') {
        const nodes = Array.isArray(child) ? child : [child]
        nodes.forEach(node => visit(node, true))
      } else {
        visit(child)
      }
    })
  }
  visit(parsed)
  return dtes
}

function documentIdentity(node: Record<string, unknown>): Record<string, unknown> | null {
  const document = one(node.Documento)
  return typeof document === 'object' && document !== null ? document as Record<string, unknown> : null
}

function validationFor(document: Record<string, unknown>, expected: ExpectedBsaleDocumentIdentity): TributaryValidation {
  const header = one(document.Encabezado) as Record<string, unknown> | undefined ?? document
  const identification = one(header.IdDoc) as Record<string, unknown> | undefined
  const sender = one(header.Emisor) as Record<string, unknown> | undefined
  const receiver = one(header.Receptor) as Record<string, unknown> | undefined
  const totals = one(header.Totales) as Record<string, unknown> | undefined
  const total = numberValue(totals?.MntTotal)
  return {
    emitterRut: normalizeRut(text(sender?.RUTEmisor) ?? '') === normalizeRut(expected.emitterRut),
    receiverRut: normalizeRut(text(receiver?.RUTRecep) ?? '') === normalizeRut(expected.receiverRut),
    documentType: normalizeDocumentType(identification?.TipoDTE) === expected.documentType,
    folio: numberValue(identification?.Folio) === expected.folio,
    issueDate: dateValue(identification?.FchEmis) === expected.issueDate,
    totalAmount: total === expected.totalAmount,
  }
}

function identityKey(document: Record<string, unknown>): string {
  const header = one(document.Encabezado) as Record<string, unknown> | undefined ?? document
  const identification = one(header.IdDoc) as Record<string, unknown> | undefined
  const sender = one(header.Emisor) as Record<string, unknown> | undefined
  const receiver = one(header.Receptor) as Record<string, unknown> | undefined
  const totals = one(header.Totales) as Record<string, unknown> | undefined
  return [normalizeRut(text(sender?.RUTEmisor) ?? ''), normalizeRut(text(receiver?.RUTRecep) ?? ''), identification?.TipoDTE, identification?.Folio, identification?.FchEmis, totals?.MntTotal]
    .map(value => text(value) ?? '')
    .join('|')
}

function xmlDepth(xml: string): number {
  let depth = 0
  let maximum = 0
  for (const token of xml.match(/<\/?[A-Za-z_][^>]*>/g) ?? []) {
    if (/^<\//.test(token)) depth -= 1
    else if (!/\/\s*>$/.test(token)) {
      depth += 1
      maximum = Math.max(maximum, depth)
    }
  }
  return maximum
}

function referencesFor(document: Record<string, unknown>): TributaryReference[] {
  const raw = document.Referencia
  const references = Array.isArray(raw) ? raw : raw ? [raw] : []
  return references.map(reference => {
    const node = reference as Record<string, unknown>
    return {
      lineNumber: numberValue(node.NroLinRef),
      documentType: text(node.TpoDocRef),
      folio: numberValue(node.FolioRef),
      issueDate: dateValue(node.FchRef),
      code: text(node.CodRef),
      reason: text(node.RazonRef),
    }
  })
}

export function extractTributaryReferencesFromXml(
  bytes: Uint8Array,
  expected: ExpectedBsaleDocumentIdentity,
): TributaryExtractionResult {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_XML_BYTES) {
    return invalidResult(expected, bytes?.byteLength > MAX_XML_BYTES ? 'unsupported_format' : 'invalid_xml')
  }

  const decoded = decodeXml(bytes)
  if (!decoded.supported) return invalidResult(expected, 'unsupported_format')
  const xml = decoded.xml
  if (/<!DOCTYPE\b|<!ENTITY\b|%[a-z][\w.-]*;/i.test(xml)) return invalidResult(expected, 'unsupported_format')
  if (xmlDepth(xml) > MAX_XML_DEPTH) return invalidResult(expected, 'unsupported_format')
  const validation = XMLValidator.validate(xml)
  if (validation !== true) return invalidResult(expected, 'invalid_xml')

  let parsed: Record<string, unknown>
  try {
    parsed = parser.parse(xml) as Record<string, unknown>
  } catch {
    return invalidResult(expected, 'invalid_xml')
  }

  const dtes = dteNodes(parsed)
  if (dtes.length === 0 || dtes.length > MAX_DTE_COUNT) return invalidResult(expected, 'unsupported_format')
  const documents = dtes.map(documentIdentity)
  if (documents.some(document => !document)) return invalidResult(expected, 'unsupported_format')
  const concreteDocuments = documents as Record<string, unknown>[]
  const keys = concreteDocuments.map(identityKey)
  if (new Set(keys).size !== keys.length) return invalidResult(expected, 'document_ambiguous')

  const matching = concreteDocuments.filter(document => Object.values(validationFor(document, expected)).every(Boolean))
  if (matching.length !== 1) {
    const identityMatches = concreteDocuments.filter(document => {
      const identity = validationFor(document, expected)
      return identity.emitterRut && identity.receiverRut && identity.documentType && identity.folio && identity.issueDate
    })
    if (matching.length === 0 && identityMatches.length === 1) {
      const selected = identityMatches[0]
      const header = one(selected.Encabezado) as Record<string, unknown> | undefined ?? selected
      const totals = one(header.Totales) as Record<string, unknown> | undefined
      const amount = numberValue(totals?.MntTotal)
      if (amount !== null && amount > 0) return {
        ...invalidResult(expected, 'amount_mismatch'),
        validation: validationFor(selected, expected),
        selectedDocumentCount: 1,
        validatedTotalAmount: amount,
      }
    }
    return {
      ...invalidResult(expected, matching.length > 1 ? 'document_ambiguous' : 'identity_incorrect'),
      validation: matching.length === 0 && concreteDocuments.length === 1 ? validationFor(concreteDocuments[0], expected) : null,
    }
  }

  const references = referencesFor(matching[0])
  if (references.length > MAX_REFERENCE_COUNT) return invalidResult(expected, 'unsupported_format')
  const header = one(matching[0].Encabezado) as Record<string, unknown> | undefined ?? matching[0]
  const totals = one(header.Totales) as Record<string, unknown> | undefined
  return {
    status: references.length === 0 ? 'no_references' : 'ok',
    bsaleDocumentId: expected.bsaleDocumentId,
    references,
    validation: validationFor(matching[0], expected),
    selectedDocumentCount: 1,
    validatedTotalAmount: numberValue(totals?.MntTotal),
    isCryptographicSignatureVerified: false,
  }
}

export const TRIBUTARY_XML_LIMITS = {
  maxBytes: MAX_XML_BYTES,
  maxDepth: MAX_XML_DEPTH,
  maxDtes: MAX_DTE_COUNT,
  maxReferences: MAX_REFERENCE_COUNT,
} as const

export { EMPTY_VALIDATION }
