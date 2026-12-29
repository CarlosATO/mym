export const APP_LAST_ACTIVITY_COOKIE = 'app_last_activity'
export const IDLE_TIMEOUT_MS = 180 * 60 * 1000
export const IDLE_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000
export const IDLE_FUTURE_SKEW_MS = 60 * 1000

export function isActivityCookieExpired(
  rawValue: string | null | undefined,
  nowMs: number
): boolean {
  if (!rawValue || !/^\d+$/.test(rawValue)) return true

  const timestamp = Number(rawValue)
  if (!Number.isSafeInteger(timestamp)) return true
  if (timestamp - nowMs > IDLE_FUTURE_SKEW_MS) return true
  return nowMs - timestamp > IDLE_TIMEOUT_MS
}
