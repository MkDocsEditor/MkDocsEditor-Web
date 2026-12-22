import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ReservationResult, SectionModel } from '@/api'
import { memoryPageQueue, pageQueue, setPageQueue } from '@/sync/pageQueue'
import { currentOwner } from '@/sync/uploads'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'

import { useLocalPagesStore } from './localPages'
import { usePagesStore } from './pages'
import { useTreeStore } from './tree'

type Answer = Partial<ReservationResult>

/** A server that answers registered folders with `answer`, and sends `tree`. */
function backend(tree: () => SectionModel, answer: (path: string) => Answer = () => ({})) {
  let calls = 0
  const mock = createFetchMock({
    'GET /section/': () => json(tree()),
    'GET /reservations/': () => json([]),
    'POST /reservations/': (request) => {
      calls++
      const { items } = JSON.parse(String(request.body)) as {
        items: { reservationId: string; path: string }[]
      }
      return json({
        results: items.map((item) => ({
          reservationId: item.reservationId,
          state: 'done',
          path: item.path,
          id: item.reservationId,
          ...answer(item.path),
        })),
      })
    },
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return { calls: () => calls }
}

const names = (section: SectionModel | null) => section?.subsections.map((s) => s.name)

describe('pages and folders of this browser', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setPageQueue(memoryPageQueue())
  })
  afterEach(() => {
    vi.useRealTimers()
    setPageQueue(null)
  })

  it('discarding waits for the answer of the server also when the network changes', async () => {
    let requests = 0
    let lost = false
    const mock = createFetchMock({
      'GET /section/': () => json(sampleTree()),
      'GET /reservations/': () => json([]),
      'POST /reservations/': async (request) => {
        requests++
        if (lost)
          await new Promise((_, reject) =>
            request.signal!.addEventListener('abort', () => reject(new Error('aborted'))),
          )
        const { items } = JSON.parse(String(request.body)) as {
          items: { reservationId: string; path: string }[]
        }
        return json({
          results: items.map((item) => ({ ...item, state: 'rejected', reason: 'blocked' })),
        })
      },
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    const store = useLocalPagesStore()
    const now = Date.now()
    // sent before, and the answer was lost
    await pageQueue().put({
      reservationId: 'f-1',
      type: 'section',
      path: 'Neu',
      owner: currentOwner(),
      state: 'staged',
      sent: true,
      createdAt: now,
      updatedAt: now,
    })
    lost = true
    vi.useFakeTimers()
    const discarded = store.discard('f-1')
    discarded.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(requests).toBe(1)
    lost = false
    globalThis.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await discarded).toEqual({ kind: 'discarded' })
    expect(requests).toBe(2)
  })

  it('shows a created folder until a tree loaded since tells whether it is still there', async () => {
    let created = ''
    let gone = false
    backend(() => {
      const tree = sampleTree()
      if (created && !gone)
        tree.subsections.push({
          ...tree.subsections[0]!,
          id: created,
          name: 'Neu',
          subsections: [],
          documents: [],
          resources: [],
        })
      return tree
    })
    const tree = useTreeStore()
    await tree.load()
    const store = useLocalPagesStore()
    store.start()
    created = await store.createFolder('', 'Neu')
    expect(names(tree.root)).toContain('Neu')
    await vi.waitFor(() => expect(tree.section(created)?.local).toBeUndefined())
    expect(names(tree.root)?.filter((n) => n === 'Neu')).toHaveLength(1)

    // someone deletes it: its record here does not bring it back
    gone = true
    await tree.load()
    await flushPromises()
    expect(store.record(created)?.state).toBe('done')
    expect(names(tree.root)).not.toContain('Neu')
  })

  it('tries an item again later that the server could not take now', async () => {
    let busy = true
    const server = backend(sampleTree, () =>
      busy ? { state: 'rejected', reason: 'internal', path: undefined, id: undefined } : {},
    )
    await useTreeStore().load()
    const store = useLocalPagesStore()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const id = await store.createFolder('', 'Neu')
    await store.run()
    expect(store.record(id)?.state).toBe('staged')
    expect(store.notices).toEqual([])
    const before = server.calls()
    busy = false
    await vi.advanceTimersByTimeAsync(60_000)
    vi.useRealTimers()
    await vi.waitFor(() => expect(store.record(id)?.state).toBe('done'))
    expect(server.calls()).toBeGreaterThan(before)
  })

  it('registers a page again under its id once it is back on the server', async () => {
    let id = ''
    let back = false
    const server = backend(
      () => {
        const tree = sampleTree()
        if (back) tree.documents.push({ ...tree.documents[0]!, id, name: 'Neu' })
        return tree
      },
      () => (back ? {} : { state: 'rejected', reason: 'page-deleted', path: undefined }),
    )
    const tree = useTreeStore()
    await tree.load()
    const store = useLocalPagesStore()
    store.start()
    id = await store.createPage('', 'Neu')
    await vi.waitFor(() => expect(store.record(id)?.state).toBe('rejected'))
    const calls = server.calls()
    // still gone: a new tree changes nothing
    await tree.load()
    await flushPromises()
    expect(server.calls()).toBe(calls)

    // a tree from before the refusal still has it: that is no restored page
    back = true
    const before = tree.loadedFrom
    vi.spyOn(Date, 'now').mockReturnValue(store.record(id)!.updatedAt - 1)
    await tree.load()
    vi.mocked(Date.now).mockRestore()
    await flushPromises()
    expect(tree.onServer(id)).toBe(true)
    expect(tree.loadedFrom).not.toBe(before)
    expect(server.calls()).toBe(calls)

    // someone restored it from the history
    await new Promise((resolve) => setTimeout(resolve, 5))
    await tree.load()
    await vi.waitFor(() => expect(store.record(id)?.state).toBe('done'))
    expect(store.records).toHaveLength(1)
    expect(store.notices).toEqual([])
  })

  it('registers a folder again at once whose id the server knows, and routes follow', async () => {
    let first = true
    backend(sampleTree, () => {
      if (!first) return {}
      first = false
      return { state: 'rejected', reason: 'id-exists', path: undefined, id: undefined }
    })
    await useTreeStore().load()
    const store = useLocalPagesStore()
    store.start()
    const id = await store.createFolder('', 'Neu')
    await vi.waitFor(() => expect(store.records.map((r) => r.state)).toEqual(['done']))
    const [record] = store.records
    expect(record!.reservationId).not.toBe(id)
    expect(store.currentId(id)).toBe(record!.reservationId)
  })

  it('leads routes to the new id another tab gave a page', async () => {
    backend(sampleTree, () => ({ state: 'rejected', reason: 'internal' }))
    await useTreeStore().load()
    const store = useLocalPagesStore()
    store.start()
    const id = await store.createPage('', 'Neu')
    await flushPromises()
    await pageQueue().replace(id, (r) => ({ ...r, reservationId: 'zwei', formerIds: [id] }))
    await pageQueue().replace('zwei', (r) => ({
      ...r,
      reservationId: 'drei',
      formerIds: [id, 'zwei'],
    }))
    await vi.waitFor(() => expect(store.currentId(id)).toBe('drei'))
    expect(store.currentId('drei')).toBe('drei')
    expect(store.currentId('andere')).toBe('andere')
  })

  it('registers a refused folder again at once when it gets another name', async () => {
    backend(sampleTree, (path) =>
      path === 'Gesperrt'
        ? { state: 'rejected', reason: 'blocked', path: undefined, id: undefined }
        : {},
    )
    await useTreeStore().load()
    const store = useLocalPagesStore()
    const id = await store.createFolder('', 'Gesperrt')
    await vi.waitFor(() => expect(store.record(id)?.state).toBe('rejected'))
    expect(store.canRename(store.record(id)!)).toBe(true)
    await store.rename(id, 'Erlaubt')
    await vi.waitFor(async () =>
      expect(await pageQueue().get(id)).toMatchObject({ state: 'done', path: 'Erlaubt' }),
    )
  })

  it('tells of a page that got another name, but not of one in a moved folder', async () => {
    const store = useLocalPagesStore()
    const base = {
      type: 'document' as const,
      owner: (await import('@/sync/uploads')).currentOwner(),
      state: 'done' as const,
      createdAt: 0,
      updatedAt: 0,
    }
    await pageQueue().put({
      ...base,
      reservationId: 'a',
      path: 'Garten/Beete.md',
      finalPath: 'Garten/Beete-2.md',
      renamed: true,
    })
    await pageQueue().put({
      ...base,
      reservationId: 'b',
      path: 'Garten/Beete.md',
      finalPath: 'Haus/Beete.md',
      renamed: true,
    })
    await store.refresh()
    expect(store.keptBoth.map((r) => r.reservationId)).toEqual(['a'])
    await store.dismiss('a')
    expect(store.keptBoth).toEqual([])
  })

  it('finds the text of a new page for the search again after a reload', async () => {
    backend(sampleTree, () => ({ state: 'rejected', reason: 'internal' }))
    await useTreeStore().load()
    const id = await useLocalPagesStore().createPage('', 'Neu')
    // a reload: new stores, the queue and the stored copy stay
    setActivePinia(createPinia())
    await useTreeStore().load()
    await useLocalPagesStore().refresh()
    await flushPromises()
    void usePagesStore().sync()
    await vi.waitFor(() => expect(usePagesStore().pages.get(id)?.text).toContain('title: Neu'))
  })
})
