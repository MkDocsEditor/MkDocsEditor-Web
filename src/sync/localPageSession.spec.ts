import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import { FakeSocket, FakeSyncServer } from '@/test/fakeSyncServer'

import { loadAutomerge } from './automerge'
import type { Automerge, DocContent } from './automerge'
import { createAutomergeSession } from './automergeSession'
import type { LocalPageHooks } from './automergeSession'
import {
  cleanUpPages,
  completeRenew,
  createLocalPage,
  formerCopy,
  headsUsable,
  isUnsent,
  noteStored,
  ownPages,
  renew,
  retryPage,
} from './localPages'
import { memoryStore } from './offlineStore'
import type { OfflineStore } from './offlineStore'
import { SENT, isPlaceholderEpoch, memoryPageQueue, pageQueue, setPageQueue } from './pageQueue'
import { memoryUploadQueue, setUploadQueue } from './uploadQueue'
import type { DocumentSession } from './session'
import { endBackground } from './backgroundSessions'
import { retryStuck, sendUnsent, unsentDueIn } from './unsentPages'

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

/** The store of the page under test, for `formerCopy`. */
let pageStore: OfflineStore

const hooks: LocalPageHooks = {
  record: (id) => pageQueue().get(id),
  formerCopy: (record) => formerCopy(record, pageStore),
  onChange: (listener) => pageQueue().onChange(listener),
  completeRenew,
  saved: (id, durable) => {
    pageQueue().copySaved()
    void noteStored(id, durable)
  },
  applied: async (id) => {
    await pageQueue().patch(id, { applied: true, unsent: true })
  },
  synced: async (id) => {
    await pageQueue().patch(id, (r) => (r.unsent ? SENT : null))
  },
  headsUsable,
}

const sessions: DocumentSession[] = []
const unsentPages = async () => (await ownPages()).filter(isUnsent)

/** A session of a page of this browser, with the sockets it opened. */
function open(
  server: FakeSyncServer,
  store: OfflineStore,
  documentId: string,
  onRenamed?: (id: string) => void,
  retryClaimMs = timing.retryClaimMs,
) {
  pageStore = store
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

  it('keeps its actor over several sessions: the server takes only so many in a new page', async () => {
    const { reservationId: id } = await createLocalPage('Seite.md', store)
    const { actorId } = (await store.get(id))!
    const { session } = open(new FakeSyncServer(A, '', id), store, id)
    await session.ready
    session.applyLocalChanges([{ from: 0, to: 0, insert: 'Text ' }])
    session.close()
    await session.released
    const copy = (await store.get(id))!
    expect(copy.actorId).toBe(actorId)
    const doc = A.load<DocContent>(copy.bytes)
    expect(doc.content).toMatch(/^Text /)
    expect(new Set(A.getAllChanges(doc).map((c) => A.decodeChange(c).actor))).toEqual(
      new Set([actorId]),
    )
  })

  it('says that the text cannot be read now, not that the page is gone', async () => {
    const page = await createLocalPage('Seite.md', store)
    const failing: OfflineStore = {
      ...store,
      get: async (_id, strict) => {
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    const server = new FakeSyncServer(A, '', page.reservationId)
    const { session, sockets } = open(server, failing, page.reservationId)
    await expect(session.ready).rejects.toThrow('cannot read')
    expect(session.status.value.failure).toBeUndefined()
    expect(sockets).toHaveLength(0)
    expect((await store.get(page.reservationId))!.bytes.length).toBeGreaterThan(0)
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

  it('tells when the copy under its new id is only in memory, and keeps the old one', async () => {
    let full = false
    const disk: OfflineStore = {
      ...store,
      persistent: true,
      put: async (copy) => (await store.put(copy), !full),
    }
    const page = await createLocalPage('Seite.md', disk)
    const oldId = page.reservationId
    expect(page.memoryTab).toBeUndefined()
    const { session } = open(new FakeSyncServer(A, '', oldId), disk, oldId)
    await session.ready
    full = true
    const newId = (await renew(oldId, disk))!
    await vi.waitFor(async () => expect((await pageQueue().get(newId))?.memoryTab).toBeTruthy())
    expect(await store.get(oldId)).toBeDefined()
    full = false
    session.applyLocalChanges([{ from: 0, to: 0, insert: 'Neu\n' }])
    await vi.waitFor(async () => expect(await store.get(oldId)).toBeUndefined())
    await vi.waitFor(async () => expect((await pageQueue().get(newId))!.memoryTab).toBeUndefined())
  })

  it('opens with the text that a full disk left under an earlier id', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const text = A.load<DocContent>((await store.get(id))!.bytes).content
    await store.put({ ...(await store.get(id))!, documentId: 'frueher', epoch: 'local:frueher' })
    await store.delete(id)
    await pageQueue().patch(id, { formerIds: ['frueher'], memoryTab: undefined })
    const { session } = open(new FakeSyncServer(A, '', id), store, id)
    await session.ready
    expect(session.getText()).toBe(text)
    expect(session.status.value.connection).toBe('local')
    // and it is under its id now
    await vi.waitFor(async () => expect((await store.get(id))?.epoch).toBe(`local:${id}`))
  })

  it('says at once when only this tab has the page', async () => {
    const full: OfflineStore = {
      ...store,
      persistent: true,
      put: async (copy) => (await store.put(copy), false),
    }
    const page = await createLocalPage('Seite.md', full)
    const { session } = open(
      new FakeSyncServer(A, '', page.reservationId),
      full,
      page.reservationId,
    )
    await session.ready
    await vi.waitFor(() => expect(session.status.value.onlyInTab).toBe(true))
  })

  it('does not take in a late copy that the server does not have yet', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, 'Server\n', id)
    // its record is done, but the answer is not in the copy: the server's text is not known here
    await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads: [] })
    server.offline = true
    let broken = true
    let reads = 0
    const failing: OfflineStore = {
      ...store,
      get: async (key, strict) => {
        if (!broken) return (reads++, store.get(key, strict))
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { session } = open(server, failing, id, undefined, 5)
    await vi.waitFor(() => expect(session.status.value.unreadable).toBe(true))
    broken = false
    await vi.waitFor(() => expect(reads).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(session.getText()).toBe('')
    expect(isPlaceholderEpoch((await store.get(id))!.epoch)).toBe(true)
    error.mockRestore()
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

  it('leaves the unsent text of the first tab to it when the server has a newer epoch', async () => {
    const page = await createLocalPage('Seite.md', store)
    const id = page.reservationId
    const server = new FakeSyncServer(A, '', id)
    const release = (await store.claim(id))!
    const second = open(server, store, id)
    await second.session.ready
    const heads = await adopt(server, store, id)
    // the first tab typed since, and this one follows: it has the adopted heads and more
    const copy = (await store.get(id))!
    const typed = A.change(A.load<DocContent>(copy.bytes), (d) =>
      A.splice(d, ['content'], 0, 0, 'Vom ersten Tab\n'),
    )
    await store.put({ ...copy, bytes: A.save(typed) })
    pageQueue().copySaved()
    await vi.waitFor(() => expect(second.session.getText()).toBe(typed.content))
    // meanwhile the server started over
    server.doc = A.from({ content: server.text })
    server.epoch = 'epoch-2'
    const text = server.text
    await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads })
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('online'))
    await vi.waitFor(() => expect(second.session.getText()).toBe(text))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.text).toBe(text)
    release()
  })

  it('does not take the route along when the page was closed during the move to a new id', async () => {
    const page = await createLocalPage('Seite.md', store)
    const oldId = page.reservationId
    const renamed: string[] = []
    const { session } = open(new FakeSyncServer(A, '', oldId), store, oldId, (id) =>
      renamed.push(id),
    )
    await session.ready
    await vi.waitFor(() => expect(session.status.value.connection).toBe('local'))
    // closed while the record takes the new id
    const queue = pageQueue()
    const replace = queue.replace.bind(queue)
    queue.replace = (id, next) => {
      session.close()
      return replace(id, next)
    }
    const newId = (await renew(oldId, store))!
    await vi.waitFor(async () => expect(await queue.get(newId)).toBeDefined())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(renamed).toEqual([])
    expect(await store.get(newId)).toBeDefined()
  })

  describe('text typed while the server adopted the page', () => {
    const type = async (id: string, text: string) => {
      const copy = (await store.get(id))!
      const doc = A.change(A.load<DocContent>(copy.bytes, { actor: copy.actorId }), (d) =>
        A.splice(d, ['content'], 0, 0, text),
      )
      await store.put({ ...copy, bytes: A.save(doc) })
    }

    /** A page the server adopted before `Spaeter` was typed, closed since. */
    async function closedPage() {
      const page = await createLocalPage('Seite.md', store)
      const id = page.reservationId
      const server = new FakeSyncServer(A, '', id)
      const heads = await adopt(server, store, id)
      await type(id, 'Spaeter\n')
      await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads })
      return { id, server }
    }

    it('is sent in the background, and the page stays marked until the server has it', async () => {
      const { id, server } = await closedPage()
      await cleanUpPages(store)
      expect((await unsentPages()).map((r) => r.reservationId)).toEqual([id])
      expect(server.text).not.toContain('Spaeter')
      await sendUnsent({ store, openSession: (page) => open(server, store, page).session })
      expect(server.text.match(/Spaeter/g)).toHaveLength(1)
      expect(await unsentPages()).toEqual([])
    })

    it('is left to an open page, and sent once that closed', async () => {
      const { id, server } = await closedPage()
      const release = (await store.claim(id))!
      const send = () =>
        sendUnsent({
          store,
          openSession: (page) => open(server, store, page).session,
          now: true,
        })
      await send()
      expect(await unsentPages()).toHaveLength(1)
      release()
      await send()
      expect(await unsentPages()).toEqual([])
      expect(server.text).toContain('Spaeter')
    })

    it('stays marked while its copy cannot be read', async () => {
      const { id, server } = await closedPage()
      await cleanUpPages(store)
      const failing: OfflineStore = {
        ...store,
        get: async (key, strict) => {
          if (strict) throw new Error('read failed')
          return undefined
        },
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await sendUnsent({
        store: failing,
        openSession: (page) => open(server, failing, page).session,
        now: true,
      }).catch(() => undefined)
      expect((await unsentPages()).map((r) => r.reservationId)).toEqual([id])
      warn.mockRestore()
      error.mockRestore()
    })

    it('stays marked when an open page closes before it could send it', async () => {
      const page = await createLocalPage('Seite.md', store)
      const id = page.reservationId
      const server = new FakeSyncServer(A, '', id)
      const { session } = open(server, store, id)
      await session.ready
      const heads = await adopt(server, store, id)
      session.applyLocalChanges([{ from: 0, to: 0, insert: 'Spaeter\n' }])
      server.offline = true
      await pageQueue().patch(id, { state: 'done', epoch: 'epoch-new', heads })
      await vi.waitFor(async () => expect((await pageQueue().get(id))!.applied).toBe(true))
      session.close()
      expect(await unsentPages()).toHaveLength(1)
      server.offline = false
      await session.released
      await sendUnsent({ store, openSession: (page) => open(server, store, page).session })
      expect(await unsentPages()).toEqual([])
      expect(server.text.match(/Spaeter/g)).toHaveLength(1)
    })

    it('ends for an editor that opens the page, which shows the text without the server', async () => {
      const { id, server } = await closedPage()
      const hanging = { ...server.api('anna'), wsTicket: () => new Promise<never>(() => undefined) }
      const openHanging = (startAfter?: Promise<void>) => {
        const session = createAutomergeSession({
          documentId: id,
          automerge: A,
          api: hanging,
          store,
          timing,
          localPages: hooks,
          startAfter,
        })
        sessions.push(session)
        return session
      }
      const sending = sendUnsent({ store, openSession: () => openHanging() })
      await vi.waitFor(() => expect(sessions.at(-1)?.getText()).toContain('Spaeter'))
      const editor = openHanging(endBackground(id))
      await editor.ready
      expect(editor.getText()).toContain('Spaeter')
      await sending
      expect(await unsentPages()).toHaveLength(1)
      // it is the editor's now: soon again, not after the pause of a failure
      const due = unsentDueIn(await unsentPages())!
      expect(due).toBeLessThanOrEqual(2_000)
    })

    it('is asked for only once the session in the background gave it up', async () => {
      const { id, server } = await closedPage()
      await cleanUpPages(store)
      const claim = vi.spyOn(store, 'claim')
      let givenUp!: () => void
      const session = createAutomergeSession({
        documentId: id,
        automerge: A,
        api: server.api('anna'),
        store,
        createSocket: server.socketFactory,
        timing,
        localPages: hooks,
        startAfter: new Promise((resolve) => (givenUp = resolve)),
      })
      sessions.push(session)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(claim).not.toHaveBeenCalled()
      givenUp()
      await session.ready
      expect(session.getText()).toContain('Spaeter')
    })

    it('shows the text of a copy another session gives up late, and connects with it', async () => {
      const { id, server } = await closedPage()
      await cleanUpPages(store)
      const release = (await store.claim(id))!
      const api = server.api('anna')
      let tickets = 0
      const sockets: FakeSocket[] = []
      const session = createAutomergeSession({
        documentId: id,
        automerge: A,
        // the first request never gets an answer
        api: {
          ...api,
          wsTicket: () => (tickets++ === 0 ? new Promise<never>(() => undefined) : api.wsTicket()),
        },
        store,
        createSocket: () => {
          sockets.push(server.socketFactory())
          return sockets.at(-1)!
        },
        timing,
        localPages: hooks,
      })
      sessions.push(session)
      await vi.waitFor(() => expect(tickets).toBe(1))
      release()
      await vi.waitFor(() => expect(session.getText()).toContain('Spaeter'), { timeout: 3_000 })
      await vi.waitFor(() => expect(server.text).toContain('Spaeter'))
      expect(sockets[0]!.sent[0]).toMatchObject({
        epoch: 'epoch-new',
        actorId: (await store.get(id))!.actorId,
      })
      await vi.waitFor(async () => expect(await unsentPages()).toEqual([]))
    })

    it('waits longer after a failure, also while another page is open', async () => {
      const { id: failing } = await closedPage()
      const { id: opened } = await closedPage()
      const release = (await store.claim(opened))!
      const tried: string[] = []
      const send = () =>
        sendUnsent({
          store,
          openSession: (page) => {
            tried.push(page)
            throw new Error('no session')
          },
        })
      await send()
      const due = async (id: string) =>
        unsentDueIn((await unsentPages()).filter((r) => r.reservationId === id))
      expect(await due(opened)).toBeLessThanOrEqual(2_000)
      expect(await due(failing)).toBeGreaterThan(30_000)
      await send()
      expect(tried).toEqual([failing])
      release()
    })

    it.each([
      ['read-only', (server: FakeSyncServer) => server.readOnlyUsers.add('anna')],
      [
        'too-large',
        (server: FakeSyncServer) => {
          const connect = server.socketFactory
          server.socketFactory = () => {
            const socket = connect()
            setTimeout(() => socket.serverClose(1009), 5)
            return socket
          }
        },
      ],
    ])('gives up on text the server never takes (%s), until asked again', async (why, refuse) => {
      const { id, server } = await closedPage()
      const connect = server.socketFactory
      refuse(server)
      let attempts = 0
      const send = () =>
        sendUnsent({
          store,
          now: true,
          openSession: (page) => {
            attempts++
            return open(server, store, page).session
          },
        })
      await send()
      const [record] = await unsentPages()
      expect(record).toMatchObject({ stuck: why })
      expect(unsentDueIn([record!])).toBeNull()
      await send()
      expect(attempts).toBe(1)

      server.readOnlyUsers.clear()
      server.socketFactory = connect
      await retryStuck(id)
      await send()
      expect(await unsentPages()).toEqual([])
      expect((await pageQueue().get(id))!.stuck).toBeUndefined()
      expect(server.text).toContain('Spaeter')
    })

    it('leaves text in the memory of another tab to that tab', async () => {
      const { id, server } = await closedPage()
      localStorage.setItem('mkdocseditor-tab-other', String(Date.now()))
      await pageQueue().patch(id, { memoryTab: 'other' })
      // what this tab sees: no copy
      const here = memoryStore()
      const sent = () =>
        sendUnsent({
          store: here,
          now: true,
          openSession: (page) => open(server, here, page).session,
        })
      await cleanUpPages(here)
      await sent()
      expect((await pageQueue().get(id))!.applied).toBeUndefined()
      // the other tab applied the answer, and has not sent the later text yet
      await pageQueue().patch(id, { applied: true, unsent: true })
      await sent()
      expect(await unsentPages()).toHaveLength(1)
      localStorage.removeItem('mkdocseditor-tab-other')
    })

    it('does not take the 404 of a proxy for a deleted page', async () => {
      const { id, server } = await closedPage()
      const mock = createFetchMock({
        [`GET /document/${id}/`]: () => new Response('<h1>404</h1>', { status: 404 }),
      })
      setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
      server.deleted = true
      await sendUnsent({ store, openSession: (page) => open(server, store, page).session })
      expect((await pageQueue().get(id))!.state).toBe('done')
      expect(await unsentPages()).toHaveLength(1)
    })

    it('becomes a refused page when the page was deleted on the server', async () => {
      const { id, server } = await closedPage()
      const mock = createFetchMock({
        [`GET /document/${id}/`]: () => json({ message: 'gone', code: 'not-found' }, 404),
      })
      setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
      server.deleted = true
      await sendUnsent({ store, openSession: (page) => open(server, store, page).session })
      expect(await pageQueue().get(id)).toMatchObject({ state: 'rejected', reason: 'page-deleted' })
      // created again, with the text
      await retryPage(id, store)
      const [again] = await pageQueue().all()
      expect(again).toMatchObject({ state: 'staged', formerIds: [id] })
      expect(again!.applied).toBeUndefined()
      const copy = (await store.get(again!.reservationId))!
      expect(isPlaceholderEpoch(copy.epoch)).toBe(true)
      expect(A.load<DocContent>(copy.bytes).content).toContain('Spaeter')
    })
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
