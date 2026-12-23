import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { MockInstance } from 'vitest'

import { ApiError } from '@/api'
import type { SocketLike } from '@/sync/socket'

import { connectEvents } from './events'
import type { OnlineUser } from './events'

class FakeSocket implements SocketLike {
  readyState = 0
  sent: Record<string, unknown>[] = []
  closedWith: number | null = null
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason?: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null

  constructor(readonly url: string) {}

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }
  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }
  close(code = 1000): void {
    if (this.readyState === 3) return
    this.closedWith = code
    this.readyState = 3
    this.onclose?.({ code })
  }
}

describe('connectEvents', () => {
  let random: MockInstance<() => number>
  beforeEach(() => {
    vi.useFakeTimers()
    // the whole backoff
    random = vi.spyOn(Math, 'random').mockReturnValue(0)
  })
  afterEach(() => {
    random.mockRestore()
    vi.useRealTimers()
  })

  function setup(wsTicket = vi.fn(async (): Promise<{ ticket: string }> => ({ ticket: 't-1' }))) {
    const sockets: FakeSocket[] = []
    const onTreeChanged = vi.fn()
    let online = new Map<string, OnlineUser[]>()
    const onUnauthorized = vi.fn()
    const onConnectionChanged = vi.fn()
    const onPinsChanged = vi.fn()
    const onFeedChanged = vi.fn()
    const onReservationsChanged = vi.fn()
    const connection = connectEvents({
      onReservationsChanged,
      onPinsChanged,
      onFeedChanged,
      onConnectionChanged,
      wsTicket,
      wsUrl: (path) => `ws://b${path}`,
      createSocket: (url) => {
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      },
      clientName: 'test',
      onTreeChanged,
      onOnline: (map) => (online = map),
      onUnauthorized,
    })
    return {
      sockets,
      onTreeChanged,
      online: () => online,
      onUnauthorized,
      onConnectionChanged,
      onPinsChanged,
      onFeedChanged,
      onReservationsChanged,
      connection,
      wsTicket,
    }
  }

  it('reports a lost connection only after it worked, and when it works again', async () => {
    const { sockets, onConnectionChanged } = setup()
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]!.open()
    sockets[0]!.close()
    expect(onConnectionChanged).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_000)
    sockets[1]!.open()
    sockets[1]!.receive({ type: 'online', documents: [] })
    sockets[1]!.receive({ type: 'online', documents: [] })
    expect(onConnectionChanged.mock.calls).toEqual([[true]])

    sockets[1]!.close()
    expect(onConnectionChanged.mock.calls).toEqual([[true], [false]])
  })

  it('passes changes of pins, of the feed and of the files waiting for upload on', async () => {
    const { sockets, onPinsChanged, onFeedChanged, onReservationsChanged } = setup()
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]!.open()
    sockets[0]!.receive({ type: 'pins-changed' })
    sockets[0]!.receive({ type: 'feed-changed' })
    sockets[0]!.receive({ type: 'reservations-changed' })
    expect(onPinsChanged).toHaveBeenCalledTimes(1)
    expect(onFeedChanged).toHaveBeenCalledTimes(1)
    expect(onReservationsChanged).toHaveBeenCalledTimes(1)
  })

  it('says hello with a ticket and reloads the tree on connect and on changes', async () => {
    const { sockets, onTreeChanged, online, connection } = setup()
    await vi.advanceTimersByTimeAsync(0)
    const socket = sockets[0]!
    expect(socket.url).toBe('ws://b/events/ws/')
    socket.open()
    expect(socket.sent[0]).toEqual({ type: 'hello', ticket: 't-1', client: 'test' })
    expect(onTreeChanged).toHaveBeenCalledTimes(1)

    socket.receive({
      type: 'online',
      documents: [
        { documentId: 'd-1', users: [{ username: 'anna', displayName: 'Anna', color: '#123' }] },
        { documentId: 'd-2', users: [{ username: 'ben', displayName: '' }] },
      ],
    })
    expect(connection.connected).toBe(true)
    expect(online().get('d-1')).toEqual([{ username: 'anna', displayName: 'Anna', color: '#123' }])
    expect(online().get('d-2')?.[0]?.displayName).toBe('ben')

    socket.receive({
      type: 'online',
      documents: [
        {
          documentId: 'd-1',
          users: [{ username: 'anna', displayName: 'Anna', accountId: 'a-1', avatar: 'ff00' }],
        },
      ],
    })
    expect(online().get('d-1')?.[0]).toMatchObject({ accountId: 'a-1', avatar: 'ff00' })

    socket.receive({ type: 'tree-changed' })
    expect(onTreeChanged).toHaveBeenCalledTimes(2)
    connection.close()
    expect(socket.closedWith).toBe(1000)
  })

  it('sends heartbeats and reconnects after silence, then reloads the tree again', async () => {
    const { sockets, onTreeChanged, online, connection } = setup()
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]!.open()
    sockets[0]!.receive({ type: 'online', documents: [{ documentId: 'd', users: [] }] })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sockets[0]!.sent.some((m) => m.type === 'heartbeat')).toBe(true)
    // the server goes silent
    await vi.advanceTimersByTimeAsync(15_000)
    expect(sockets[0]!.closedWith).toBe(4008)
    expect(online().size).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sockets).toHaveLength(2)
    sockets[1]!.open()
    expect(onTreeChanged).toHaveBeenCalledTimes(2)
    connection.close()
  })

  it('backs off while the server is unreachable', async () => {
    const { sockets, connection } = setup()
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]!.close(1006)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sockets).toHaveLength(2)
    sockets[1]!.close(1006)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sockets).toHaveLength(3)
    connection.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(3)
  })

  it('gives up when the credentials are refused', async () => {
    const wsTicket = vi.fn(async () =>
      Promise.reject(Object.assign(new Error('401'), { isUnauthorized: true })),
    )
    const { sockets, onUnauthorized } = setup(wsTicket)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(0)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(wsTicket).toHaveBeenCalledTimes(1)
  })

  describe('staying connected', () => {
    const open = async (fixture: ReturnType<typeof setup>) => {
      await vi.advanceTimersByTimeAsync(0)
      fixture.sockets.at(-1)!.open()
      fixture.sockets.at(-1)!.receive({ type: 'online', documents: [] })
    }

    it('answers server messages with heartbeats while its timers do not run', async () => {
      // like a background tab: timers are throttled, websocket messages still arrive
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as never)
      const fixture = setup()
      await open(fixture)
      setIntervalSpy.mockRestore()
      const socket = fixture.sockets[0]!
      const heartbeats = () => socket.sent.filter((m) => m.type === 'heartbeat')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(heartbeats()).toHaveLength(0)
      socket.receive({ type: 'heartbeat' })
      expect(heartbeats()).toHaveLength(1)
      socket.receive({ type: 'heartbeat' })
      expect(heartbeats()).toHaveLength(1)
      fixture.connection.close()
    })

    it('reconnects after silence without waiting for the browser to close the socket', async () => {
      const fixture = setup()
      await open(fixture)
      const dead = fixture.sockets[0]!
      dead.close = () => undefined // the close handshake never finishes
      await vi.advanceTimersByTimeAsync(16_000 + 1_000)
      expect(fixture.sockets).toHaveLength(2)
      expect(fixture.online().size).toBe(0)
      fixture.connection.close()
    })

    it('gives up on a ticket request that hangs', async () => {
      const wsTicket = vi
        .fn(async () => ({ ticket: 't' }))
        .mockImplementationOnce(() => new Promise<never>(() => undefined))
      const fixture = setup(wsTicket)
      await vi.advanceTimersByTimeAsync(9_000)
      expect(wsTicket).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(3_100)
      expect(wsTicket).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.sockets).toHaveLength(1)
      fixture.connection.close()
    })

    it('gives up on a socket that never opens and ignores it afterwards', async () => {
      const fixture = setup()
      await vi.advanceTimersByTimeAsync(0)
      const stuck = fixture.sockets[0]!
      await vi.advanceTimersByTimeAsync(12_100)
      expect(fixture.sockets).toHaveLength(2)
      expect(stuck.closedWith).not.toBeNull()
      fixture.sockets[1]!.open()
      const before = fixture.onTreeChanged.mock.calls.length
      stuck.open()
      stuck.receive({ type: 'tree-changed' })
      expect(fixture.onTreeChanged).toHaveBeenCalledTimes(before)
      expect(stuck.sent).toEqual([])
      fixture.connection.close()
    })

    it('limits attempts started by the page coming back', async () => {
      const fixture = setup()
      await open(fixture)
      fixture.sockets[0]!.close(1006)
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.sockets).toHaveLength(1)
      // the first attempt was a moment ago, and new attempts are limited to one per 2 s
      await vi.advanceTimersByTimeAsync(100)
      globalThis.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.sockets).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(fixture.sockets).toHaveLength(2)
      fixture.connection.close()
    })

    it('a long backoff ends when the page comes back', async () => {
      const fixture = setup(vi.fn(async () => Promise.reject(new Error('down'))))
      await vi.advanceTimersByTimeAsync(20_000)
      const wsTicket = fixture.wsTicket
      wsTicket.mockImplementation(async () => ({ ticket: 't-2' }))
      const calls = wsTicket.mock.calls.length
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(wsTicket.mock.calls.length).toBe(calls + 1)
      fixture.connection.close()
    })

    it('reconnects at once when the network is back, right after a failed attempt', async () => {
      const fixture = setup(vi.fn(async () => Promise.reject(new Error('down'))))
      // attempts at 0, 1, 3, 8 and 18 s; the next one is 30 s later
      await vi.advanceTimersByTimeAsync(18_500)
      const calls = fixture.wsTicket.mock.calls.length
      fixture.wsTicket.mockImplementation(async () => ({ ticket: 't-2' }))
      globalThis.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.wsTicket.mock.calls.length).toBe(calls + 1)
      expect(fixture.sockets).toHaveLength(1)
      fixture.connection.close()
    })

    it('replaces an attempt that hangs since before the network was back', async () => {
      const wsTicket = vi
        .fn(async () => ({ ticket: 't' }))
        .mockImplementationOnce(() => new Promise<never>(() => undefined))
      const fixture = setup(wsTicket)
      await vi.advanceTimersByTimeAsync(100)
      globalThis.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(400)
      expect(wsTicket).toHaveBeenCalledTimes(2)
      expect(fixture.sockets).toHaveLength(1)
      fixture.connection.close()
    })

    it('tries again at once when an attempt from before fails after the network was back', async () => {
      const fixture = setup(
        vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 200))
          throw new Error('down')
        }),
      )
      await vi.advanceTimersByTimeAsync(100)
      globalThis.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(400)
      expect(fixture.wsTicket).toHaveBeenCalledTimes(2)
      fixture.connection.close()
    })

    it('leaves an attempt alone that got its socket right after the network was back', async () => {
      const fixture = setup()
      globalThis.dispatchEvent(new Event('online'))
      await open(fixture)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(fixture.sockets).toHaveLength(1)
      expect(fixture.sockets[0]!.closedWith).toBeNull()
      fixture.connection.close()
    })

    it.each([
      ['fail', () => Promise.reject(new Error('down'))],
      ['hang', () => new Promise<never>(() => undefined)],
    ])('a network that comes and goes starts few attempts that %s', async (_how, answer) => {
      const fixture = setup(vi.fn(answer))
      for (let i = 0; i < 20; i++) {
        globalThis.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(100)
      }
      // one at the start, then one every 500 ms
      expect(fixture.wsTicket).toHaveBeenCalledTimes(5)
      fixture.connection.close()
    })

    it('waits as long as the server asks, also when the network is back', async () => {
      const wsTicket = vi
        .fn(async () => ({ ticket: 't' }))
        .mockRejectedValueOnce(new ApiError('slow down', 429, 'rate-limited', {}, 20))
      const fixture = setup(wsTicket)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(wsTicket).toHaveBeenCalledTimes(1)
      globalThis.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(9_900)
      expect(wsTicket).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(100)
      expect(wsTicket).toHaveBeenCalledTimes(2)
      fixture.connection.close()
    })

    it.each([
      ['a failed attempt', new Error('down')],
      ['a server that asked to wait', new ApiError('slow down', 429, 'rate-limited', {}, 20)],
    ])('reconnects at once after %s when the clock was set back', async (_after, error) => {
      const wsTicket = vi.fn(async () => ({ ticket: 't' })).mockRejectedValue(error)
      const fixture = setup(wsTicket)
      await vi.advanceTimersByTimeAsync(500)
      expect(wsTicket).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() - 3_600_000)
      globalThis.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(wsTicket).toHaveBeenCalledTimes(2)
      fixture.connection.close()
    })

    it('notices a silent server also after the clock was set back', async () => {
      const fixture = setup()
      await open(fixture)
      vi.setSystemTime(Date.now() - 3_600_000)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fixture.wsTicket.mock.calls.length).toBeGreaterThan(1)
      fixture.connection.close()
    })

    it('a wrong Retry-After neither ends the connection nor floods the server', async () => {
      const wsTicket = vi
        .fn(async () => ({ ticket: 't' }))
        .mockRejectedValue(new ApiError('slow down', 429, 'rate-limited', {}, 3_000_000))
      const fixture = setup(wsTicket)
      await vi.advanceTimersByTimeAsync(299_000)
      expect(wsTicket).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(wsTicket).toHaveBeenCalledTimes(2)
      fixture.connection.close()
    })

    it('a page coming back right after an attempt waits 2 s, not the long backoff', async () => {
      const fixture = setup(vi.fn(async () => Promise.reject(new Error('down'))))
      await vi.advanceTimersByTimeAsync(18_100)
      const calls = fixture.wsTicket.mock.calls.length
      globalThis.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(1_800)
      expect(fixture.wsTicket.mock.calls.length).toBe(calls)
      await vi.advanceTimersByTimeAsync(200)
      expect(fixture.wsTicket.mock.calls.length).toBe(calls + 1)
      fixture.connection.close()
    })

    it('backs off while the server is down, a random part shorter', async () => {
      random.mockReturnValue(0.5)
      const fixture = setup(vi.fn(async () => Promise.reject(new Error('down'))))
      const start = Date.now()
      const at: number[] = []
      fixture.wsTicket.mockImplementation(async () => {
        at.push(Date.now() - start)
        throw new Error('down')
      })
      await vi.advanceTimersByTimeAsync(40_000)
      // three quarters of 1, 2, 5, 10 and 30 s
      expect(at).toEqual([750, 2_250, 6_000, 13_500, 36_000])
      fixture.connection.close()
    })

    it('a page coming back drops a socket that has been silent too long', async () => {
      const fixture = setup()
      await open(fixture)
      await vi.advanceTimersByTimeAsync(8_500)
      expect(fixture.sockets).toHaveLength(1)
      globalThis.dispatchEvent(new Event('focus'))
      expect(fixture.sockets[0]!.closedWith).not.toBeNull()
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.sockets).toHaveLength(2)
      fixture.connection.close()
    })

    it('stops watching the page when closed', async () => {
      const fixture = setup()
      await open(fixture)
      fixture.connection.close()
      await vi.advanceTimersByTimeAsync(3_000)
      globalThis.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.sockets).toHaveLength(1)
    })
  })

  it('reports the number of waiting access requests', async () => {
    const sockets: FakeSocket[] = []
    const onAccessRequests = vi.fn()
    const connection = connectEvents({
      wsTicket: async () => ({ ticket: 't' }),
      wsUrl: (path) => `ws://b${path}`,
      createSocket: (url) => {
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      },
      clientName: 'test',
      onTreeChanged: vi.fn(),
      onOnline: vi.fn(),
      onAccessRequests,
    })
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]!.open()
    sockets[0]!.receive({ type: 'access-requests', pending: 2 })
    sockets[0]!.receive({ type: 'access-requests' })
    expect(onAccessRequests.mock.calls).toEqual([[2]])
    connection.close()
  })

  it('tries again when the browser refuses to open the websocket', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const sockets: FakeSocket[] = []
    let refuse = true
    const connection = connectEvents({
      wsTicket: async () => ({ ticket: 't' }),
      wsUrl: (path) => `ws://b${path}`,
      createSocket: (url) => {
        if (refuse) throw new DOMException('insecure', 'SecurityError')
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      },
      clientName: 'test',
      onTreeChanged: vi.fn(),
      onOnline: vi.fn(),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(error).toHaveBeenCalledOnce()
    refuse = false
    await vi.advanceTimersByTimeAsync(3_000)
    expect(sockets).toHaveLength(1)
    connection.close()
    error.mockRestore()
  })
})
