import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ReservationResult } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import { installLocks } from '@/test/locks'

import { loadAutomerge } from './automerge'
import type { Automerge, DocContent } from './automerge'
import {
  applyStoredAnswer,
  cleanUpPages,
  createLocalFolder,
  createLocalPage,
  discardPage,
  isUnsent,
  localPageText,
  onPages,
  registerPages,
  renamePage,
  renew,
  retryPage,
  reviveRestored,
  setPageContext,
  waitsForPage,
} from './localPages'
import { memoryStore, refusedCopyId } from './offlineStore'
import type { OfflineStore } from './offlineStore'
import { localCopies } from './localCopies'
import { dueItems, forgetRebased, rememberRenamed } from './renamedItems'
import { pageActorChanged, registerUntilAnswered, reopenGate, uploadGate } from './uploads'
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
  documents?: { id: string; actorId: string; path: string; destination: string }[]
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
          ...(item.documentState ? adopted(item) : {}),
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
    setPageContext({ pathOf: () => undefined, connectionLost: () => false })
    setPageQueue(null)
    setUploadQueue(null)
    localStorage.clear()
    forgetRebased()
    reopenGate()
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
    expect([...done].sort()).toEqual([folder.reservationId, page.reservationId].sort())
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
    const calls = serve(() => {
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
      linked: [{ id: oldId, actorId: 'a2' }],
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
    expect(await uploadQueue().get('file-1')).toMatchObject({
      documents: [{ id: to }],
      linked: [{ id: to, actorId: 'a2' }],
    })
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

  it('leaves a file refused whose own page is gone when a page that links to it gets a new id', async () => {
    const page = await createLocalPage('Garten/Seite.md', store)
    await uploadQueue().put({
      reservationId: 'file-1',
      type: 'resource',
      path: 'Garten/bild.png',
      sha256: 'a'.repeat(64),
      size: 1,
      mimeType: 'image/png',
      mode: 'create',
      documents: [{ id: 'weg', actorId: 'a1' }],
      linked: [{ id: page.reservationId, actorId: 'a2' }],
      owner: page.owner,
      state: 'rejected',
      reason: 'page-deleted',
      createdAt: 0,
      updatedAt: 0,
    })
    const to = (await renew(page.reservationId, store))!
    expect(await uploadQueue().get('file-1')).toMatchObject({
      state: 'rejected',
      documents: [{ id: 'weg' }],
      linked: [{ id: to }],
    })
  })

  it('names a page created again for the renamed files it links to', async () => {
    let deleted = true
    serve(() =>
      deleted ? { state: 'rejected', reason: 'page-deleted', path: undefined, id: undefined } : {},
    )
    const page = await createLocalPage('Garten/Seite.md', store)
    const copy = (await store.get(page.reservationId))!
    const text = '![](bild.png) [weg](anderes.png)'
    await store.put({ ...copy, bytes: A.save(A.from({ content: text })), typedAt: Date.now() })
    // the server heard of the file and the links to it while the page was gone
    const file = { type: 'resource' as const, owner: page.owner, sha256: 'a'.repeat(64), size: 1 }
    rememberRenamed({
      ...file,
      reservationId: 'file-1',
      path: 'Garten/bild.png',
      namedAt: Date.now() + 60_000,
      doneAt: Date.now() + 60_000,
    })
    // no link to it
    rememberRenamed({
      ...file,
      reservationId: 'file-2',
      path: 'Garten/ohne-link.png',
      namedAt: Date.now() + 60_000,
      doneAt: Date.now() + 60_000,
    })
    // the link was typed after the file got its new name
    rememberRenamed({
      ...file,
      reservationId: 'file-3',
      path: 'Garten/anderes.png',
      namedAt: Date.now() - 1_000,
      doneAt: Date.now() - 1_000,
    })
    await registerPages('Firefox', store)
    await retryPage(page.reservationId, store)
    deleted = false
    expect(dueItems()).toEqual([])

    await registerPages('Firefox', store)
    const [record] = await pageQueue().all()
    expect(record!.reservationId).not.toBe(page.reservationId)
    expect(dueItems().map((item) => [item.reservationId, item.due])).toEqual([
      [
        'file-1',
        [
          {
            id: record!.reservationId,
            actorId: copy.actorId,
            path: 'Garten/Seite.md',
            destination: 'bild.png',
          },
        ],
      ],
    ])
  })

  describe.each(['created again', 'restored under its id'])(
    'a page %s that waited with a link to a renamed file',
    (way) => {
      it.each([
        ['goes to the server when nothing was typed since', false],
        ['stays as it is when something was typed after the file got its name', true],
      ])('%s', async (_, typedLater) => {
        const store = localCopies().store
        const doneAt = Date.now() - 1_000
        let deleted = true
        const calls = serve((item) =>
          deleted && item.type === 'document'
            ? { state: 'rejected', reason: 'page-deleted', path: undefined, id: undefined }
            : {},
        )
        const page = await createLocalPage('Garten/Seite.md', store)
        const copy = (await store.get(page.reservationId))!
        const typed = { typedAt: doneAt - 1_000, actorTypedAt: doneAt - 1_000 }
        await store.put({ ...copy, ...typed, bytes: A.save(A.from({ content: '![](bild.png)' })) })
        await registerPages('Firefox', store)
        rememberRenamed(
          {
            reservationId: 'file-1',
            type: 'resource',
            path: 'Garten/bild.png',
            sha256: 'a'.repeat(64),
            size: 1,
            owner: page.owner,
            namedAt: doneAt,
            doneAt,
          },
          way === 'created again' ? [] : [{ id: page.reservationId, actorId: copy.actorId }],
        )
        deleted = false
        if (way === 'created again') await retryPage(page.reservationId, store)
        else await reviveRestored(page.reservationId)
        await registerPages('Firefox', store)
        const id = (await pageQueue().all())[0]!.reservationId
        expect(id === page.reservationId).toBe(way !== 'created again')
        expect(dueItems()[0]!.due).toMatchObject([{ id }])

        const now = (await store.get(id))!
        if (typedLater) await store.put({ ...now, typedAt: undefined, actorTypedAt: Date.now() })
        await registerUntilAnswered()
        const files = calls.flat().filter((item) => item.type === 'resource')
        expect(files.map((item) => item.documents!.map((d) => d.id))).toEqual(
          typedLater ? [] : [[id]],
        )
        expect(dueItems()).toEqual([])
        await store.delete(id)
      })
    },
  )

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

  /** A server that refuses every call with `status`. */
  function refuse(status: number) {
    const mock = createFetchMock({
      'POST /reservations/': () => json({ code: 'test', message: 'Nope' }, status),
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  }

  it.each([500, 503, 429, 408, 404, 401])('keeps pages waiting after a %i', async (status) => {
    refuse(status)
    const page = await createLocalPage('Seite.md', store)
    await expect(registerPages('Firefox', store)).rejects.toMatchObject({ status })
    expect((await pageQueue().get(page.reservationId))!).toMatchObject({ state: 'staged' })
  })

  it.each([
    [403, 'not-allowed'],
    [400, 'refused'],
  ])('rejects pages with a notice after a %i, and they can be tried again', async (status, why) => {
    refuse(status)
    const page = await createLocalPage('Seite.md', store)
    await registerPages('Firefox', store)
    expect((await pageQueue().get(page.reservationId))!).toMatchObject({
      state: 'rejected',
      reason: why,
    })
    serve()
    await retryPage(page.reservationId, store)
    await registerPages('Firefox', store)
    expect((await pageQueue().get(page.reservationId))!.state).toBe('done')
  })

  it('does not try without a connection, so the page can still be discarded', async () => {
    const calls = serve()
    setPageContext({ pathOf: () => undefined, connectionLost: () => true })
    const page = await createLocalPage('Seite.md', store)
    await expect(registerPages('Firefox', store)).rejects.toMatchObject({ isNetworkError: true })
    expect(calls).toHaveLength(0)
    const outcome = await discardPage(page.reservationId, () => Promise.reject(new Error()), store)
    expect(outcome.kind).toBe('discarded')
  })

  it('names the pages of this browser that link to a new page', async () => {
    const calls = serve()
    setPageContext({
      pathOf: (id) => (id === 'd-plan' ? 'Garten/Plan.md' : undefined),
      connectionLost: () => false,
    })
    const page = await createLocalPage('Garten/Neue Beete.md', store)
    await pageQueue().patch(page.reservationId, { createdAt: Date.now() - 60_000 })
    const copyOf = (id: string, text: string) =>
      store.put({
        documentId: id,
        epoch: 'e1',
        actorId: 'a1b2',
        bytes: A.save(A.from({ content: text }, { actor: 'a1b2' })),
        serverHeads: [],
        savedAt: Date.now(),
      })
    await copyOf('d-plan', 'Siehe [Beete](Neue%20Beete.md#tomaten), `[x](Neue%20Beete.md)`')
    await copyOf('d-unknown', '[Beete](Neue%20Beete.md)')
    await registerPages('Firefox', store)
    expect(calls[0]![0]!.documents).toEqual([
      {
        id: 'd-plan',
        actorId: 'a1b2',
        path: 'Garten/Plan.md',
        destination: 'Neue%20Beete.md#tomaten',
      },
    ])
  })

  it('names a linking page with each actor whose links the server does not have', async () => {
    const calls = serve()
    setPageContext({ pathOf: () => 'Garten/Plan.md', connectionLost: () => false })
    const page = await createLocalPage('Garten/Beete.md', store)
    await pageQueue().patch(page.reservationId, { createdAt: Date.now() - 60_000 })
    const actor = (n: number) => `0${n}`.repeat(16)
    let doc = A.from({ content: '' }, { actor: actor(1) })
    const serverHeads = A.getHeads(doc)
    for (const [n, text] of [
      [2, '[Beete](Beete.md)'],
      [3, '[Beete](Beete.md)'],
      [4, 'Mehr '],
    ] as const)
      doc = A.change(A.clone(doc, { actor: actor(n) }), (d) => A.splice(d, ['content'], 0, 0, text))
    await store.put({
      documentId: 'd-plan',
      epoch: 'e1',
      actorId: actor(4),
      bytes: A.save(doc),
      serverHeads,
      savedAt: Date.now(),
    })
    await registerPages('Firefox', store)
    const link = { id: 'd-plan', path: 'Garten/Plan.md', destination: 'Beete.md' }
    expect(calls[0]![0]!.documents).toEqual([
      { ...link, actorId: actor(3) },
      { ...link, actorId: actor(2) },
    ])
  })

  it('names at most 100 pages that link to a new page', async () => {
    const calls = serve()
    setPageContext({ pathOf: () => 'Garten/Plan.md', connectionLost: () => false })
    const page = await createLocalPage('Garten/Beete.md', store)
    await pageQueue().patch(page.reservationId, { createdAt: Date.now() - 60_000 })
    const bytes = A.save(A.from({ content: '[Beete](Beete.md)' }, { actor: 'a1b2' }))
    const copy = { epoch: 'e1', actorId: 'a1b2', bytes, serverHeads: [], savedAt: Date.now() }
    for (let i = 0; i < 102; i++) await store.put({ ...copy, documentId: `d-${i}` })
    await registerPages('Firefox', store)
    expect(calls[0]![0]!.documents).toHaveLength(100)
  })

  it('finds a link that was written before the linking page moved', async () => {
    const calls = serve()
    setPageContext({ pathOf: () => 'Archiv/2026/Plan.md', connectionLost: () => false })
    const page = await createLocalPage('Garten/Beete.md', store)
    await pageQueue().patch(page.reservationId, { createdAt: Date.now() - 60_000 })
    await store.put({
      documentId: 'd-plan',
      epoch: 'e1',
      actorId: 'a1b2',
      bytes: A.save(A.from({ content: '[Beete](Beete.md)' }, { actor: 'a1b2' })),
      serverHeads: [],
      path: 'Garten/Plan.md',
      savedAt: Date.now(),
    })
    await registerPages('Firefox', store)
    expect(calls[0]![0]!.documents).toEqual([
      { id: 'd-plan', actorId: 'a1b2', path: 'Garten/Plan.md', destination: 'Beete.md' },
    ])
  })

  for (const order of ['before', 'after'] as const) {
    it(`registers a page created under another name again when a page that links to it got a new actor ${order} that`, async () => {
      const calls = serve((item) => ({ path: item.path.replace('.md', '-2.md'), renamed: true }))
      const page = await createLocalPage('Garten/Beete.md', store)
      const rebase = () =>
        pageActorChanged({
          id: 'd-plan',
          actorId: 'a-2',
          text: '[Beete](Beete.md)',
          paths: ['Garten/Plan.md', 'Archiv/Plan.md'],
          typedAt: 1,
        })
      if (order === 'before') await rebase()
      await registerPages('Firefox', store)
      if (order === 'after') await rebase()
      else await uploadGate()
      expect(calls).toHaveLength(2)
      expect(calls[1]).toEqual([
        {
          reservationId: page.reservationId,
          type: 'document',
          path: 'Garten/Beete.md',
          documents: [
            { id: 'd-plan', actorId: 'a-2', path: 'Garten/Plan.md', destination: 'Beete.md' },
          ],
        },
      ])
      // its own answer stays as it was
      expect(await pageQueue().get(page.reservationId)).toMatchObject({
        state: 'done',
        finalPath: 'Garten/Beete-2.md',
      })
    })
  }

  it('finishes a discard that was cut short, and never registers the page', async () => {
    const calls = serve()
    const page = await createLocalPage('Seite.md', store)
    await pageQueue().patch(page.reservationId, { discarded: true })
    await registerPages('Firefox', store)
    expect(calls).toHaveLength(0)
    await cleanUpPages(store)
    expect(await store.get(page.reservationId)).toBeUndefined()
    expect(await pageQueue().all()).toEqual([])
  })

  /** A file linked from the page `id`. */
  const linkedFile = (id: string, owner: StagedUpload['owner']): StagedUpload => ({
    reservationId: 'file-1',
    type: 'resource',
    path: 'bild.png',
    sha256: 'a'.repeat(64),
    size: 1,
    mimeType: 'image/png',
    mode: 'create',
    documents: [{ id, actorId: 'a1' }],
    owner,
    state: 'staged',
    createdAt: 0,
    updatedAt: 0,
  })

  it('renames the links of files also when the browser stops before the record is renamed', async () => {
    const page = await createLocalPage('Seite.md', store)
    await uploadQueue().put(linkedFile(page.reservationId, page.owner))
    const queue = pageQueue()
    const replace = queue.replace.bind(queue)
    queue.replace = () => Promise.reject(new Error('stopped'))
    await expect(renew(page.reservationId, store)).rejects.toThrow('stopped')
    queue.replace = replace
    // the next start
    await cleanUpPages(store)
    const [record] = await queue.all()
    expect(record!.reservationId).not.toBe(page.reservationId)
    expect((await uploadQueue().get('file-1'))!.documents[0]!.id).toBe(record!.reservationId)
  })

  it('moves the kept copies also when the page itself has moved already', async () => {
    const page = await createLocalPage('Seite.md', store)
    const oldId = page.reservationId
    const copy = (await store.get(oldId))!
    await store.put({ ...copy, documentId: refusedCopyId(oldId, 'ab12') })
    // an earlier start got as far as this
    await pageQueue().patch(oldId, { renewTo: 'new-id' })
    await store.put({ ...copy, documentId: 'new-id' })
    await store.delete(oldId)
    await cleanUpPages(store)
    expect(await store.keptKeys()).toEqual([refusedCopyId('new-id', 'ab12')])
  })

  it('discards a page that gets a new id while the server is asked for it', async () => {
    const calls = serve(() => ({
      state: 'rejected',
      reason: 'id-exists',
      path: undefined,
      id: undefined,
    }))
    const page = await createLocalPage('Seite.md', store)
    await pageQueue().patch(page.reservationId, { sent: true })
    const outcome = await discardPage(
      page.reservationId,
      () => registerPages('Firefox', store),
      store,
    )
    expect(outcome.kind).toBe('discarded')
    expect(await pageQueue().all()).toEqual([])
    expect(await store.keys()).toEqual([])
    await registerPages('Firefox', store)
    expect(calls).toHaveLength(1)
  })

  it('asks the server when a registration starts while the page is being discarded', async () => {
    serve()
    const page = await createLocalPage('Seite.md', store)
    const queue = pageQueue()
    const patch = queue.patch.bind(queue)
    // another tab sends it between the look at the record and the discard
    queue.patch = async (id, change) => {
      queue.patch = patch
      await patch(id, { sent: true })
      return patch(id, change)
    }
    const outcome = await discardPage(
      page.reservationId,
      () => registerPages('Firefox', store),
      store,
    )
    expect(outcome.kind).toBe('exists')
    expect(await store.get(page.reservationId)).toBeDefined()
  })

  it('keeps a page waiting whose copy cannot be read now', async () => {
    const calls = serve()
    const page = await createLocalPage('Seite.md', store)
    const failing: OfflineStore = {
      ...store,
      get: (id, strict) =>
        strict ? Promise.reject(new Error('read failed')) : store.get(id, strict),
    }
    await registerPages('Firefox', failing)
    expect(calls).toHaveLength(0)
    expect((await pageQueue().get(page.reservationId))!.state).toBe('staged')
    await registerPages('Firefox', store)
    expect((await pageQueue().get(page.reservationId))!.state).toBe('done')
  })

  it('registers the other items when the stored copy of a page is damaged', async () => {
    const calls = serve()
    const broken = await createLocalPage('Kaputt.md', store)
    await store.put({
      ...(await store.get(broken.reservationId))!,
      bytes: new Uint8Array([1, 2, 3, 4]),
    })
    const page = await createLocalPage('Seite.md', store)
    const folder = await createLocalFolder('Neu')
    await registerPages('Firefox', store)
    expect(calls.flat().map((i) => i.path)).toEqual(['Neu', 'Seite.md'])
    expect((await pageQueue().get(page.reservationId))!.state).toBe('done')
    expect((await pageQueue().get(folder.reservationId))!.state).toBe('done')
    // the user hears of it, and the bytes stay
    expect(await pageQueue().get(broken.reservationId)).toMatchObject({
      state: 'rejected',
      reason: 'unreadable',
    })
    expect(await store.get(broken.reservationId)).toBeDefined()
  })

  it('does not register a page that is discarded while its registration is prepared', async () => {
    const calls = serve()
    const page = await createLocalPage('Seite.md', store)
    const other = await createLocalPage('Andere.md', store)
    const slow: OfflineStore = {
      ...store,
      get: async (id, strict) => {
        const copy = await store.get(id, strict)
        // right after its copy was read
        if (id === page.reservationId) await pageQueue().patch(id, { discarded: true })
        return copy
      },
    }
    await registerPages('Firefox', slow)
    expect(calls.flat().map((i) => i.path)).toEqual(['Andere.md'])
    expect((await pageQueue().get(other.reservationId))!.state).toBe('done')
    expect((await pageQueue().get(page.reservationId))!.sent).toBeUndefined()
  })

  it('marks later text as unsent when the browser stopped before the answer was applied', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const copy = (await store.get(id))!
    const heads = A.getHeads(A.load<DocContent>(copy.bytes))
    // typed while the registration was on its way; the record has the answer, the copy has not
    const later = A.change(A.load<DocContent>(copy.bytes, { actor: copy.actorId }), (d) => {
      A.splice(d, ['content'], 0, 0, 'Spaeter. ')
    })
    await store.put({ ...copy, bytes: A.save(later) })
    await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads, sent: true })
    expect(isUnsent((await pageQueue().get(id))!)).toBe(true)
    await cleanUpPages(store)
    const record = (await pageQueue().get(id))!
    expect(record).toMatchObject({ applied: true, unsent: true })
    expect(isUnsent(record)).toBe(true)
    expect((await store.get(id))!.serverHeads).toEqual(heads)
  })

  it('says when the browser did not store a page, and refuses it where it could get lost', async () => {
    // a store in memory never outlives the tab
    expect((await createLocalPage('Seite.md', store)).memoryTab).toBeDefined()
    await expect(createLocalPage('Zwei.md', store, false)).rejects.toThrow('No room')
    expect(await store.keys()).toHaveLength(1)
    expect(await pageQueue().all()).toHaveLength(1)
    const durable: OfflineStore = { ...store, put: async (c) => (await store.put(c), true) }
    expect((await createLocalPage('Drei.md', durable, false)).memoryTab).toBeUndefined()
  })

  it('moves the kept copies of a page along to its new id', async () => {
    const page = await createLocalPage('Seite.md', store)
    const copy = (await store.get(page.reservationId))!
    await store.put({ ...copy, documentId: refusedCopyId(page.reservationId, 'ab12') })
    const newId = (await renew(page.reservationId, store))!
    expect(await store.keptKeys()).toEqual([refusedCopyId(newId, 'ab12')])
  })

  it('keeps the old copy when the disk is full during the move to a new id', async () => {
    const calls = serve()
    let full = false
    const disk: OfflineStore = {
      ...store,
      persistent: true,
      put: async (copy) => (await store.put(copy), !full),
    }
    const page = await createLocalPage('Seite.md', disk)
    const oldId = page.reservationId
    expect(page.memoryTab).toBeUndefined()
    full = true
    const newId = (await renew(oldId, disk))!
    expect(await store.get(oldId)).toBeDefined()
    expect((await pageQueue().get(newId))!.memoryTab).toBeTruthy()

    // that tab is gone, with what it had in memory: the text is only in the old copy
    await store.delete(newId)
    await pageQueue().patch(newId, { memoryTab: undefined })
    expect(await localPageText(newId, disk)).toContain('title: Seite')
    full = false
    await registerPages('Firefox', disk)
    expect(calls.flat().map((i) => i.reservationId)).toEqual([newId])
    expect(calls[0]![0]!.documentState).toBeTruthy()
    await cleanUpPages(disk)
    expect(await store.get(oldId)).toBeUndefined()
  })

  it('does not give out the older text while another tab has the newer one', async () => {
    const { locks, uninstall } = installLocks()
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    await store.put({ ...(await store.get(id))!, documentId: 'frueher' })
    await store.delete(id)
    await pageQueue().patch(id, { memoryTab: 'other-tab', formerIds: ['frueher'] })
    const release = locks.hold('mkdocseditor-tab-other-tab')
    try {
      await expect(localPageText(id, store)).rejects.toThrow('another tab')
    } finally {
      release()
      uninstall()
    }
    expect(await localPageText(id, store)).toContain('title: Seite')
  })

  it('discards also the copy such a move left under the old id', async () => {
    const page = await createLocalPage('Seite.md', store)
    const full: OfflineStore = {
      ...store,
      persistent: true,
      put: async (copy) => (await store.put(copy), false),
    }
    const newId = (await renew(page.reservationId, full))!
    expect(await store.keys()).toHaveLength(2)
    await discardPage(newId, async () => undefined, full)
    expect(await store.keys()).toEqual([])
  })

  it('leaves the move to the tab that has the text only in memory', async () => {
    const { locks, uninstall } = installLocks()
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    await pageQueue().patch(id, { memoryTab: 'other-tab' })
    const release = locks.hold('mkdocseditor-tab-other-tab')
    try {
      await renew(id, store)
      expect((await pageQueue().get(id))!.renewTo).toBeTruthy()
      expect(await store.get(id)).toBeDefined()
    } finally {
      release()
      uninstall()
    }
  })

  it('says when the text of a page cannot be read, instead of that it is gone', async () => {
    const page = await createLocalPage('Seite.md', store)
    const failing: OfflineStore = {
      ...store,
      get: async (_id, strict) => {
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    await expect(localPageText(page.reservationId, failing)).rejects.toThrow('read failed')
  })

  it('lets files wait also while the server refuses their page', async () => {
    const page = await createLocalPage('Seite.md', store)
    await pageQueue().patch(page.reservationId, { state: 'rejected', reason: 'too-long' })
    const pages = await pageQueue().all()
    expect(waitsForPage({ documents: [{ id: page.reservationId }] }, pages)).toBe(true)
  })

  it('gives a refused folder another name, and what is in it follows', async () => {
    serve((item) =>
      item.path.startsWith('site') ? { state: 'rejected', reason: 'blocked', path: undefined } : {},
    )
    const folder = await createLocalFolder('site')
    const page = await createLocalPage('site/Seite.md', store)
    const other = await createLocalPage('sitemap.md', store)
    await pageQueue().patch(other.reservationId, { state: 'rejected', reason: 'too-long' })
    const file: StagedUpload = {
      reservationId: 'r-1',
      type: 'resource',
      path: 'site/bild.png',
      sha256: 'abc',
      size: 1,
      mimeType: 'image/png',
      mode: 'create',
      documents: [
        { id: page.reservationId, actorId: 'a', path: 'site/Seite.md', destination: 'bild.png' },
      ],
      owner: page.owner,
      state: 'staged',
      createdAt: 1,
      updatedAt: 1,
    }
    await uploadQueue().put(file)
    await uploadQueue().put({
      ...file,
      reservationId: 'r-2',
      owner: { ...page.owner, account: 'anna' },
    })
    await registerPages('Firefox', store)
    const states = async () => (await pageQueue().all()).map((r) => [r.path, r.state])
    expect(await states()).toEqual([
      ['site', 'rejected'],
      ['site/Seite.md', 'rejected'],
      ['sitemap.md', 'rejected'],
    ])
    // not refused for its name
    await renamePage(other.reservationId, 'karte')

    await renamePage(folder.reservationId, 'Seiten')
    expect(await states()).toEqual([
      ['Seiten', 'staged'],
      ['Seiten/Seite.md', 'staged'],
      ['sitemap.md', 'rejected'],
    ])
    expect(await uploadQueue().get('r-1')).toMatchObject({
      path: 'Seiten/bild.png',
      documents: [{ path: 'Seiten/Seite.md', destination: 'bild.png' }],
    })
    expect(await uploadQueue().get('r-2')).toMatchObject({ path: 'site/bild.png' })
    await registerPages('Firefox', store)
    expect(await pageQueue().get(page.reservationId)).toMatchObject({
      state: 'done',
      finalPath: 'Seiten/Seite.md',
    })
  })

  for (const [answer, late] of [
    ['a refusal', { state: 'rejected', reason: 'parent-missing', path: undefined }],
    ['a refusal for now', { state: 'rejected', reason: 'quota', path: undefined }],
    ['the refusal of the whole call', null],
  ] as const) {
    it(`ignores ${answer} that comes after the page got another path`, async () => {
      const folder = await createLocalFolder('site')
      await pageQueue().patch(folder.reservationId, { state: 'rejected', reason: 'blocked' })
      const page = await createLocalPage('site/Seite.md', store)
      let answerNow!: () => void
      const waiting = new Promise<void>((resolve) => (answerNow = resolve))
      let asked = false
      const mock = createFetchMock({
        'POST /reservations/': async () => {
          asked = true
          await waiting
          return late
            ? json({ results: [{ reservationId: page.reservationId, ...late }] })
            : json({ message: 'Nope' }, 400)
        },
      })
      setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
      const registering = registerPages('Firefox', store)
      await vi.waitFor(() => expect(asked).toBe(true))
      await renamePage(folder.reservationId, 'Seiten')
      answerNow()
      await registering
      const record = (await pageQueue().get(page.reservationId))!
      expect(record).toMatchObject({ state: 'staged', path: 'Seiten/Seite.md' })
      expect(record.reason).toBeUndefined()
      serve()
      await registerPages('Firefox', store)
      expect((await pageQueue().get(page.reservationId))!.finalPath).toBe('Seiten/Seite.md')
    })
  }

  it('applies an answer only to a copy that still has the placeholder', async () => {
    serve()
    const page = await createLocalPage('Seite.md', store)
    await registerPages('Firefox', store)
    const record = (await pageQueue().get(page.reservationId))!
    expect(await applyStoredAnswer(record, store)).toBe(false)
  })
})
