import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResourceModel } from '@/api'

import {
  cachedResourceObjectUrl,
  clearResourceUrls,
  forgetLocalUrl,
  isResourceLoaded,
  resourceObjectUrl,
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
})
