'use client'

import { useCallback, useEffect, useRef } from 'react'
import { logout } from '@/app/actions/auth'
import {
  IDLE_FUTURE_SKEW_MS,
  IDLE_HEARTBEAT_INTERVAL_MS,
  IDLE_TIMEOUT_MS,
} from '@/lib/session-idle'

const ACTIVITY_STORAGE_KEY = 'datix_last_activity_at'
const ACTIVITY_ENDPOINT = '/api/auth/activity'
const IDLE_CHECK_INTERVAL_MS = 60 * 1000

function readStoredActivity(): number | null {
  try {
    const rawValue = window.localStorage.getItem(ACTIVITY_STORAGE_KEY)
    if (!rawValue || !/^\d+$/.test(rawValue)) return null
    const timestamp = Number(rawValue)
    return Number.isSafeInteger(timestamp) ? timestamp : null
  } catch {
    return null
  }
}

function writeStoredActivity(timestamp: number) {
  try {
    window.localStorage.setItem(ACTIVITY_STORAGE_KEY, String(timestamp))
  } catch {
    // Sin localStorage se mantiene el seguimiento en memoria de esta pestaña.
  }
}

function clearStoredActivity() {
  try {
    window.localStorage.removeItem(ACTIVITY_STORAGE_KEY)
  } catch {
    // Sin localStorage no hay nada que limpiar.
  }
}

export function IdleWatcher() {
  const idleTriggeredRef = useRef(false)
  const lastActivityRef = useRef(0)
  const lastHeartbeatRef = useRef(0)
  const heartbeatInFlightRef = useRef(false)

  const triggerIdleLogout = useCallback(() => {
    if (idleTriggeredRef.current) return
    idleTriggeredRef.current = true
    void (async () => {
      try {
        await logout()
      } catch {
        // Si el signOut falla, se cierra igual la vista; el middleware cortará la sesión.
      } finally {
        clearStoredActivity()
        window.location.replace('/login?reason=idle')
      }
    })()
  }, [])

  const checkIdle = useCallback(() => {
    if (idleTriggeredRef.current) return
    const storedActivity = readStoredActivity()
    if (storedActivity !== null && storedActivity > lastActivityRef.current) {
      lastActivityRef.current = storedActivity
    }
    if (
      lastActivityRef.current > 0 &&
      Date.now() - lastActivityRef.current > IDLE_TIMEOUT_MS
    ) {
      triggerIdleLogout()
    }
  }, [triggerIdleLogout])

  const sendHeartbeat = useCallback(async () => {
    if (heartbeatInFlightRef.current || idleTriggeredRef.current) return
    heartbeatInFlightRef.current = true
    try {
      const response = await fetch(ACTIVITY_ENDPOINT, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (response.status === 401) {
        triggerIdleLogout()
      }
    } catch {
      // Error transitorio de red: se reintenta con la siguiente actividad real.
    } finally {
      heartbeatInFlightRef.current = false
    }
  }, [triggerIdleLogout])

  useEffect(() => {
    const now = Date.now()
    const storedActivity = readStoredActivity()
    if (
      storedActivity === null ||
      now - storedActivity > IDLE_TIMEOUT_MS ||
      storedActivity - now > IDLE_FUTURE_SKEW_MS
    ) {
      lastActivityRef.current = now
      writeStoredActivity(now)
    } else {
      lastActivityRef.current = storedActivity
    }

    lastHeartbeatRef.current = 0
    heartbeatInFlightRef.current = false

    const handleActivity = () => {
      if (idleTriggeredRef.current) return
      checkIdle()
      if (idleTriggeredRef.current) return

      const activityAt = Date.now()
      lastActivityRef.current = activityAt
      writeStoredActivity(activityAt)

      if (activityAt - lastHeartbeatRef.current >= IDLE_HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatRef.current = activityAt
        void sendHeartbeat()
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkIdle()
    }
    const handleFocus = () => {
      checkIdle()
    }
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== ACTIVITY_STORAGE_KEY || !event.newValue) return
      if (!/^\d+$/.test(event.newValue)) return
      const sharedActivity = Number(event.newValue)
      if (!Number.isSafeInteger(sharedActivity)) return
      if (sharedActivity > lastActivityRef.current) {
        lastActivityRef.current = sharedActivity
      }
    }

    window.addEventListener('pointerdown', handleActivity, { passive: true })
    window.addEventListener('keydown', handleActivity, { passive: true })
    window.addEventListener('touchstart', handleActivity, { passive: true })
    window.addEventListener('scroll', handleActivity, { passive: true, capture: true })
    window.addEventListener('storage', handleStorage)
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    const checkIntervalId = window.setInterval(checkIdle, IDLE_CHECK_INTERVAL_MS)

    return () => {
      window.clearInterval(checkIntervalId)
      window.removeEventListener('pointerdown', handleActivity)
      window.removeEventListener('keydown', handleActivity)
      window.removeEventListener('touchstart', handleActivity)
      window.removeEventListener('scroll', handleActivity, true)
      window.removeEventListener('storage', handleStorage)
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [checkIdle, sendHeartbeat])

  return null
}
