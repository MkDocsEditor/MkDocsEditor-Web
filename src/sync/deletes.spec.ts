import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'

import {
  deleteAnyway,
  dropDelete,
  memoryDeleteQueue,
  ownDeletes,
  queueDelete,
  runDeletes,
  setDeleteQueue,
} from './deletes'

const HASH = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

function backlink(id: string, path: string) {
  return {
    source: { type: 'document', id, path, name: path },
    kind: 'image',
    line: 1,
    column: 1,
    destination: 'x.jpg',
    anchor: '',
    target: { type: 'resource', id: 'f-1', path: 'Kitchen/x.jpg', name: 'x.jpg' },
    internal: false,
  }
}

function serve(routes: Parameters<typeof createFetchMock>[0]) {
  const mock = createFetchMock(routes)
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return mock
}

const file = { resourceId: 'f-1', path: 'Kitchen/x.jpg', sha256: HASH, backlinks: ['p-1'] }

describe('offline deletes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setDeleteQueue(memoryDeleteQueue())
  })
  afterEach(() => setDeleteQueue(null))

  it('deletes a file only while it has the version the user saw', async () => {
    const mock = serve({
      'GET /resource/f-1/backlinks/': () =>
        json({ backlinks: [backlink('p-1', 'Kitchen/index.md')] }),
      'DELETE /resource/f-1/': () => json({}),
    })
    await queueDelete(file)
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    const sent = mock.requests.find((r) => r.method === 'DELETE')!
    expect(sent.headers.get('If-Match')).toBe(`"sha256:${HASH}"`)
    expect(await ownDeletes()).toEqual([])
  })

  it('keeps a file someone changed meanwhile, and deletes it anyway on request', async () => {
    let calls = 0
    const mock = serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-1/': () =>
        ++calls === 1
          ? json(
              { code: 'precondition-failed', message: 'changed', details: { sha256: OTHER } },
              412,
            )
          : json({}),
    })
    await queueDelete(file)
    expect((await runDeletes()).deleted).toBe(0)
    const [conflict] = await ownDeletes()
    expect(conflict).toMatchObject({ state: 'conflict', conflict: 'changed', currentSha256: OTHER })

    expect(await deleteAnyway(conflict!.key)).toBe('deleted')
    const last = mock.requests.filter((r) => r.method === 'DELETE').at(-1)!
    expect(last.headers.get('If-Match')).toBe(`"sha256:${OTHER}"`)
    expect(await ownDeletes()).toEqual([])
  })

  it('keeps a file more pages link to now, and names them', async () => {
    const mock = serve({
      'GET /resource/f-1/backlinks/': () =>
        json({
          backlinks: [backlink('p-1', 'Kitchen/index.md'), backlink('p-2', 'Garden/beds.md')],
        }),
    })
    await queueDelete(file)
    await runDeletes()
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(false)
    const [conflict] = await ownDeletes()
    expect(conflict).toMatchObject({
      state: 'conflict',
      conflict: 'linked',
      newBacklinks: [{ id: 'p-2', path: 'Garden/beds.md' }],
    })
    await dropDelete(conflict!.key)
    expect(await ownDeletes()).toEqual([])
  })

  it('follows a file that moved, and forgets one that is gone', async () => {
    serve({
      'GET /resource/f-1/backlinks/': () => json({ message: 'moved' }, 404),
      'DELETE /resource/f-1/': () =>
        json(
          {
            message: 'moved',
            details: {
              movedTo: { type: 'resource', id: 'f-2', path: 'Other/x.jpg', name: 'x.jpg' },
            },
          },
          404,
        ),
      'GET /resource/f-2/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-2/': () => json({}),
      'GET /resource/f-3/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-3/': () => json({ message: 'not found' }, 404),
    })
    await queueDelete(file)
    await queueDelete({ ...file, resourceId: 'f-3' })
    expect(await runDeletes()).toEqual({ deleted: 2, outcome: 'finished' })
    expect(await ownDeletes()).toEqual([])
  })

  it('waits while the server cannot be reached', async () => {
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (() => Promise.reject(new TypeError('offline'))) as unknown as typeof fetch,
      }),
    )
    await queueDelete(file)
    expect(await runDeletes()).toEqual({ deleted: 0, outcome: 'offline' })
    expect((await ownDeletes())[0]!.state).toBe('queued')
  })
})
