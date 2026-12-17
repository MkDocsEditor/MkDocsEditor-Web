import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { createFetchMock } from '@/test/fetchMock'
import { binaryStl } from '@/test/stlCube'

import { MAX_ACTIVE_MODELS, activeModels, closeModel, openModel } from './activeModels'
import { ModelError, clearModels, isModel, loadModel } from './models'

const resource = (fields: Partial<ResourceModel>): ResourceModel => ({
  type: 'resource',
  id: 'r1',
  name: 'teil.stl',
  filesize: 684,
  modtime: '',
  ...fields,
})

function api(routes: Parameters<typeof createFetchMock>[0]) {
  const mock = createFetchMock(routes)
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return mock
}

describe('models', () => {
  afterEach(() => clearModels())

  it('knows STL files, and OpenSCAD files only when the backend renders them', () => {
    expect(isModel(resource({ name: 'a.stl' }))).toBe(true)
    expect(isModel(resource({ name: 'a.scad' }))).toBe(false)
    expect(isModel(resource({ name: 'a.scad', model: true }))).toBe(true)
    expect(isModel(resource({ name: 'a.png' }))).toBe(false)
  })

  it('reads a model from the backend, or an STL file itself from older backends', async () => {
    const mock = api({
      'GET /resource/r1/model/': () => new Response(binaryStl()),
      'GET /resource/r2/content/': () => new Response(binaryStl()),
    })
    expect((await loadModel(resource({ model: true }))).triangles).toBe(12)
    expect((await loadModel(resource({ id: 'r2' }))).triangles).toBe(12)
    expect(mock.requests.map((r) => new URL(r.url).pathname)).toEqual([
      '/resource/r1/model/',
      '/resource/r2/content/',
    ])
  })

  it('says why a model cannot be shown', async () => {
    api({
      'GET /resource/r1/model/': () => new Response('ERROR: syntax error', { status: 422 }),
      'GET /resource/r2/content/': () => new Response('kein stl'),
    })
    await expect(loadModel(resource({ name: 'a.scad', model: true }))).rejects.toMatchObject({
      reason: 'render',
      message: 'ERROR: syntax error',
    })
    await expect(loadModel(resource({ id: 'r2' }))).rejects.toBeInstanceOf(ModelError)
    await expect(loadModel(resource({ filesize: 60 * 1024 * 1024 }))).rejects.toMatchObject({
      reason: 'too-large',
    })
  })

  it('stops the download when it is not wanted any more, and keeps nothing of it', async () => {
    const mock = api({ 'GET /resource/r1/model/': () => new Response(binaryStl()) })
    const item = resource({ model: true })
    const download = new AbortController()
    download.abort()
    await expect(loadModel(item, { signal: download.signal })).rejects.toThrow()
    expect(mock.requests).toHaveLength(1)
    expect(vi.mocked(mock.fetchFn).mock.calls[0]![1]?.signal?.aborted).toBe(true)
    // not kept: the next open downloads it
    await loadModel(item)
    expect(mock.requests).toHaveLength(2)
  })

  it('keeps only the newest revision of a model', async () => {
    const mock = api({ 'GET /resource/r1/model/': () => new Response(binaryStl()) })
    await loadModel(resource({ model: true, modelRevision: '1' }))
    await loadModel(resource({ model: true, modelRevision: '2' }))
    await loadModel(resource({ model: true, modelRevision: '1' }))
    expect(mock.requests).toHaveLength(3)
  })

  it('downloads a model opened again only once', async () => {
    const mock = api({ 'GET /resource/r1/model/': () => new Response(binaryStl()) })
    const item = resource({ model: true })
    await loadModel(item)
    await loadModel(item)
    expect(mock.requests).toHaveLength(1)
  })
})

describe('models of OpenSCAD files', () => {
  afterEach(() => clearModels())

  it('asks for the render each time: it changes with the files it includes', async () => {
    const mock = api({ 'GET /resource/r1/model/': () => new Response(binaryStl()) })
    const scad = resource({ name: 'dose.scad', model: true })
    await loadModel(scad)
    await loadModel(scad)
    expect(mock.requests).toHaveLength(2)
  })
})

describe('activeModels', () => {
  it('keeps only the viewers opened last open', () => {
    for (const key of ['a', 'b', 'c']) openModel(key)
    expect(activeModels.value).toEqual(['b', 'c'].slice(-MAX_ACTIVE_MODELS))
    openModel('b')
    expect(activeModels.value).toEqual(['c', 'b'])
    closeModel('c')
    closeModel('b')
    expect(activeModels.value).toEqual([])
  })
})
