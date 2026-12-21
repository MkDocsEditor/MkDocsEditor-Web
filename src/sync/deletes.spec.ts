import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import { installLocks } from '@/test/locks'

import {
  deleteAnyway,
  dropDelete,
  memoryDeleteQueue,
  ownDeletes,
  queueDelete,
  runDeletes,
  setDeleteQueue,
  UnknownVersionError,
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

  it('forgets a file that is gone already', async () => {
    serve({
      'GET /resource/f-1/backlinks/': () => json({ message: 'not found' }, 404),
      'DELETE /resource/f-1/': () => json({ message: 'not found' }, 404),
    })
    await queueDelete(file)
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    expect(await ownDeletes()).toEqual([])
  })

  it('takes the pages linking to it now as confirmed when they were not known', async () => {
    const mock = serve({
      'GET /resource/f-1/backlinks/': () =>
        json({ backlinks: [backlink('p-1', 'Kitchen/index.md')] }),
      'DELETE /resource/f-1/': () => json({}),
    })
    await queueDelete({ ...file, backlinks: null })
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(true)
  })

  it('reads the version there now when the server does not say it', async () => {
    const bytes = new TextEncoder().encode('neu')
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    let calls = 0
    const mock = serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'GET /resource/f-1/content/': () => new Response(bytes),
      'DELETE /resource/f-1/': () =>
        ++calls === 1
          ? json({ code: 'precondition-failed', message: 'changed', details: {} }, 412)
          : json({}),
    })
    await queueDelete(file)
    await runDeletes()
    const [conflict] = await ownDeletes()
    expect(conflict).toMatchObject({ conflict: 'changed', currentSha256: hash })
    expect(await deleteAnyway(conflict!.key)).toBe('deleted')
    const last = mock.requests.filter((r) => r.method === 'DELETE').at(-1)!
    expect(last.headers.get('If-Match')).toBe(`"sha256:${hash}"`)
  })

  it('refuses "Delete anyway" when the version there now cannot be told', async () => {
    serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'GET /resource/f-1/content/': () => json({ message: 'boom' }, 500),
      'DELETE /resource/f-1/': () =>
        json({ code: 'precondition-failed', message: 'changed', details: {} }, 412),
    })
    await queueDelete(file)
    await runDeletes()
    const [conflict] = await ownDeletes()
    expect(conflict!.currentSha256).toBeUndefined()
    await expect(deleteAnyway(conflict!.key)).rejects.toThrow(UnknownVersionError)
  })

  it('looks at the links again for "Delete anyway": pages added since keep it', async () => {
    let pages = [backlink('p-1', 'Kitchen/index.md'), backlink('p-2', 'Garden/beds.md')]
    const mock = serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: pages }),
      'DELETE /resource/f-1/': () => json({}),
    })
    await queueDelete(file)
    await runDeletes()
    pages = [...pages, backlink('p-3', 'Cellar.md')]
    const [conflict] = await ownDeletes()
    expect(await deleteAnyway(conflict!.key)).toBe('conflict')
    const [again] = await ownDeletes()
    expect(again).toMatchObject({
      conflict: 'linked',
      newBacklinks: [{ id: 'p-3', path: 'Cellar.md' }],
    })
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(false)
    expect(await deleteAnyway(again!.key)).toBe('deleted')
  })

  it('leaves the deletes to the tab that runs them', async () => {
    const installed = installLocks()
    try {
      serve({})
      await queueDelete(file)
      const release = installed.locks.hold('mkdocseditor-delete-runner')
      expect(await runDeletes()).toEqual({ deleted: 0, outcome: 'busy' })
      release()
    } finally {
      installed.uninstall()
    }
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
