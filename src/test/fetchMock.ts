import { vi } from 'vitest'

export interface RecordedRequest {
  method: string
  url: string
  headers: Headers
  body: unknown
  credentials: RequestCredentials | undefined
  signal: AbortSignal | null | undefined
}

type Handler = (request: RecordedRequest) => Response | Promise<Response>

/** A fetch replacement that routes `METHOD url` to handlers and records every request. */
export function createFetchMock(routes: Record<string, Handler>) {
  const requests: RecordedRequest[] = []
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    const request: RecordedRequest = {
      method,
      url,
      headers: new Headers(init?.headers),
      body: init?.body,
      credentials: init?.credentials,
      signal: init?.signal,
    }
    requests.push(request)
    const path = new URL(url).pathname
    const handler = routes[`${method} ${path}`]
    if (!handler) return json({ message: `no route for ${method} ${path}` }, 404)
    return handler(request)
  })
  return { fetchFn: fetchFn as unknown as typeof fetch, requests }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * `POST /reservations/`: registers every file at the path it asks for (`state`), as the server
 * does without a conflict. The items the client sent are in `items`.
 */
export function reservationsRoute(state: 'registered' | 'rejected' = 'registered') {
  const items: { reservationId: string; path: string; documents?: unknown[] }[] = []
  const handler: Handler = (request) => {
    const body = JSON.parse(String(request.body)) as { items: typeof items }
    items.push(...body.items)
    return json({
      results: body.items.map((item, i) => ({
        reservationId: item.reservationId,
        state,
        path: item.path,
        id: `r-new-${items.length - body.items.length + i}`,
        renamed: false,
        received: 0,
        ...(state === 'rejected' ? { reason: 'too-large', message: 'too large' } : {}),
      })),
    })
  }
  return { routes: { 'POST /reservations/': handler }, items }
}
