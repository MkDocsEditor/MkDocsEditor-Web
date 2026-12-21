import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { FakeSocket, FakeSyncServer } from '@/test/fakeSyncServer'

import { loadAutomerge } from './automerge'
import type { Automerge, DocContent } from './automerge'
import { createAutomergeSession } from './automergeSession'
import type { LocalPageHooks } from './automergeSession'
import { completeRenew, createLocalPage, headsUsable, renew } from './localPages'
import { memoryStore } from './offlineStore'
import type { OfflineStore } from './offlineStore'
import { isPlaceholderEpoch, memoryPageQueue, pageQueue, setPageQueue } from './pageQueue'
import { memoryUploadQueue, setUploadQueue } from './uploadQueue'
import type { DocumentSession } from './session'

let A: typeof Automerge
beforeAll(async () => {
  A = await loadAutomerge()
})

const timing = {
  flushMs: 1,
  presenceMs: 1,
  persistMs: 1,
  heartbeatMs: 50,
  timeoutMs: 30_000,
  doubtMs: 30_000,
  connectTimeoutMs: 30_000,
  retryNowMs: 2_000,
  retryClaimMs: 60_000,
  authorshipRefetchMs: 10_000,
  backoffMs: [5, 10, 20],
  rateLimitedMs: 10_000,
}

const hooks: LocalPageHooks = {
  record: (id) => pageQueue().get(id),
  onChange: (listener) => pageQueue().onChange(listener),
  completeRenew,
  saved: () => pageQueue().copySaved(),
  applied: async (id) => {
    await pageQueue().patch(id, { applied: true })
  },
  headsUsable,
}

const sessions: DocumentSession[] = []

/** A session of a page of this browser, with the sockets it opened. */
function open(
  server: FakeSyncServer,
  store: OfflineStore,
  documentId: string,
  onRenamed?: (id: string) => void,
  retryClaimMs = timing.retryClaimMs,
) {
  const sockets: FakeSocket[] = []
  const session = createAutomergeSession({
    documentId,
    automerge: A,
    api: server.api('anna'),
    store,
    createSocket: () => {
      const socket = server.socketFactory()
      sockets.push(socket)
      return socket
    },
    timing: { ...timing, retryClaimMs },
    onRenamed,
    localPages: hooks,
  })
  sessions.push(session)
  return { session, sockets }
}

/** The server adopts the stored page as it is, as `POST /reservations/` does. */
async function adopt(server: FakeSyncServer, store: OfflineStore, id: string): Promise<string[]> {
  const copy = (await store.get(id))!
  server.doc = A.load<DocContent>(copy.bytes)
  server.epoch = 'epoch-new'
  return A.getHeads(server.doc)
}

describe('a page of this browser the server does not have yet', () => {
  let store: OfflineStore
  beforeEach(() => {
    setActivePinia(createPinia())
    setPageQueue(memoryPageQueue())
    setUploadQueue(memoryUploadQueue())
    store = memoryStore()
  })
  afterEach(() => {
    for (const s of sessions.splice(0)) s.close()
    setPageQueue(null)
    setUploadQueue(null)
  })

  it('stays local until the server adopted it, then connects with the epoch of the answer', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const { session, sockets } = open(server, store, id)
    await session.ready
    await vi.waitFor(() => expect(session.status.value.connection).toBe('local'))
    session.applyLocalChanges([{ from: 0, to: 0, insert: 'Hallo\n' }])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sockets).toHaveLength(0)
    expect(isPlaceholderEpoch((await store.get(id))!.epoch)).toBe(true)

    // the server adopts the bytes it got, without the edit since
    const heads = await adopt(server, store, id)
    await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads })
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    expect(sockets[0]!.sent[0]).toMatchObject({ type: 'hello', documentId: id, epoch: 'epoch-new' })
    await vi.waitFor(() => expect(server.text.startsWith('Hallo\n')).toBe(true))
    expect(server.text).toBe(session.getText())
    await vi.waitFor(async () => expect((await store.get(id))!.epoch).toBe('epoch-new'))
    expect((await pageQueue().get(id))!.applied).toBe(true)
  })

  it('without the adopted heads, connects without an epoch and keeps the local text', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const { session, sockets } = open(server, store, id)
    await session.ready
    session.applyLocalChanges([{ from: 0, to: 0, insert: 'Lokal\n' }])
    const local = session.getText()
    await adopt(server, store, id)
    await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads: ['ab'.repeat(32)] })
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    expect(sockets[0]!.sent[0]!.epoch).toBeUndefined()
    expect(session.getText()).toBe(local)
    await vi.waitFor(() => expect(server.text).toBe(local))
  })

  it('moves its copy to the new id through the open session', async () => {
    const page = await createLocalPage('Seite.md', store)
    const oldId = page.reservationId
    const server = new FakeSyncServer(A, '', oldId)
    const renamed: string[] = []
    const { session } = open(server, store, oldId, (id) => renamed.push(id))
    await session.ready
    session.applyLocalChanges([{ from: 0, to: 0, insert: 'Neu\n' }])
    const newId = (await renew(oldId, store))!
    await vi.waitFor(() => expect(renamed).toEqual([newId]))
    expect(await store.get(oldId)).toBeUndefined()
    const moved = (await store.get(newId))!
    expect(moved.epoch).toBe(`local:${newId}`)
    expect(A.load<DocContent>(moved.bytes).content.startsWith('Neu\n')).toBe(true)
    expect(await pageQueue().get(oldId)).toBeUndefined()
    expect((await pageQueue().get(newId))!.state).toBe('staged')
  })

  it('is read-only in a second tab while the first one has its copy', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const first = open(server, store, id)
    await first.session.ready
    const second = open(server, store, id)
    await second.session.ready
    expect(second.session.status.value).toMatchObject({ connection: 'local', readOnly: true })
    expect(second.session.status.value.message).toContain('open in another tab')
    expect(second.session.getText()).toBe(first.session.getText())
  })

  it('follows the first tab in the second one, and edits once the first one closed', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const first = open(server, store, id)
    await first.session.ready
    const second = open(server, store, id, undefined, 5)
    await second.session.ready
    first.session.applyLocalChanges([{ from: 0, to: 0, insert: 'Eins\n' }])
    await vi.waitFor(() => expect(second.session.getText()).toBe(first.session.getText()))
    expect(second.session.status.value.readOnly).toBe(true)

    first.session.close()
    await vi.waitFor(() => expect(second.session.status.value.readOnly).toBe(false))
    second.session.applyLocalChanges([{ from: 0, to: 0, insert: 'Zwei\n' }])
    await vi.waitFor(async () =>
      expect(A.load<DocContent>((await store.get(id))!.bytes).content).toMatch(/^Zwei\nEins\n/),
    )
  })

  it('never puts the older text of a second tab over what the server adopted', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const release = (await store.claim(id))!
    const second = open(server, store, id)
    await second.session.ready
    // the first tab registered newer text than this one read, and its copy is the server's now
    const copy = (await store.get(id))!
    server.doc = A.change(A.load<DocContent>(copy.bytes), (d) =>
      A.splice(d, ['content'], 0, 0, 'Neuer\n'),
    )
    server.epoch = 'epoch-new'
    const text = server.text
    await store.put({ ...copy, epoch: 'epoch-new', bytes: A.save(server.doc) })
    await pageQueue().patch(id, {
      state: 'done',
      epoch: 'epoch-new',
      heads: A.getHeads(server.doc),
    })
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('online'))
    await vi.waitFor(() => expect(second.session.getText()).toBe(text))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.text).toBe(text)
    expect(second.session.status.value.readOnly).toBe(false)
    release()
  })

  it('ends without writing its copy again when the page is discarded', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const { session } = open(server, store, id)
    await session.ready
    await pageQueue().patch(id, { discarded: true })
    await vi.waitFor(() => expect(session.status.value.connection).toBe('closed'))
    await store.delete(id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await store.get(id)).toBeUndefined()
  })
})
