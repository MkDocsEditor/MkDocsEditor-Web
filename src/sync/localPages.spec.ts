import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ReservationResult } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'

import { loadAutomerge } from './automerge'
import type { Automerge, DocContent } from './automerge'
import {
  applyStoredAnswer,
  cleanUpPages,
  createLocalFolder,
  createLocalPage,
  discardPage,
  onPages,
  registerPages,
  renew,
  retryPage,
  waitsForPage,
} from './localPages'
import { memoryStore } from './offlineStore'
import type { OfflineStore } from './offlineStore'
import { isPlaceholderEpoch, memoryPageQueue, pageQueue, setPageQueue } from './pageQueue'
import { memoryUploadQueue, setUploadQueue, uploadQueue } from './uploadQueue'
import type { StagedUpload } from './uploadQueue'
import { recallView, rememberView } from './viewMemory'

let A: typeof Automerge
beforeAll(async () => {
  A = await loadAutomerge()
})

interface Item {
  reservationId: string
  type: string
  path: string
  documentState?: string
}

/** A server that answers every item with `answer` (by default: created where asked). */
function serve(answer?: (item: Item) => Partial<ReservationResult>) {
  const calls: Item[][] = []
  const mock = createFetchMock({
    'POST /reservations/': (request) => {
      const { items } = JSON.parse(String(request.body)) as { items: Item[] }
      calls.push(items)
      return json({
        results: items.map((item) => ({
          reservationId: item.reservationId,
          state: 'done',
          path: item.path,
          id: item.reservationId,
          ...(item.type === 'document' ? adopted(item) : {}),
          ...answer?.(item),
        })),
      })
    },
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return calls
}

/** What the server answers for a page it adopts: a new epoch and the heads of the bytes. */
function adopted(item: Item) {
  const bytes = Uint8Array.from(atob(item.documentState!), (c) => c.charCodeAt(0))
  return { epoch: 'epoch-new', heads: A.getHeads(A.load<DocContent>(bytes)) }
}

const textOf = (bytes: Uint8Array) => A.load<DocContent>(bytes).content

describe('pages created in this browser', () => {
  let store: OfflineStore
  beforeEach(() => {
    setActivePinia(createPinia())
    setPageQueue(memoryPageQueue())
    setUploadQueue(memoryUploadQueue())
    store = memoryStore()
  })
  afterEach(() => {
    setPageQueue(null)
    setUploadQueue(null)
  })

  it('creates a page under its reservation id with the template and the placeholder epoch', async () => {
    const record = await createLocalPage('Garten/Beete.md', store)
    const copy = (await store.get(record.reservationId))!
    expect(record.reservationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(isPlaceholderEpoch(copy.epoch)).toBe(true)
    expect(copy.serverHeads).toEqual([])
    expect(textOf(copy.bytes)).toContain('title: Beete')
  })

  it('registers folders first, then pages, and the copy takes the epoch and heads of the answer', async () => {
    const calls = serve()
    const page = await createLocalPage('Neu/Seite.md', store)
    const folder = await createLocalFolder('Neu')
    const done: string[] = []
    const off = onPages({ done: (r) => done.push(r.reservationId) })
    await registerPages('Firefox', store)
    off()

    expect(calls[0]!.map((i) => i.type)).toEqual(['section', 'document'])
    expect(calls[0]![1]!.documentState).toBeTruthy()
    const copy = (await store.get(page.reservationId))!
    expect(copy.epoch).toBe('epoch-new')
    expect(A.hasHeads(A.load(copy.bytes), copy.serverHeads)).toBe(true)
    expect(copy.serverHeads.length).toBeGreaterThan(0)
    const record = (await pageQueue().get(page.reservationId))!
    expect(record).toMatchObject({ state: 'done', finalId: page.reservationId, applied: true })
    expect(done.sort()).toEqual([folder.reservationId, page.reservationId].sort())
  })

  it('leaves the copy of an open page to its session', async () => {
    serve()
    const page = await createLocalPage('Seite.md', store)
    const release = await store.claim(page.reservationId)
    await registerPages('Firefox', store)
    expect(isPlaceholderEpoch((await store.get(page.reservationId))!.epoch)).toBe(true)
    expect((await pageQueue().get(page.reservationId))!.applied).toBeUndefined()
    release!()
    // the next start applies the stored answer
    await cleanUpPages(store)
    expect((await store.get(page.reservationId))!.epoch).toBe('epoch-new')
  })

  it('marks heads it lacks as unusable, so the rebase keeps the local text', async () => {
    serve(() => ({ heads: ['ab'.repeat(32)] }))
    const page = await createLocalPage('Seite.md', store)
    await registerPages('Firefox', store)
    const copy = (await store.get(page.reservationId))!
    expect(copy).toMatchObject({ epoch: 'epoch-new', serverHeads: [], serverHeadsUnusable: true })
  })

  it('registers again under a new id when the server knows the id; the copy and links follow', async () => {
    let first = true
    const calls = serve((item) => {
      if (!first) return {}
      first = false
      return { state: 'rejected', reason: 'id-exists', path: undefined, id: undefined }
    })
    const page = await createLocalPage('Seite.md', store)
    const oldId = page.reservationId
    rememberView(oldId, { selection: [{ anchor: 1, head: 1 }], main: 0, length: 10 })
    const file: StagedUpload = {
      reservationId: 'file-1',
      type: 'resource',
      path: 'bild.png',
      sha256: 'a'.repeat(64),
      size: 1,
      mimeType: 'image/png',
      mode: 'create',
      documents: [{ id: oldId, actorId: 'a1' }],
      owner: page.owner,
      state: 'staged',
      createdAt: 0,
      updatedAt: 0,
    }
    await uploadQueue().put(file)
    const renewed: [string, string][] = []
    const off = onPages({ renewed: (a, b) => renewed.push([a, b]) })
    await registerPages('Firefox', store)
    off()

    const [[from, to]] = renewed as [[string, string]]
    expect(from).toBe(oldId)
    expect(await store.get(oldId)).toBeUndefined()
    const moved = (await store.get(to))!
    expect(moved.epoch).toBe(`local:${to}`)
    expect(await pageQueue().get(oldId)).toBeUndefined()
    expect((await pageQueue().get(to))!.state).toBe('staged')
    expect((await uploadQueue().get('file-1'))!.documents[0]!.id).toBe(to)
    expect(recallView(to, 100)).not.toBeNull()

    await registerPages('Firefox', store)
    expect(calls.at(-1)![0]!.reservationId).toBe(to)
    expect((await store.get(to))!.epoch).toBe('epoch-new')
  })

  it('keeps a page the server deleted since, and creates it again on request', async () => {
    let deleted = true
    serve(() =>
      deleted ? { state: 'rejected', reason: 'page-deleted', path: undefined, id: undefined } : {},
    )
    const page = await createLocalPage('Seite.md', store)
    await registerPages('Firefox', store)
    expect((await pageQueue().get(page.reservationId))!.state).toBe('rejected')
    expect(await store.get(page.reservationId)).toBeDefined()

    deleted = false
    await retryPage(page.reservationId, store)
    const [record] = await pageQueue().all()
    expect(record!.reservationId).not.toBe(page.reservationId)
    await registerPages('Firefox', store)
    expect((await pageQueue().get(record!.reservationId))!.state).toBe('done')
  })

  it('waits with the renew of an open page for its session', async () => {
    const page = await createLocalPage('Seite.md', store)
    const release = await store.claim(page.reservationId)
    const newId = await renew(page.reservationId, store)
    expect((await pageQueue().get(page.reservationId))!.renewTo).toBe(newId)
    release!()
    await cleanUpPages(store)
    expect(await pageQueue().get(page.reservationId)).toBeUndefined()
    expect(await store.get(newId!)).toBeDefined()
  })

  it('lets files wait for the pages they link from', async () => {
    const page = await createLocalPage('Seite.md', store)
    const pages = await pageQueue().all()
    expect(waitsForPage({ documents: [{ id: page.reservationId }] }, pages)).toBe(true)
    expect(waitsForPage({ documents: [{ id: 'other' }] }, pages)).toBe(false)
    await pageQueue().patch(page.reservationId, { state: 'done' })
    expect(waitsForPage({ documents: [{ id: page.reservationId }] }, await pageQueue().all())).toBe(
      false,
    )
  })

  it('discards a page the server does not have, but not one whose lost answer was done', async () => {
    serve()
    const kept = await createLocalPage('Bleibt.md', store)
    const gone = await createLocalPage('Weg.md', store)
    expect(await discardPage(gone.reservationId, async () => undefined, store)).toEqual({
      kind: 'discarded',
    })
    expect(await store.get(gone.reservationId)).toBeUndefined()

    await pageQueue().patch(kept.reservationId, { sent: true })
    const outcome = await discardPage(
      kept.reservationId,
      () => registerPages('Firefox', store),
      store,
    )
    expect(outcome.kind).toBe('exists')
    expect(await store.get(kept.reservationId)).toBeDefined()
  })

  it('applies an answer only to a copy that still has the placeholder', async () => {
    serve()
    const page = await createLocalPage('Seite.md', store)
    await registerPages('Firefox', store)
    const record = (await pageQueue().get(page.reservationId))!
    expect(await applyStoredAnswer(record, store)).toBe(false)
  })
})
