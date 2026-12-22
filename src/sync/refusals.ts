import { ApiError } from '@/api'

/**
 * Whether an error of a whole call lasts: the server understood it and refuses. A server that
 * cannot be reached or is busy, and a session that ended, are asked again later. So is a 404,
 * which the server never answers here: it comes from a proxy while the server restarts.
 */
export function refusedForGood(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![401, 404, 408, 429].includes(error.status)
  )
}
