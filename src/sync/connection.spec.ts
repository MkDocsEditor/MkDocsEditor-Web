import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api'

import { createConnection } from './connection'
import type { SocketLike } from './socket'

/** A socket the server never opens by itself. */
class IdleSocket implements SocketLike {
  readyState = 0
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  send = vi.fn()
  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }
  close(): void {
    this.readyState = 3
  }
}

const down = () => Promise.reject(new ApiError('Server unreachable', 0))
const hang = () => new Promise<never>(() => undefined)
const fire = (event: string) => globalThis.dispatchEvent(new Event(event))

describe('the connection of a page', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // the whole backoff
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })
  const stops: (() => void)[] = []
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function setup(
    wsTicket = vi.fn(async () => ({ ticket: 't', expiresAt: '' })),
    beforeConnect: () => Promise<void> = () => Promise.resolve(),
  ) {
    const sockets: IdleSocket[] = []
    const connection = createConnection({
      documentId: () => 'd-1',
      api: { wsTicket, wsUrl: (path) => `ws://b${path}` },
      createSocket: () => {
        const socket = new IdleSocket()
        sockets.push(socket)
        return socket
      },
      timing: {
        heartbeatMs: 5_000,
        timeoutMs: 15_000,
        doubtMs: 8_000,
        connectTimeoutMs: 10_000,
        retryNowMs: 2_000,
        onlineRetryMs: 500,
        slowAttemptMs: 5_000,
        backoffMs: [60_000],
      },
      hasDocument: () => true,
      beforeConnect,
      hello: () => ({}),
      onState: () => undefined,
      onNewSocket: () => undefined,
      onMessage: () => true,
      onClose: () => connection.scheduleReconnect(),
      onSignedOut: () => undefined,
      onUpgradeRefused: () => undefined,
    })
    stops.push(() => connection.stop(true))
    void connection.start({ onHidden: () => undefined })
    return { connection, sockets, wsTicket }
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  it('reconnects at once when the network is back, after a failed attempt', async () => {
    const { wsTicket } = setup(vi.fn(down))
    await pass(600)
    fire('online')
    await pass(0)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('a page coming back right after an attempt waits 2 s, not the long backoff', async () => {
    const { wsTicket } = setup(vi.fn(down))
    await pass(600)
    fire('focus')
    await pass(1_300)
    expect(wsTicket).toHaveBeenCalledTimes(1)
    await pass(100)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['fail', down],
    ['hang', hang],
  ])('a network that comes and goes starts few attempts that %s', async (_how, answer) => {
    const { wsTicket } = setup(vi.fn(answer))
    for (let i = 0; i < 20; i++) {
      fire('online')
      await pass(100)
    }
    // one at the start, then one every 500 ms
    expect(wsTicket).toHaveBeenCalledTimes(5)
  })

  it('replaces an attempt that hangs since before the network was back', async () => {
    const { sockets } = setup(
      vi.fn(async () => ({ ticket: 't', expiresAt: '' })).mockImplementationOnce(hang),
    )
    await pass(100)
    fire('online')
    await pass(400)
    expect(sockets).toHaveLength(1)
  })

  it('tries again at once when an attempt from before fails after the network was back', async () => {
    const { wsTicket } = setup(
      vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return down()
      }),
    )
    await pass(100)
    fire('online')
    await pass(400)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('leaves an attempt alone that got through right after the network was back', async () => {
    const { sockets } = setup()
    fire('online')
    await pass(0)
    sockets[0]!.open()
    await pass(1_000)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.readyState).toBe(1)
  })

  it('waits as long as the server asks, also when the network is back', async () => {
    const wsTicket = vi
      .fn(async () => ({ ticket: 't', expiresAt: '' }))
      .mockRejectedValueOnce(new ApiError('slow down', 429, 'rate-limited', {}, 20))
    setup(wsTicket)
    await pass(10_000)
    fire('online')
    await pass(9_900)
    expect(wsTicket).toHaveBeenCalledTimes(1)
    await pass(100)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('reconnects at once when the network is back, also after the clock was set back', async () => {
    const { wsTicket } = setup(vi.fn(down))
    await pass(1_000)
    vi.setSystemTime(Date.now() - 3_600_000)
    fire('online')
    await pass(0)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('forgets how long the server asked to wait when the clock was set back', async () => {
    const wsTicket = vi
      .fn(async () => ({ ticket: 't', expiresAt: '' }))
      .mockRejectedValueOnce(new ApiError('slow down', 429, 'rate-limited', {}, 20))
    setup(wsTicket)
    await pass(1_000)
    vi.setSystemTime(Date.now() - 3_600_000)
    fire('online')
    await pass(0)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('notices a silent server also after the clock was set back', async () => {
    const { sockets, wsTicket } = setup()
    await pass(0)
    sockets[0]!.open()
    vi.setSystemTime(Date.now() - 3_600_000)
    await pass(90_000)
    expect(wsTicket.mock.calls.length).toBeGreaterThan(1)
  })

  it('a wrong Retry-After neither ends the connection nor floods the server', async () => {
    const wsTicket = vi.fn(() =>
      Promise.reject(new ApiError('slow down', 429, 'rate-limited', {}, 3_000_000)),
    )
    setup(wsTicket)
    await pass(299_000)
    expect(wsTicket).toHaveBeenCalledTimes(1)
    await pass(1_000)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('typing does not stop attempts on a slow connection', async () => {
    const slow = () =>
      new Promise<{ ticket: string; expiresAt: string }>((resolve) =>
        setTimeout(() => resolve({ ticket: 't', expiresAt: '' }), 3_000),
      )
    const { connection, sockets, wsTicket } = setup(vi.fn(slow))
    for (let i = 0; i < 40; i++) {
      connection.check(false)
      await pass(100)
    }
    expect(wsTicket).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(1)
    sockets[0]!.open()
    connection.check(false)
    expect(sockets[0]!.readyState).toBe(1)
  })

  it('typing replaces an attempt that hangs, before it times out', async () => {
    const { connection, wsTicket } = setup(vi.fn(hang))
    await pass(4_900)
    connection.check(false)
    expect(wsTicket).toHaveBeenCalledTimes(1)
    await pass(100)
    connection.check(false)
    await pass(0)
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })
})
