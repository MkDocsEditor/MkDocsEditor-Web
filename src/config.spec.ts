import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'

import { getConfig, loadConfig, parseConfig } from './config'

const defaults = { backendUrl: 'http://default:7413' }

describe('parseConfig', () => {
  it('uses the defaults for missing or empty values', () => {
    expect(parseConfig({}, defaults)).toEqual(defaults)
    expect(parseConfig({ backendUrl: '  ' }, defaults)).toEqual(defaults)
    expect(parseConfig(null, defaults)).toEqual(defaults)
    expect(parseConfig('garbage', defaults)).toEqual(defaults)
  })

  it('strips trailing slashes and whitespace', () => {
    expect(parseConfig({ backendUrl: ' https://api.example.com// ' }, defaults)).toEqual({
      backendUrl: 'https://api.example.com',
    })
  })

  it('ignores values that are not strings', () => {
    expect(parseConfig({ backendUrl: 42 }, defaults)).toEqual(defaults)
  })

  it('takes a path as the backend on the origin of the app', () => {
    const origin = window.location.origin
    expect(parseConfig({ backendUrl: '/api/' }, defaults).backendUrl).toBe(`${origin}/api`)
    expect(parseConfig({}, { backendUrl: '/api' }).backendUrl).toBe(`${origin}/api`)
    expect(parseConfig({ backendUrl: 'https://wiki.example.com/api' }, defaults).backendUrl).toBe(
      'https://wiki.example.com/api',
    )
  })
})

describe('loadConfig', () => {
  const sameOrigin = `${window.location.origin}/api`
  const answer = (backendUrl: string) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ backendUrl }), { status: 200 }))
  const failures: [string, () => typeof fetch][] = [
    ['missing', () => vi.fn().mockResolvedValue(new Response('{}', { status: 404 }))],
    ['not JSON', () => vi.fn().mockResolvedValue(new Response('<html>', { status: 200 }))],
    ['not reachable', () => vi.fn().mockRejectedValue(new Error('offline'))],
  ]

  let warn: MockInstance<typeof console.warn>
  beforeEach(() => {
    localStorage.clear()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  it('reads config.json', async () => {
    const fetchFn = answer('https://api.example.com/')
    const config = await loadConfig(fetchFn)
    expect(fetchFn).toHaveBeenCalledWith(
      '/config.json',
      expect.objectContaining({ cache: 'no-store' }),
    )
    expect(config.backendUrl).toBe('https://api.example.com')
    expect(getConfig()).toEqual(config)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(failures)('uses the last config of this browser when it is %s', async (_, fails) => {
    await loadConfig(answer('https://api.example.com'))
    await loadConfig(fails())
    expect(getConfig().backendUrl).toBe('https://api.example.com')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it.each(failures)('uses /api of the same origin without a last one (%s)', async (_, fails) => {
    await loadConfig(fails())
    expect(getConfig().backendUrl).toBe(sameOrigin)
  })

  it('uses /api of the same origin when the last one is broken', async () => {
    localStorage.setItem('mkdocseditor.config:/', '{nope')
    await loadConfig(failures[0]![1]())
    expect(getConfig().backendUrl).toBe(sameOrigin)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('does not wait for a server that never answers', async () => {
    await loadConfig(answer('https://api.example.com'))
    const limit = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
    const hangs = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error)),
        ),
    )
    const loading = loadConfig(hangs)
    expect(timeout.mock.calls[0]![0]).toBeLessThanOrEqual(5_000)
    limit.abort(new DOMException('too slow', 'TimeoutError'))
    expect((await loading).backendUrl).toBe('https://api.example.com')
  })

  it('waits without a last config: the defaults may be wrong here', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchFn = answer('https://api.example.com')
    await loadConfig(fetchFn)
    expect(timeout).not.toHaveBeenCalled()
    expect(fetchFn.mock.calls[0]![1]).not.toHaveProperty('signal')
  })

  it('works in a browser that stores nothing', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    await loadConfig(answer('https://api.example.com'))
    expect(getConfig().backendUrl).toBe('https://api.example.com')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
