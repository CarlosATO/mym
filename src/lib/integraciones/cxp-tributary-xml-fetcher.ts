import { createHash } from 'node:crypto'

export const CXP_TRIBUTARY_XML_MAX_BYTES = 5 * 1024 * 1024
export const CXP_TRIBUTARY_XML_TIMEOUT_MS = 15_000
export const CXP_TRIBUTARY_XML_MAX_REDIRECTS = 3
export const DEFAULT_CXP_XML_ALLOWED_ORIGINS = ['https://api.bsale.cl'] as const

export type TributaryXmlFetchStatus =
  | 'DOWNLOADED'
  | 'URL_MISSING'
  | 'URL_EXPIRED'
  | 'INVALID_URL'
  | 'UNAUTHORIZED_ORIGIN'
  | 'TIMEOUT'
  | 'HTTP_ERROR'
  | 'SIZE_EXCEEDED'
  | 'DOWNLOAD_ERROR'

export type TributaryXmlFetchResult =
  | { status: 'DOWNLOADED'; bytes: Uint8Array; sha256: string; finalUrlOrigin: string }
  | { status: Exclude<TributaryXmlFetchStatus, 'DOWNLOADED'>; detailCode?: string }

export type RecoverTributaryXmlUrl = (params: {
  bsaleDocumentId: number
  signal: AbortSignal
}) => Promise<string | null>

export type FetchTributaryXmlOptions = {
  url?: string | null
  allowedOrigins?: readonly string[]
  signal?: AbortSignal
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  fetchImpl?: typeof fetch
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false
  return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168)
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return host === 'localhost' || host === 'ip6-localhost' || host.endsWith('.localhost') ||
    host === '::1' || host === '[::1]' || isPrivateIpv4(host)
}

function originSet(origins: readonly string[]): Set<string> {
  return new Set(origins.map(origin => {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('Origen XML no autorizado')
    }
    return parsed.origin
  }))
}

function validateUrl(raw: string, allowed: Set<string>): URL | TributaryXmlFetchResult {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { status: 'INVALID_URL' }
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443') {
    return { status: 'INVALID_URL' }
  }
  if (isPrivateHost(url.hostname)) return { status: 'UNAUTHORIZED_ORIGIN' }
  if (!allowed.has(url.origin)) return { status: 'UNAUTHORIZED_ORIGIN' }
  return url
}

function timeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort('timeout'), timeoutMs)
  const abort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  controller.signal.addEventListener('abort', () => {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }, { once: true })
  return { signal: controller.signal, cleanup: () => clearTimeout(timeout) }
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array | TributaryXmlFetchResult> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return { status: 'SIZE_EXCEEDED' }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength > maxBytes ? { status: 'SIZE_EXCEEDED' } : bytes
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { status: 'SIZE_EXCEEDED' }
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export async function fetchTributaryXml(options: FetchTributaryXmlOptions): Promise<TributaryXmlFetchResult> {
  if (!options.url) return { status: 'URL_MISSING' }
  const allowed = originSet(options.allowedOrigins ?? DEFAULT_CXP_XML_ALLOWED_ORIGINS)
  const maxBytes = options.maxBytes ?? CXP_TRIBUTARY_XML_MAX_BYTES
  const maxRedirects = options.maxRedirects ?? CXP_TRIBUTARY_XML_MAX_REDIRECTS
  const fetchImpl = options.fetchImpl ?? fetch
  let current = validateUrl(options.url, allowed)
  if (!(current instanceof URL)) return current
  const timeout = timeoutSignal(options.signal, options.timeoutMs ?? CXP_TRIBUTARY_XML_TIMEOUT_MS)
  const signal = timeout.signal

  try {
    for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
      let response: Response
      try {
        response = await fetchImpl(current, {
        method: 'GET',
        headers: { Accept: 'application/xml,text/xml,application/octet-stream;q=0.9' },
        redirect: 'manual',
        cache: 'no-store',
        signal,
        })
      } catch (error) {
        return { status: signal.aborted ? 'TIMEOUT' : 'DOWNLOAD_ERROR', detailCode: error instanceof Error ? error.name : undefined }
      }
      if (response.status >= 300 && response.status < 400) {
        if (redirect === maxRedirects) return { status: 'HTTP_ERROR', detailCode: 'TOO_MANY_REDIRECTS' }
        const location = response.headers.get('location')
        if (!location) return { status: 'HTTP_ERROR', detailCode: 'REDIRECT_WITHOUT_LOCATION' }
        let redirectUrl: string
        try {
          redirectUrl = new URL(location, current).toString()
        } catch {
          return { status: 'INVALID_URL' }
        }
        const next = validateUrl(redirectUrl, allowed)
        if (!(next instanceof URL)) return next
        current = next
        continue
      }
      if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 410) {
        return { status: 'URL_EXPIRED', detailCode: `HTTP_${response.status}` }
      }
      if (!response.ok) return { status: 'HTTP_ERROR', detailCode: `HTTP_${response.status}` }
      const body = await readLimited(response, maxBytes)
      if (!(body instanceof Uint8Array)) return body
      return { status: 'DOWNLOADED', bytes: body, sha256: createHash('sha256').update(body).digest('hex'), finalUrlOrigin: current.origin }
    }
    return { status: 'HTTP_ERROR', detailCode: 'REDIRECT_LOOP' }
  } finally {
    timeout.cleanup()
  }
}
