import type { CxpTributaryDocumentInput, CxpTributaryReferenceSyncResult } from './cxp-tributary-reference-sync.ts'

export type TributaryWork = CxpTributaryDocumentInput & { leaseId: string }
export type TributaryJobDependencies = {
  claim: (companyId: string, limit: number) => Promise<TributaryWork[]>
  process: (document: CxpTributaryDocumentInput) => Promise<CxpTributaryReferenceSyncResult>
  finish: (work: TributaryWork, success: boolean, result: string) => Promise<void>
  retryPending: (companyId: string, limit: number) => Promise<{ attempted: number; failed: number }>
}

/** Invocado después del espejo Bsale; nunca propaga un fallo tributario al trabajo principal. */
export async function runCxpTributaryOperationalJob(
  companyId: string,
  enabled: boolean,
  deps: TributaryJobDependencies,
) {
  const summary = { enabled, claimed: 0, processed: 0, failed: 0, pendingRetried: 0, pendingRetryFailed: 0 }
  if (!enabled) return summary
  let work: TributaryWork[] = []
  try {
    work = (await deps.claim(companyId, 5)).slice(0, 5)
    summary.claimed = work.length
  } catch {
    summary.failed++
  }
  for (const item of work) {
    let status = 'PROCESSING_ERROR'
    let success = false
    try {
      const result = await deps.process(item)
      status = result.status
      success = result.status === 'PERSISTED' || result.status === 'ALREADY_PROCESSED'
    } catch {
      // Solo se registra un código, nunca XML, enlaces firmados ni credenciales.
    }
    try {
      await deps.finish(item, success, status)
    } catch {
      success = false
    }
    if (success) summary.processed++
    else summary.failed++
  }
  try {
    const retried = await deps.retryPending(companyId, 10)
    summary.pendingRetried = retried.attempted
    summary.pendingRetryFailed = retried.failed
  } catch {
    summary.pendingRetryFailed++
  }
  return summary
}
