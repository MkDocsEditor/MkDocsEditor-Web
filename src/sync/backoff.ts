import { ApiError } from '@/api'

/** The longest wait a server can ask for: a wrong `Retry-After` does not end the connection. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000

/** How long the server asks to wait after `error` (429 with `Retry-After`), or 0. */
export function retryAfterMs(error: unknown): number {
  return error instanceof ApiError && error.retryAfter
    ? Math.min(error.retryAfter * 1_000, MAX_RETRY_AFTER_MS)
    : 0
}

/**
 * How long until an attempt is allowed: `pauseMs` after the last one, and not before the server
 * allows it. By the time of day, which also runs while the device sleeps. When the clock was set
 * back since, a time lies further ahead than it can: it counts as over.
 */
export function waitMs(lastAttemptAt: number, pauseMs: number, notBefore: number): number {
  const now = Date.now()
  const pause = lastAttemptAt > now ? 0 : lastAttemptAt + pauseMs - now
  const asked = notBefore - now > MAX_RETRY_AFTER_MS ? 0 : notBefore - now
  return Math.max(0, pause, asked)
}

/**
 * The wait before another attempt, a random part of the last half shorter: the browsers that lost
 * the server at the same moment do not all come back at the same moment.
 */
export function withJitter(delayMs: number): number {
  return delayMs * (1 - Math.random() / 2)
}
