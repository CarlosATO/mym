'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { APP_AUTH_EPOCH, APP_BUILD_ID } from '@/lib/app-version'

type VersionPayload = {
  version?: string
  buildId?: string
  builtAt?: string
  authEpoch?: string
}

type NoticeState = {
  targetBuildId: string
}

const VERSION_ENDPOINT = '/api/version'
const DISMISSED_STORAGE_PREFIX = 'datix_version_dismissed_'
const POLL_INTERVAL_MS = 5 * 60 * 1000
const RECOVERABLE_ERROR_PATTERN =
  /ChunkLoadError|Failed to find Server Action|Loading chunk .* failed/i
const AUTO_UPDATE_ENABLED =
  APP_BUILD_ID !== 'dev' && process.env.NODE_ENV !== 'development'

function hasDismissedVersion(buildId: string) {
  try {
    return window.sessionStorage.getItem(`${DISMISSED_STORAGE_PREFIX}${buildId}`) === '1'
  } catch {
    return false
  }
}

function markVersionDismissed(buildId: string) {
  try {
    window.sessionStorage.setItem(`${DISMISSED_STORAGE_PREFIX}${buildId}`, '1')
  } catch {
    // Sin sessionStorage el aviso se oculta solo en el estado local de esta vista.
  }
}

function getErrorText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return `${value.name} ${value.message}`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return [record.name, record.message, record.reason]
      .filter((item): item is string => typeof item === 'string')
      .join(' ')
  }
  return ''
}

export function VersionWatcher() {
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const noticeRef = useRef<NoticeState | null>(null)
  const checkingRef = useRef(false)

  const updateNotice = useCallback((next: NoticeState | null) => {
    noticeRef.current = next
    setNotice(next)
  }, [])

  const showNotice = useCallback((targetBuildId: string) => {
    if (!AUTO_UPDATE_ENABLED || noticeRef.current) return
    const normalizedTarget = targetBuildId || APP_BUILD_ID || 'unknown'
    if (hasDismissedVersion(normalizedTarget)) return
    updateNotice({ targetBuildId: normalizedTarget })
  }, [updateNotice])

  const checkVersion = useCallback(async () => {
    if (!AUTO_UPDATE_ENABLED || checkingRef.current || noticeRef.current) return
    checkingRef.current = true
    try {
      const response = await fetch(VERSION_ENDPOINT, { cache: 'no-store' })
      if (!response.ok) return
      const server = (await response.json()) as VersionPayload
      const serverBuildId = typeof server.buildId === 'string' ? server.buildId : ''
      const buildMismatch =
        serverBuildId.length > 0 &&
        serverBuildId !== 'dev' &&
        serverBuildId !== APP_BUILD_ID
      const epochMismatch = server.authEpoch !== APP_AUTH_EPOCH

      if (buildMismatch || epochMismatch) {
        showNotice(serverBuildId || APP_BUILD_ID)
      }
    } catch {
      // Error transitorio de red: se reintenta en el siguiente evento o poll.
    } finally {
      checkingRef.current = false
    }
  }, [showNotice])

  const recoverFromRuntimeError = useCallback(async () => {
    if (!AUTO_UPDATE_ENABLED || noticeRef.current) return

    let targetBuildId = APP_BUILD_ID
    try {
      const response = await fetch(VERSION_ENDPOINT, { cache: 'no-store' })
      if (response.ok) {
        const server = (await response.json()) as VersionPayload
        if (typeof server.buildId === 'string' && server.buildId) {
          targetBuildId = server.buildId
        }
      }
    } catch {
      // Si /api/version no responde, se usa el build actual como target del aviso.
    }

    showNotice(targetBuildId)
  }, [showNotice])

  useEffect(() => {
    if (!AUTO_UPDATE_ENABLED) return

    const initialCheckId = window.setTimeout(() => {
      void checkVersion()
    }, 0)

    const pollId = window.setInterval(() => {
      void checkVersion()
    }, POLL_INTERVAL_MS)

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkVersion()
    }
    const handleFocus = () => {
      void checkVersion()
    }
    const handleWindowError = (event: ErrorEvent) => {
      const errorText = `${event.message ?? ''} ${getErrorText(event.error)}`
      if (RECOVERABLE_ERROR_PATTERN.test(errorText)) {
        void recoverFromRuntimeError()
      }
    }
    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (RECOVERABLE_ERROR_PATTERN.test(getErrorText(event.reason))) {
        void recoverFromRuntimeError()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)
    window.addEventListener('error', handleWindowError)
    window.addEventListener('unhandledrejection', handleUnhandledRejection)

    return () => {
      window.clearTimeout(initialCheckId)
      window.clearInterval(pollId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener('error', handleWindowError)
      window.removeEventListener('unhandledrejection', handleUnhandledRejection)
    }
  }, [checkVersion, recoverFromRuntimeError])

  if (!notice) return null

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed bottom-4 right-4 z-50 max-w-[calc(100vw-2rem)] px-4 sm:px-0"
    >
      <div className="pointer-events-auto flex items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 shadow-xl dark:border-slate-700 dark:bg-slate-900 dark:text-white">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold">Nueva versión disponible</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex h-7 items-center justify-center rounded-lg bg-sky-600 px-2.5 text-[11px] font-semibold text-white transition-colors hover:bg-sky-500"
          >
            Actualizar ahora
          </button>
          <button
            type="button"
            onClick={() => {
              markVersionDismissed(notice.targetBuildId)
              updateNotice(null)
            }}
            className="inline-flex h-7 items-center justify-center rounded-lg px-2 text-[11px] font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            Más tarde
          </button>
        </div>
      </div>
    </div>
  )
}
