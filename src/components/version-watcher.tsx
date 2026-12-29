'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { APP_AUTH_EPOCH, APP_BUILD_ID } from '@/lib/app-version'

type VersionPayload = {
  version?: string
  buildId?: string
  builtAt?: string
  authEpoch?: string
}

type OverlayState = {
  mode: 'auto' | 'manual'
  targetBuildId: string
}

const VERSION_ENDPOINT = '/api/version'
const RELOAD_GUARD_PREFIX = 'datix_reload_'
const AUTO_RELOAD_DELAY_MS = 800
const POLL_INTERVAL_MS = 5 * 60 * 1000
const RECOVERABLE_ERROR_PATTERN =
  /ChunkLoadError|Failed to find Server Action|Loading chunk .* failed/i
const AUTO_UPDATE_ENABLED =
  APP_BUILD_ID !== 'dev' && process.env.NODE_ENV !== 'development'

function hasAutoReloadGuard(buildId: string) {
  try {
    return window.sessionStorage.getItem(`${RELOAD_GUARD_PREFIX}${buildId}`) === '1'
  } catch {
    // Sin sessionStorage no se puede garantizar el guard: solo recarga manual.
    return true
  }
}

function markAutoReloadGuard(buildId: string) {
  try {
    window.sessionStorage.setItem(`${RELOAD_GUARD_PREFIX}${buildId}`, '1')
  } catch {
    // Si sessionStorage no está disponible, se continúa con la recarga única.
  }
}

function cleanVersionQueryParam() {
  const url = new URL(window.location.href)
  if (!url.searchParams.has('_v')) return
  url.searchParams.delete('_v')
  window.history.replaceState(
    window.history.state,
    '',
    `${url.pathname}${url.search}${url.hash}`
  )
}

function buildManualReloadUrl(buildId: string) {
  const url = new URL(window.location.href)
  url.searchParams.set('_v', buildId)
  return url.toString()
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
  const [overlay, setOverlay] = useState<OverlayState | null>(null)
  const overlayRef = useRef<OverlayState | null>(null)
  const checkingRef = useRef(false)
  const reloadTimeoutRef = useRef<number | null>(null)

  const updateOverlay = useCallback((next: OverlayState | null) => {
    overlayRef.current = next
    setOverlay(next)
  }, [])

  const triggerUpdateFlow = useCallback(
    (targetBuildId: string) => {
      if (!AUTO_UPDATE_ENABLED || overlayRef.current) return

      const normalizedTarget = targetBuildId || APP_BUILD_ID || 'unknown'
      if (hasAutoReloadGuard(normalizedTarget)) {
        updateOverlay({ mode: 'manual', targetBuildId: normalizedTarget })
        return
      }

      markAutoReloadGuard(normalizedTarget)
      updateOverlay({ mode: 'auto', targetBuildId: normalizedTarget })
      reloadTimeoutRef.current = window.setTimeout(() => {
        window.location.reload()
      }, AUTO_RELOAD_DELAY_MS)
    },
    [updateOverlay]
  )

  const checkVersion = useCallback(async () => {
    if (!AUTO_UPDATE_ENABLED || checkingRef.current || overlayRef.current) return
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
        triggerUpdateFlow(serverBuildId || APP_BUILD_ID)
      }
    } catch {
      // Error transitorio de red: se reintenta en el siguiente evento o poll.
    } finally {
      checkingRef.current = false
    }
  }, [triggerUpdateFlow])

  const recoverFromRuntimeError = useCallback(async () => {
    if (!AUTO_UPDATE_ENABLED || overlayRef.current) return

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
      // Si /api/version no responde, se usa el build actual como target del guard.
    }

    triggerUpdateFlow(targetBuildId)
  }, [triggerUpdateFlow])

  useEffect(() => {
    cleanVersionQueryParam()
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
      if (reloadTimeoutRef.current !== null) {
        window.clearTimeout(reloadTimeoutRef.current)
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener('error', handleWindowError)
      window.removeEventListener('unhandledrejection', handleUnhandledRejection)
    }
  }, [checkVersion, recoverFromRuntimeError])

  if (!overlay) return null

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-live="assertive"
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-950/75 px-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-slate-900 px-6 py-5 text-center shadow-2xl">
        {overlay.mode === 'auto' ? (
          <>
            <div
              className="mx-auto mb-3 h-6 w-6 animate-spin rounded-full border-2 border-sky-400/30 border-t-sky-400"
              aria-hidden="true"
            />
            <p className="text-sm font-medium text-white">
              Actualizando a la nueva versión del sistema…
            </p>
          </>
        ) : (
          <>
            <p className="text-sm font-semibold text-white">
              Hay una nueva versión disponible
            </p>
            <p className="mt-1 text-xs leading-relaxed text-slate-300">
              El sistema se actualizó. Recarga para continuar usando la versión más reciente.
            </p>
            <button
              type="button"
              onClick={() => {
                window.location.replace(buildManualReloadUrl(overlay.targetBuildId))
              }}
              className="mt-4 inline-flex h-9 items-center justify-center rounded-xl bg-sky-500 px-4 text-xs font-semibold text-white transition-colors hover:bg-sky-400"
            >
              Actualizar ahora
            </button>
          </>
        )}
      </div>
    </div>
  )
}
