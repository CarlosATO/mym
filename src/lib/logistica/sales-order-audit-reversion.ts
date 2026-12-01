export type RevertAuditedSalesOrderInput = {
  cardId: string
  reason: string
  operationId?: string | null
}

export type RevertAuditedSalesOrderResult =
  | {
      ok: true
      idempotentReplay: boolean
      cardId: string
      companyId: string
      previousStatus: 'AUDITED'
      status: 'PENDING_ROUTE_PREP'
      completedAuditsPreserved: number
      deactivatedVerifications: number
      resetLinesCount: number
      terminalAttemptsCount: number
      regularizedAttemptsCount: number
    }
  | {
      ok: false
      code:
        | 'UNAUTHORIZED'
        | 'FORBIDDEN'
        | 'INVALID_INPUT'
        | 'CARD_NOT_FOUND'
        | 'INVALID_STATUS'
        | 'INVOICE_BLOCKED'
        | 'BSALE_VERIFICATION_FAILED'
        | 'RPC_ERROR'
      error: string
    }

export type RevertAuditCardRecord = {
  id: string
  company_id: string
  status: string
  closed_at: string | null
  bsale_nv_id: number
  current_bsale_nv_id: number | null
  bsale_nv_folio: string | null
  canonical_bsale_token: string | null
}

export type RevertAuditInvoiceAttemptRecord = {
  id: string
  status: string
  sales_id: string | null
  bsale_invoice_id: number | null
  bsale_invoice_number: number | null
  confirmed_at?: string | null
  last_error?: string | null
}

export type BsaleLiveVerificationEvidence = {
  checkedAt: string
  checkedNvIds: number[]
  checkedSalesIds: string[]
  checkedInvoicesCount: number
  issuedInvoiceDetected: boolean
}

export interface RevertAuditedSalesOrderDeps {
  getActorAndCompany: () => Promise<
    | { ok: true; userId: string; companyId: string; isSuperUsuario: boolean; hasCompanyAccess: boolean }
    | { ok: false; code: 'UNAUTHORIZED' | 'FORBIDDEN'; error: string }
  >
  getCardById: (companyId: string, cardId: string) => Promise<RevertAuditCardRecord | null>
  getCommercialVersionNvIds: (companyId: string, cardId: string) => Promise<number[]>
  getInvoiceLinksCount: (companyId: string, nvIds: number[]) => Promise<number>
  getInvoiceAttempts: (
    companyId: string,
    cardId: string,
    canonicalToken: string | null,
  ) => Promise<RevertAuditInvoiceAttemptRecord[]>
  fetchBsaleResource: <T = Record<string, unknown>>(
    companyId: string,
    path: string,
    params?: Record<string, string | number | undefined>,
  ) => Promise<T>
  fetchAllBsaleDocuments: <T = Record<string, unknown>>(
    companyId: string,
    path: string,
    params?: Record<string, string | number | undefined>,
  ) => Promise<T[]>
  executeRevertRpc: (params: {
    companyId: string
    cardId: string
    reason: string
    operationId: string | null
    actorId: string
    bsaleVerification: BsaleLiveVerificationEvidence
    regularizeAttemptIds: string[]
  }) => Promise<Record<string, unknown>>
}

const ACTIVE_INVOICE_ATTEMPT_STATUSES = new Set([
  'PREPARED',
  'LOCKED',
  'SUBMITTING',
  'FAILED_RETRYABLE',
])

const UNCERTAIN_ATTEMPT_STATUSES = new Set([
  'UNKNOWN',
  'RECONCILIATION_REQUIRED',
])

const TERMINAL_ALLOWED_ATTEMPT_STATUSES = new Set(['FAILED_TERMINAL', 'CANCELLED'])

/**
 * Criterios explícitos y conservadores de rechazo definitivo de Bsale.
 * Nunca clasifica cualquier HTTP 400 como terminal; exige código y mensaje documentados.
 */
const DEFINITIVE_BSALE_REJECTION_RULES: ReadonlyArray<{
  code: string
  httpStatusPattern: RegExp
  codePattern: RegExp
  messagePattern: RegExp
  label: string
}> = [
  {
    code: 'doc_001',
    httpStatusPattern: /(?:http_status=400|\bHTTP\s*400\b)/i,
    codePattern: /\bdoc_001\b/i,
    messagePattern: /document amount is less than the minimum allowed/i,
    label: 'Bsale HTTP 400 (doc_001): monto inferior al mínimo permitido',
  },
]

export function classifyDefinitiveBsaleRejection(
  attempt: RevertAuditInvoiceAttemptRecord,
): { definitive: true; code: string; label: string } | { definitive: false } {
  if (!UNCERTAIN_ATTEMPT_STATUSES.has(attempt.status)) {
    return { definitive: false }
  }
  if (
    attempt.bsale_invoice_id != null ||
    attempt.bsale_invoice_number != null ||
    attempt.confirmed_at != null
  ) {
    return { definitive: false }
  }

  const lastError = (attempt.last_error ?? '').trim()
  if (!lastError) {
    return { definitive: false }
  }

  for (const rule of DEFINITIVE_BSALE_REJECTION_RULES) {
    if (
      rule.httpStatusPattern.test(lastError) &&
      rule.codePattern.test(lastError) &&
      rule.messagePattern.test(lastError)
    ) {
      return { definitive: true, code: rule.code, label: rule.label }
    }
  }

  return { definitive: false }
}

function isActiveIssuedBsaleInvoice(doc: Record<string, unknown> | null | undefined): boolean {
  if (!doc) return false
  const docTypeObj = doc.document_type as Record<string, unknown> | undefined
  const docTypeId = Number(docTypeObj?.id ?? doc.documentTypeId ?? doc.document_type_id)
  const state = Number(doc.state ?? 0)
  const cancellation = doc.cancellationStatus != null ? String(doc.cancellationStatus) : '0'
  return docTypeId === 5 && state === 0 && cancellation === '0'
}

function extractReferencedDocumentIds(doc: Record<string, unknown>): number[] {
  const ids: number[] = []
  const refsObj = doc.references as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>> | undefined
  const refItems = Array.isArray(refsObj) ? refsObj : Array.isArray(refsObj?.items) ? refsObj.items : []

  for (const ref of refItems) {
    const relatedId = Number(
      ref.relatedDocumentId ??
        ref.related_document_id ??
        (ref.relatedDocument as Record<string, unknown> | undefined)?.id ??
        ref.documentId ??
        ref.id,
    )
    if (Number.isSafeInteger(relatedId) && relatedId > 0) {
      ids.push(relatedId)
    }
  }

  return ids
}

export async function verifyBsaleNoIssuedInvoice(
  deps: Pick<RevertAuditedSalesOrderDeps, 'fetchBsaleResource' | 'fetchAllBsaleDocuments'>,
  companyId: string,
  nvIds: number[],
  attemptsToCheck: RevertAuditInvoiceAttemptRecord[],
  activeNvId?: number | null,
): Promise<
  | { ok: true; evidence: BsaleLiveVerificationEvidence }
  | { ok: false; code: 'INVOICE_BLOCKED' | 'BSALE_VERIFICATION_FAILED'; error: string }
> {
  const uniqueNvIds = Array.from(new Set(nvIds.filter(id => Number.isSafeInteger(id) && id > 0)))
  if (uniqueNvIds.length === 0) {
    return {
      ok: false,
      code: 'BSALE_VERIFICATION_FAILED',
      error: 'La tarjeta no registra un ID de Nota de Venta Bsale válido para verificar.',
    }
  }

  const requiredActiveNvId =
    activeNvId != null && Number.isSafeInteger(activeNvId) && activeNvId > 0 ? activeNvId : uniqueNvIds[0]
  const nvIdSet = new Set(uniqueNvIds)
  const checkedSalesIds = Array.from(
    new Set(attemptsToCheck.map(a => (a.sales_id ?? '').trim()).filter(Boolean)),
  )
  const salesIdSet = new Set(checkedSalesIds)

  try {
    let earliestEmissionEpoch: number | null = null

    for (const nvId of uniqueNvIds) {
      const nvDoc = await deps.fetchBsaleResource<Record<string, unknown>>(
        companyId,
        `/documents/${nvId}.json`,
        { expand: 'references' },
      )
      if (!nvDoc) {
        if (nvId === requiredActiveNvId) {
          return {
            ok: false,
            code: 'BSALE_VERIFICATION_FAILED',
            error: `La Nota de Venta Bsale vigente #${nvId} no se encontró en Bsale.`,
          }
        }
        continue
      }

      // Solo la versión vigente debe estar activa (state === 0); versiones históricas anuladas/reemplazadas no bloquean
      if (nvId === requiredActiveNvId && Number(nvDoc.state) !== 0) {
        return {
          ok: false,
          code: 'BSALE_VERIFICATION_FAILED',
          error: `La Nota de Venta Bsale #${nvId} no se encuentra activa en Bsale.`,
        }
      }

      const emissionDate = Number(nvDoc.emissionDate ?? nvDoc.generationDate)
      if (Number.isFinite(emissionDate) && emissionDate > 0) {
        earliestEmissionEpoch =
          earliestEmissionEpoch === null ? emissionDate : Math.min(earliestEmissionEpoch, emissionDate)
      }
    }

    const nowEpoch = Math.floor(Date.now() / 1000)
    const startEpoch =
      earliestEmissionEpoch !== null
        ? Math.max(0, Math.floor(earliestEmissionEpoch) - 86400)
        : nowEpoch - 90 * 86400
    const endEpoch = nowEpoch + 86400

    const activeInvoices = await deps.fetchAllBsaleDocuments<Record<string, unknown>>(
      companyId,
      '/documents.json',
      {
        documenttypeid: 5,
        state: 0,
        emissiondaterange: `[${startEpoch},${endEpoch}]`,
        expand: 'references',
      },
    )

    for (const inv of activeInvoices) {
      if (!isActiveIssuedBsaleInvoice(inv)) continue
      const invSalesId = inv.salesId != null ? String(inv.salesId).trim() : ''
      const refIds = extractReferencedDocumentIds(inv)
      const matchesNv = refIds.some(id => nvIdSet.has(id))
      const matchesSalesId = invSalesId.length > 0 && salesIdSet.has(invSalesId)

      if (matchesNv || matchesSalesId) {
        const folio = inv.number != null ? ` #${String(inv.number)}` : ''
        return {
          ok: false,
          code: 'INVOICE_BLOCKED',
          error: `Bsale registra una factura emitida${folio} asociada a la Nota de Venta. Reversión bloqueada.`,
        }
      }
    }

    return {
      ok: true,
      evidence: {
        checkedAt: new Date().toISOString(),
        checkedNvIds: uniqueNvIds,
        checkedSalesIds,
        checkedInvoicesCount: activeInvoices.length,
        issuedInvoiceDetected: false,
      },
    }
  } catch (err) {
    return {
      ok: false,
      code: 'BSALE_VERIFICATION_FAILED',
      error: `No se pudo verificar el estado vigente en Bsale: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function runRevertAuditedSalesOrderToPending(
  input: RevertAuditedSalesOrderInput,
  deps: RevertAuditedSalesOrderDeps,
): Promise<RevertAuditedSalesOrderResult> {
  const cardId = (input.cardId ?? '').trim()
  const reason = (input.reason ?? '').trim()
  const operationId = input.operationId ? input.operationId.trim() : null

  if (!cardId) {
    return { ok: false, code: 'INVALID_INPUT', error: 'Debe indicar la tarjeta a revertir.' }
  }
  if (!reason) {
    return { ok: false, code: 'INVALID_INPUT', error: 'Debe indicar un motivo obligatorio para la reversión.' }
  }

  const actor = await deps.getActorAndCompany()
  if (!actor.ok) {
    return { ok: false, code: actor.code, error: actor.error }
  }
  if (!actor.isSuperUsuario) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: 'Sólo un SUPER_USUARIO puede revertir una Nota de Venta auditada.',
    }
  }
  if (!actor.hasCompanyAccess) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: 'El usuario no tiene acceso autorizado a la empresa activa.',
    }
  }

  const card = await deps.getCardById(actor.companyId, cardId)
  if (!card || card.company_id !== actor.companyId) {
    return {
      ok: false,
      code: 'CARD_NOT_FOUND',
      error: 'No se encontró la Nota de Venta para la empresa activa.',
    }
  }

  if (card.status !== 'AUDITED') {
    return {
      ok: false,
      code: 'INVALID_STATUS',
      error: `Sólo se pueden revertir tarjetas en estado AUDITED (actual: ${card.status}).`,
    }
  }

  if (card.closed_at !== null) {
    return {
      ok: false,
      code: 'INVALID_STATUS',
      error: 'La tarjeta ya registra cierre y no puede revertirse.',
    }
  }

  const versionNvIds = await deps.getCommercialVersionNvIds(actor.companyId, card.id)
  const nvIds = Array.from(
    new Set(
      [card.current_bsale_nv_id, card.bsale_nv_id, ...versionNvIds].filter(
        (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
      ),
    ),
  )

  const localLinksCount = await deps.getInvoiceLinksCount(actor.companyId, nvIds)
  if (localLinksCount > 0) {
    return {
      ok: false,
      code: 'INVOICE_BLOCKED',
      error: 'La Nota de Venta ya posee una factura emitida vinculada en el espejo local.',
    }
  }

  const attempts = await deps.getInvoiceAttempts(actor.companyId, card.id, card.canonical_bsale_token)
  const regularizeAttemptIds: string[] = []

  for (const attempt of attempts) {
    if (
      attempt.status === 'CONFIRMED' ||
      attempt.bsale_invoice_id != null ||
      attempt.bsale_invoice_number != null ||
      attempt.confirmed_at != null
    ) {
      return {
        ok: false,
        code: 'INVOICE_BLOCKED',
        error: 'Existe un intento de facturación confirmado o con documento asignado.',
      }
    }

    if (TERMINAL_ALLOWED_ATTEMPT_STATUSES.has(attempt.status)) {
      continue
    }

    if (ACTIVE_INVOICE_ATTEMPT_STATUSES.has(attempt.status)) {
      return {
        ok: false,
        code: 'INVOICE_BLOCKED',
        error: `Existe un intento de facturación activo en estado ${attempt.status}.`,
      }
    }

    if (UNCERTAIN_ATTEMPT_STATUSES.has(attempt.status)) {
      const classification = classifyDefinitiveBsaleRejection(attempt)
      if (classification.definitive) {
        regularizeAttemptIds.push(attempt.id)
        continue
      }
      return {
        ok: false,
        code: 'INVOICE_BLOCKED',
        error: `Existe un intento de facturación en estado ${attempt.status} sin evidencia concluyente de rechazo definitivo.`,
      }
    }

    return {
      ok: false,
      code: 'INVOICE_BLOCKED',
      error: `Existe un intento de facturación en estado ${attempt.status}. Debe conciliarse o regularizarse antes de revertir.`,
    }
  }

  const activeNvId = card.current_bsale_nv_id ?? card.bsale_nv_id
  const bsaleCheck = await verifyBsaleNoIssuedInvoice(deps, actor.companyId, nvIds, attempts, activeNvId)
  if (!bsaleCheck.ok) {
    return {
      ok: false,
      code: bsaleCheck.code,
      error: bsaleCheck.error,
    }
  }

  try {
    const rpcRes = await deps.executeRevertRpc({
      companyId: actor.companyId,
      cardId: card.id,
      reason,
      operationId,
      actorId: actor.userId,
      bsaleVerification: bsaleCheck.evidence,
      regularizeAttemptIds,
    })

    return {
      ok: true,
      idempotentReplay: Boolean(rpcRes.idempotent_replay),
      cardId: String(rpcRes.card_id ?? card.id),
      companyId: String(rpcRes.company_id ?? actor.companyId),
      previousStatus: 'AUDITED',
      status: 'PENDING_ROUTE_PREP',
      completedAuditsPreserved: Number(rpcRes.completed_audits_preserved ?? 0),
      deactivatedVerifications: Number(rpcRes.deactivated_verifications ?? 0),
      resetLinesCount: Number(rpcRes.reset_lines_count ?? 0),
      terminalAttemptsCount: Number(rpcRes.terminal_attempts_count ?? attempts.length),
      regularizedAttemptsCount: Number(rpcRes.regularized_attempts_count ?? regularizeAttemptIds.length),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      code: 'RPC_ERROR',
      error: message,
    }
  }
}
