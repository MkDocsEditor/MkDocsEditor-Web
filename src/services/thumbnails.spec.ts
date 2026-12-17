import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { createFetchMock } from '@/test/fetchMock'

import { clearThumbnails, modelStillUrl, thumbnailUrl } from './thumbnails'

const resource = (fields: Partial<ResourceModel>): ResourceModel => ({
  type: 'resource',
  id: 'r1',
  name: 'teil.stl',
  filesize: 684,
  modtime: 'a',
  model: true,
  thumbnail: true,
  ...fields,
})

let made = 0
function api() {
  const mock = createFetchMock({
    'GET /resource/r1/thumbnail/': () => new Response('png'),
    'GET /resource/r2/thumbnail/': () => new Response('png'),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return mock
}

describe('thumbnails', () => {
  beforeEach(() => {
    made = 0
    URL.createObjectURL = vi.fn(() => `blob:${++made}`)
    URL.revokeObjectURL = vi.fn()
  })
  afterEach(() => clearThumbnails())

  it('keeps the still of an STL file, and revokes it for a newer version', async () => {
    const mock = api()
    expect(await modelStillUrl(resource({}))).toBe('blob:1')
    expect(await modelStillUrl(resource({}))).toBe('blob:1')
    expect(mock.requests).toHaveLength(1)
    expect(await modelStillUrl(resource({ modtime: 'b' }))).toBe('blob:2')
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1'))
  })

  it('asks for the still of an OpenSCAD file each time, and revokes the one it replaces', async () => {
    const mock = api()
    const scad = resource({ name: 'teil.scad' })
    expect(await modelStillUrl(scad)).toBe('blob:1')
    expect(await modelStillUrl(scad)).toBe('blob:2')
    expect(mock.requests).toHaveLength(2)
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1'))
  })

  it('revokes everything on logout', async () => {
    api()
    await modelStillUrl(resource({}))
    await thumbnailUrl(resource({ id: 'r2', name: 'bild.png', model: false }))
    clearThumbnails()
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2))
  })
})
