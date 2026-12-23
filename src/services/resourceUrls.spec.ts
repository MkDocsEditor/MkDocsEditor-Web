import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'

import {
  cachedResourceObjectUrl,
  clearResourceUrls,
  forgetLocalUrl,
  holdVersions,
  isResourceLoaded,
  resourceObjectUrl,
  seedResourceUrl,
  setLocalBytes,
} from './resourceUrls'

const staged: ResourceModel = {
  type: 'resource',
  id: 'staged:r-1',
  name: 'neu.png',
  path: 'neu.png',
  filesize: 3,
  modtime: '2026-12-21T10:00:00Z',
  pending: { reservationId: 'r-1', state: 'uploading' },
}

describe('resource URLs', () => {
  afterEach(() => {
    clearResourceUrls()
    setLocalBytes(null)
  })

  it('lets go of the URL of a file of this browser once it is uploaded or given up', async () => {
    const revoke = vi.fn()
    URL.createObjectURL = vi.fn(() => 'blob:1')
    URL.revokeObjectURL = revoke
    setLocalBytes(async () => new Blob(['abc']))
    expect(await resourceObjectUrl(staged)).toBe('blob:1')
    expect(cachedResourceObjectUrl(staged)).toBeDefined()
    expect(isResourceLoaded(staged)).toBe(true)
    expect(isResourceLoaded({ ...staged, pending: undefined })).toBe(false)
    forgetLocalUrl('r-1')
    expect(cachedResourceObjectUrl(staged)).toBeUndefined()
    expect(isResourceLoaded(staged)).toBe(false)
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:1'))
  })

  describe('versions of a file', () => {
    const file = (name: string, version: number, id = 'r-1'): ResourceModel => ({
      type: 'resource',
      id,
      name,
      filesize: version,
      modtime: `2026-12-21T10:00:${String(version).padStart(2, '0')}Z`,
    })
    const url = (version: number) => `blob:${version}`
    let revoked: string[] = []

    beforeEach(() => {
      vi.useFakeTimers()
      revoked = []
      // the size of the bytes is the version
      URL.createObjectURL = vi.fn((blob: Blob) => url(blob.size))
      URL.revokeObjectURL = (u) => void revoked.push(u)
    })
    afterEach(() => {
      clearResourceUrls()
      vi.useRealTimers()
    })
    const load = (name: string, version: number) =>
      seedResourceUrl(file(name, version), new Blob([new Uint8Array(version)]))
    const here = (name: string, versions: number[]) =>
      versions.filter((version) => isResourceLoaded(file(name, version)))

    it.each(['Liste.txt', 'Halter.stl', 'Fotos.zip'])(
      'keeps only the newest of %s',
      async (name) => {
        for (const version of [1, 2, 3]) load(name, version)
        expect(here(name, [1, 2, 3])).toEqual([3])
        // a download that just started can still read them
        await vi.advanceTimersByTimeAsync(5_000)
        expect(revoked).toEqual([])
        await vi.advanceTimersByTimeAsync(10_000)
        expect(revoked).toEqual([url(1), url(2)])
      },
    )

    it.each(['Bild.png', 'Plan.pdf', 'Film.mp4', 'Lied.mp3'])(
      'keeps the version before the newest of %s, which a view may show',
      async (name) => {
        for (const version of [1, 2, 3]) load(name, version)
        expect(here(name, [1, 2, 3])).toEqual([2, 3])
        await vi.advanceTimersByTimeAsync(15_000)
        expect(revoked).toEqual([url(1)])
      },
    )

    it('keeps the version of the server while a newer one is only staged', () => {
      load('Liste.txt', 1)
      seedResourceUrl(
        { ...file('Liste.txt', 2), pending: { reservationId: 'r-9', state: 'staged' } },
        new Blob(['ab']),
      )
      expect(here('Liste.txt', [1])).toEqual([1])
    })

    it('keeps older versions while something needs them', async () => {
      load('Liste.txt', 1)
      const release = holdVersions(file('Liste.txt', 1))
      const second = holdVersions(file('Liste.txt', 1))
      load('Liste.txt', 2)
      release()
      release()
      expect(here('Liste.txt', [1, 2])).toEqual([1, 2])
      second()
      expect(here('Liste.txt', [1, 2])).toEqual([2])
      await vi.advanceTimersByTimeAsync(15_000)
      expect(revoked).toEqual([url(1)])
    })

    it('revokes all at once at sign-out, also those about to go', async () => {
      load('Liste.txt', 1)
      load('Liste.txt', 2)
      await vi.advanceTimersByTimeAsync(1)
      clearResourceUrls()
      await vi.advanceTimersByTimeAsync(0)
      expect([...revoked].sort()).toEqual([url(1), url(2)])
      // and only once
      await vi.advanceTimersByTimeAsync(15_000)
      expect(revoked).toHaveLength(2)
    })

    it('keeps the version here when a newer one does not load', async () => {
      load('Liste.txt', 1)
      const fetchFn = () => Promise.reject(new TypeError('offline'))
      setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn }))
      await expect(resourceObjectUrl(file('Liste.txt', 2))).rejects.toThrow()
      expect(here('Liste.txt', [1, 2])).toEqual([1])
    })
  })
})
