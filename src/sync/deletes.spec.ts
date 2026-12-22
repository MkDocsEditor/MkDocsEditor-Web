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
  retryDelete,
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

/** "Delete anyway", then the runner: what became of the delete. */
async function deleteAnywayAndRun(key: string): Promise<'deleted' | 'conflict'> {
  expect(await deleteAnyway(key)).toBe('queued')
  const run = await runDeletes()
  return run.deleted > 0 ? 'deleted' : 'conflict'
}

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

    expect(await deleteAnywayAndRun(conflict!.key)).toBe('deleted')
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
      'GET /resource/f-1/backlinks/': () => json({ code: 'not-found' }, 404),
      'DELETE /resource/f-1/': () => json({ code: 'not-found' }, 404),
    })
    await queueDelete(file)
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    expect(await ownDeletes()).toEqual([])
  })

  it.each([404, 408])('sends nothing when a proxy answers for the links (%i)', async (status) => {
    const mock = serve({
      'GET /resource/f-1/backlinks/': () => json({ message: 'proxy' }, status),
      'DELETE /resource/f-1/': () => new Response(null, { status: 204 }),
    })
    await queueDelete(file)
    expect(await runDeletes()).toEqual({ deleted: 0, outcome: 'failed' })
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toEqual([])
    expect((await ownDeletes())[0]!.state).toBe('queued')
  })

  it.each([404, 408])('keeps the delete when a proxy answers it (%i)', async (status) => {
    serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-1/': () => json({ message: 'proxy' }, status),
    })
    await queueDelete(file)
    expect(await runDeletes()).toEqual({ deleted: 0, outcome: 'failed' })
    expect((await ownDeletes())[0]!.state).toBe('queued')
  })

  describe('of a file that was moved meanwhile', () => {
    const movedTo = { type: 'resource', id: 'f-2', path: 'Garden/x.jpg', name: 'x.jpg' }
    const moved = () => json({ code: 'not-found', details: { movedTo } }, 404)

    it('follows it, with the version the user saw', async () => {
      const mock = serve({
        'GET /resource/f-1/backlinks/': moved,
        'GET /resource/f-2/backlinks/': () => json({ backlinks: [backlink('p-1', 'Soup.md')] }),
        'DELETE /resource/f-2/': () => new Response(null, { status: 204 }),
      })
      await queueDelete(file)
      expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
      expect(mock.requests.at(-1)!.headers.get('If-Match')).toContain(HASH)
      expect(await ownDeletes()).toEqual([])
    })

    it('checks its links there', async () => {
      serve({
        'GET /resource/f-1/backlinks/': moved,
        'GET /resource/f-2/backlinks/': () => json({ backlinks: [backlink('p-9', 'New.md')] }),
      })
      await queueDelete(file)
      await runDeletes()
      expect((await ownDeletes())[0]).toMatchObject({
        resourceId: 'f-2',
        path: 'Garden/x.jpg',
        state: 'conflict',
        conflict: 'linked',
      })
    })

    it('tries again later when it leads around in a circle', async () => {
      serve({
        'GET /resource/f-1/backlinks/': moved,
        'GET /resource/f-2/backlinks/': () =>
          json({ code: 'not-found', details: { movedTo: { ...movedTo, id: 'f-1' } } }, 404),
      })
      await queueDelete(file)
      expect((await runDeletes()).outcome).toBe('failed')
      expect((await ownDeletes())[0]!.state).toBe('queued')
    })
  })

  it('keeps a file deleted offline that a page links to by now, and names the page', async () => {
    let pages: ReturnType<typeof backlink>[] = []
    const mock = serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: pages }),
      'DELETE /resource/f-1/': () => json({}),
    })
    // offline the links could not be checked
    await queueDelete({ ...file, backlinks: null })
    // someone links it meanwhile
    pages = [backlink('p-7', 'Garden/beds.md')]
    expect(await runDeletes()).toEqual({ deleted: 0, outcome: 'finished' })
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(false)
    const [conflict] = await ownDeletes()
    expect(conflict).toMatchObject({
      state: 'conflict',
      conflict: 'linked',
      newBacklinks: [{ id: 'p-7', path: 'Garden/beds.md' }],
    })
    expect(await deleteAnywayAndRun(conflict!.key)).toBe('deleted')
  })

  it('deletes a file deleted offline that no page links to', async () => {
    serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-1/': () => json({}),
    })
    await queueDelete({ ...file, backlinks: null })
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
  })

  it('takes the pages of the first look as confirmed for the deletes of own copies', async () => {
    const mock = serve({
      'GET /resource/f-1/backlinks/': () =>
        json({ backlinks: [backlink('p-1', 'Kitchen/index.md')] }),
      'DELETE /resource/f-1/': () => json({}),
    })
    await queueDelete({ ...file, backlinks: null, confirmFirstLook: true })
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(true)
  })

  it('keeps the pages of the first look when the version changed meanwhile', async () => {
    const pages = [backlink('p-1', 'Kitchen/index.md')]
    let calls = 0
    serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: pages }),
      'DELETE /resource/f-1/': () =>
        ++calls === 1
          ? json(
              { code: 'precondition-failed', message: 'changed', details: { sha256: OTHER } },
              412,
            )
          : json({}),
    })
    await queueDelete({ ...file, backlinks: null, confirmFirstLook: true })
    await runDeletes()
    const [conflict] = await ownDeletes()
    expect(conflict).toMatchObject({ conflict: 'changed', backlinks: ['p-1'] })
    expect(conflict!.confirmFirstLook).toBeUndefined()
    // "Delete anyway" goes at once: the page of the first look is no new one
    expect(await deleteAnywayAndRun(conflict!.key)).toBe('deleted')
  })

  it('shows a refused delete with its reason, does not hide the file, and goes on', async () => {
    let refuse = true
    serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'GET /resource/f-2/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-1/': () =>
        refuse ? json({ code: 'forbidden', message: 'Readers may not delete.' }, 403) : json({}),
      'DELETE /resource/f-2/': () => json({}),
    })
    await queueDelete(file)
    await queueDelete({ ...file, resourceId: 'f-2', path: 'Kitchen/y.jpg' })
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    const [refused] = await ownDeletes()
    expect(refused).toMatchObject({ resourceId: 'f-1', state: 'error' })
    expect(refused!.message).toContain('Readers may not delete.')

    refuse = false
    expect(await retryDelete(refused!.key)).toBe('queued')
    expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    expect(await ownDeletes()).toEqual([])
  })

  it.each([500, 503, 429, 401])(
    'keeps a delete queued when the server answers %i, for a later try',
    async (status) => {
      let failing = true
      serve({
        'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
        'DELETE /resource/f-1/': () => (failing ? json({ message: 'busy' }, status) : json({})),
      })
      await queueDelete(file)
      expect(await runDeletes()).toEqual({ deleted: 0, outcome: 'failed' })
      expect((await ownDeletes())[0]).toMatchObject({ state: 'queued' })
      failing = false
      expect(await runDeletes()).toEqual({ deleted: 1, outcome: 'finished' })
    },
  )

  it('replaces a delete that stayed when the file is deleted again', async () => {
    serve({
      'GET /resource/f-1/backlinks/': () => json({ backlinks: [] }),
      'DELETE /resource/f-1/': () =>
        json({ code: 'precondition-failed', message: 'changed', details: { sha256: OTHER } }, 412),
    })
    await queueDelete(file)
    await runDeletes()
    const [stayed] = await ownDeletes()
    expect(stayed!.state).toBe('conflict')
    const again = await queueDelete({ ...file, sha256: OTHER })
    expect(await ownDeletes()).toEqual([again])
    expect(again).toMatchObject({ state: 'queued', sha256: OTHER })
  })

  it('queues "Delete anyway" for the runner instead of sending it', async () => {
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
    await runDeletes()
    const [conflict] = await ownDeletes()
    expect(await deleteAnyway(conflict!.key)).toBe('queued')
    // a second click changes nothing
    expect(await deleteAnyway(conflict!.key)).toBe('queued')
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1)
    expect((await ownDeletes())[0]).toMatchObject({ state: 'queued', sha256: OTHER })
  })

  it('queues one delete per file', async () => {
    const first = await queueDelete(file)
    const second = await queueDelete({ ...file, sha256: OTHER })
    expect(second.key).toBe(first.key)
    expect(await ownDeletes()).toHaveLength(1)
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
    expect(await deleteAnywayAndRun(conflict!.key)).toBe('deleted')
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
    expect(await deleteAnywayAndRun(conflict!.key)).toBe('conflict')
    const [again] = await ownDeletes()
    expect(again).toMatchObject({
      conflict: 'linked',
      newBacklinks: [{ id: 'p-3', path: 'Cellar.md' }],
    })
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(false)
    expect(await deleteAnywayAndRun(again!.key)).toBe('deleted')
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
