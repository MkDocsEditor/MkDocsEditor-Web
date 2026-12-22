import { ApiError } from '@/api'

/** How long the server asks to wait after `error` (429 with `Retry-After`), or 0. */
export function retryAfterMs(error: unknown): number {
  return error instanceof ApiError && error.retryAfter ? error.retryAfter * 1_000 : 0
}

/**
 * The wait before another attempt, a random part of the last half shorter: the browsers that lost
 * the server at the same moment do not all come back at the same moment.
 */
export function withJitter(delayMs: number): number {
  return delayMs * (1 - Math.random() / 2)
}
