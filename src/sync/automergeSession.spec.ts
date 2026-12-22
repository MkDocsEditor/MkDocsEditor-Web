import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api'
import { toChangeSet } from '@/editor/binding'
import { FakeSocket, FakeSyncServer } from '@/test/fakeSyncServer'

import { loadAutomerge } from './automerge'
import type { Automerge } from './automerge'
import { createAutomergeSession } from './automergeSession'
import type { AutomergeSessionOptions } from './automergeSession'
import { rebaseChanges } from './rebase'
import type { RebasedPage } from './renamedItems'
import {
  accountStore,
  keptCopies,
  memoryStore,
  refusedCopyId,
  typedCopyId,
  unownedStore,
} from './offlineStore'
import type { OfflineStore, StoredCopy } from './offlineStore'
import type { DocumentSession, TextChange } from './session'
import { applyChanges } from './session'

let A: typeof Automerge
beforeAll(async () => {
  A = await loadAutomerge()
})

const timing = {
  flushMs: 1,
  presenceMs: 1,
  persistMs: 1,
  reloadMs: 5,
  leftTextMs: 5,
  storeFirstMs: 30_000,
  heartbeatMs: 50,
  // long enough for a busy machine: tests about these timeouts set short ones of their own
  timeoutMs: 30_000,
  doubtMs: 30_000,
  connectTimeoutMs: 30_000,
  retryNowMs: 2_000,
  retryClaimMs: 60_000,
  authorshipRefetchMs: 10_000,
  backoffMs: [5, 10, 20],
  rateLimitedMs: 10_000,
}

const content = (copy: { bytes: Uint8Array }) => A.load<{ content: string }>(copy.bytes).content

const sessions: DocumentSession[] = []
afterEach(() => {
  for (const s of sessions.splice(0)) s.close()
})

/** A client: a session plus a mirror of the editor text built only from emitted changes. */
interface ClientOptions {
  documentId?: string
  onRenamed?: (id: string) => void
  timing?: Partial<typeof timing>
  features?: readonly string[]
  automerge?: typeof Automerge
  account?: string
  pathOf?: () => string
  onActorChanged?: (page: RebasedPage) => void
  leftText?: AutomergeSessionOptions['leftText']
}

function client(
  server: FakeSyncServer,
  username: string,
  store: OfflineStore = memoryStore(),
  options: ClientOptions = {},
) {
  const session = createAutomergeSession({
    documentId: options.documentId ?? server.documentId,
    onRenamed: options.onRenamed,
    pathOf: options.pathOf,
    onActorChanged: options.onActorChanged,
    leftText: options.leftText,
    features: Promise.resolve(options.features ?? []),
    automerge: options.automerge ?? A,
    api: server.api(username),
    store,
    account: options.account,
    createSocket: server.socketFactory,
    timing: { ...timing, ...options.timing },
  })
  sessions.push(session)
  let mirror = ''
  session.onRemoteChanges((changes) => {
    mirror = applyChanges(mirror, changes)
  })
  return {
    session,
    store,
    get mirror() {
      return mirror
    },
    /** Types like the editor: the change goes to the session and the mirror. */
    edit(changes: TextChange[]) {
      mirror = applyChanges(mirror, changes)
      session.applyLocalChanges(changes)
    },
    insert(at: number | 'end', text: string) {
      const index = at === 'end' ? mirror.length : at
      this.edit([{ from: index, to: index, insert: text }])
    },
  }
}

/** The length of the text before `changes`: the mirror of a client has them already. */
const lengthBefore = (mirror: string, changes: readonly TextChange[]) =>
  mirror.length - changes.reduce((n, c) => n + c.insert.length - (c.to - c.from), 0)

const online = (c: ReturnType<typeof client>) =>
  vi.waitFor(() => expect(c.session.status.value.connection).toBe('online'))

describe('Automerge session', () => {
  it('loads the server document and reports the user', async () => {
    const server = new FakeSyncServer(A, '# Hallo\n')
    const anna = client(server, 'anna')
    await anna.session.ready
    await online(anna)
    expect(anna.session.getText()).toBe('# Hallo\n')
    expect(anna.mirror).toBe('# Hallo\n')
    expect(anna.session.me.value?.username).toBe('anna')
    expect(anna.session.status.value.readOnly).toBe(false)
    const hello = server.connections[0]!.socket.sent[0]!
    expect(hello).toMatchObject({ type: 'hello', ticket: 'ticket-anna', documentId: 'doc-1' })
    expect(hello.actorId).toMatch(/^[0-9a-f]{32}$/)
    expect(hello.epoch).toBeUndefined()
  })

  it('two clients editing concurrently converge, with non-ASCII text', async () => {
    const server = new FakeSyncServer(A, 'Mitte\n')
    const anna = client(server, 'anna')
    const ben = client(server, 'ben')
    await Promise.all([online(anna), online(ben)])
    anna.insert(0, 'Anna 😀 ')
    ben.insert('end', 'Ben äöü 🎉\n')
    await vi.waitFor(() => {
      expect(anna.session.getText()).toBe(ben.session.getText())
      expect(anna.session.getText()).toContain('Anna 😀')
      expect(anna.session.getText()).toContain('Ben äöü 🎉')
    })
    expect(server.text).toBe(anna.session.getText())
    // the editor mirrors built from change events match the documents
    expect(anna.mirror).toBe(anna.session.getText())
    expect(ben.mirror).toBe(ben.session.getText())
    await vi.waitFor(() => expect(anna.session.status.value.unsynced).toBe(false))
  })

  it('colors remote text by its author at once, before the server says who wrote what', async () => {
    const server = new FakeSyncServer(A, 'Mitte\n')
    const anna = client(server, 'anna')
    await online(anna)
    const ben = client(server, 'ben')
    await online(ben)
    ben.insert(0, 'Ben: ')
    anna.insert('end', 'Anna.')
    await vi.waitFor(() =>
      expect(anna.session.authorship.value).toContainEqual({
        from: 0,
        to: 5,
        username: 'Ben',
        color: '#e8590c',
      }),
    )
    // and the other way round, for an actor that was there before the session started
    await vi.waitFor(() =>
      expect(ben.session.authorship.value).toContainEqual(
        expect.objectContaining({ username: 'Anna', color: '#1971c2' }),
      ),
    )
  })

  it('says which text another writer inserted', async () => {
    const server = new FakeSyncServer(A, 'Hallo')
    const anna = client(server, 'anna')
    const ben = client(server, 'ben')
    await Promise.all([online(anna), online(ben)])
    const seen: { text: string; writer: string }[] = []
    anna.session.onRemoteChanges((_, written) =>
      seen.push(
        ...written().map((w) => ({
          text: anna.session.getText().slice(w.from, w.to),
          writer: w.writer,
        })),
      ),
    )
    ben.insert('end', ' Welt')
    await vi.waitFor(() => expect(seen.map((s) => s.text)).toEqual([' Welt']))
    expect(seen[0]!.writer).toMatch(/^[0-9a-f]{32}$/)
  })

  it('marks the text of an announced agent change to be typed out', async () => {
    const server = new FakeSyncServer(A, 'Hallo')
    const anna = client(server, 'anna')
    await online(anna)
    const seen: { text: string; reveal?: boolean }[] = []
    anna.session.onRemoteChanges((_, written) =>
      seen.push(
        ...written().map((w) => ({
          text: anna.session.getText().slice(w.from, w.to),
          reveal: w.reveal,
        })),
      ),
    )
    server.agentEdit(5, ' Welt')
    await vi.waitFor(() => expect(seen).toEqual([{ text: ' Welt', reveal: true }]))
    // without an announcement, the same agent's text only fades
    server.externalEdit((t) => `${t}!`)
    await vi.waitFor(() => expect(anna.session.getText()).toBe('Hallo Welt!'))
    expect(seen.at(-1)?.reveal).toBeUndefined()
  })

  it('emits precise changes for edits in different places', async () => {
    const server = new FakeSyncServer(A, 'eins zwei drei')
    const anna = client(server, 'anna')
    const ben = client(server, 'ben')
    await Promise.all([online(anna), online(ben)])
    const seen: TextChange[][] = []
    anna.session.onRemoteChanges((c) => seen.push([...c]))
    ben.edit([
      { from: 0, to: 4, insert: 'EINS' },
      { from: 10, to: 14, insert: 'DREI' },
    ])
    await vi.waitFor(() => expect(anna.session.getText()).toBe('EINS zwei DREI'))
    // never a single replacement of the whole text
    for (const changes of seen) for (const c of changes) expect(c.to - c.from).toBeLessThan(10)
  })

  it('keeps offline edits and merges them after the reconnect', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const anna = client(server, 'anna')
    const ben = client(server, 'ben')
    await Promise.all([online(anna), online(ben)])

    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    anna.insert(0, 'offline von Anna. ')
    expect(anna.session.status.value.unsynced).toBe(true)

    server.offline = false
    // meanwhile on the server: ben edits after his reconnect, and the file changes on disk
    await online(ben)
    ben.insert('end', 'Ben war hier.\n')
    server.externalEdit((t) => t + 'Von der Platte.\n')

    await vi.waitFor(() => {
      for (const t of [anna.session.getText(), ben.session.getText(), server.text]) {
        expect(t).toContain('offline von Anna.')
        expect(t).toContain('Ben war hier.')
        expect(t).toContain('Von der Platte.')
      }
      expect(anna.session.getText()).toBe(server.text)
    })
    expect(anna.mirror).toBe(anna.session.getText())
    // the reconnect sent the known epoch
    const hellos = server.connections
      .find((c) => c.user.username === 'anna')!
      .socket.sent.filter((m) => m.type === 'hello')
    expect(hellos[0]?.epoch).toBe('epoch-1')
  })

  it('survives a reload with unsynced edits (persisted copy)', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'nicht verloren\n')
    await vi.waitFor(async () => expect((await store.get('doc-1'))?.bytes).toBeDefined())
    first.session.close()
    await new Promise((r) => setTimeout(r, 20))

    // "reload": a new session with the same store, still offline
    const second = client(server, 'anna', store)
    await second.session.ready
    expect(second.session.getText()).toBe('Hallo\nnicht verloren\n')
    expect(second.session.status.value.unsynced).toBe(true)
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('Hallo\nnicht verloren\n'))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
  })

  it('re-applies unsynced edits when the server starts a new epoch', async () => {
    const server = new FakeSyncServer(A, 'Zeile 1\nZeile 2\n')
    const anna = client(server, 'anna')
    await online(anna)
    server.offline = true
    server.restartWithNewEpoch('Zeile 1\nZeile 2\nvon Git\n')
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    anna.insert(0, 'Neu: ')
    server.offline = false
    await vi.waitFor(() => {
      expect(server.text).toBe('Neu: Zeile 1\nZeile 2\nvon Git\n')
      expect(anna.session.getText()).toBe(server.text)
    })
    expect(anna.mirror).toBe(anna.session.getText())
  })

  it('tells the new actor of its unsynced edits, and where the page was when they were made', async () => {
    const server = new FakeSyncServer(A, 'eins\n')
    const store = memoryStore()
    let path = 'Garten/Plan.md'
    const changed: RebasedPage[] = []
    const options = {
      pathOf: () => path,
      onActorChanged: (page: RebasedPage) => changed.push(page),
    }
    const first = client(server, 'anna', store, options)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', '[Beete](Beete.md)')
    // the tree is loaded again before the page connects, and the user types on
    path = 'Archiv/Plan.md'
    const before = Date.now()
    first.insert('end', '!')
    first.session.close()
    await vi.waitFor(async () => expect((await store.get('doc-1'))?.path).toBe('Garten/Plan.md'))
    const typedAt = (await store.get('doc-1'))!.typedAt!
    expect(typedAt).toBeGreaterThanOrEqual(before)

    server.offline = false
    server.restartWithNewEpoch('eins\n')
    const again = client(server, 'anna', store, options)
    await online(again)
    expect(changed).toEqual([
      {
        id: 'doc-1',
        actorId: again.session.linkSource()!.actorId,
        text: 'eins\n[Beete](Beete.md)!',
        paths: ['Garten/Plan.md', 'Archiv/Plan.md'],
        // of the user's edit, not of the rebase
        typedAt,
      },
    ])
    // once all is synced, the next edits start where the page is now
    await vi.waitFor(() => expect(again.session.status.value.unsynced).toBe(false))
    await vi.waitFor(async () => expect((await store.get('doc-1'))?.typedAt).toBeUndefined())
    again.insert('end', 'x')
    await vi.waitFor(async () => expect((await store.get('doc-1'))?.path).toBe('Archiv/Plan.md'))
  })

  it('knows no time for a new actor that took over nothing', async () => {
    const server = new FakeSyncServer(A, 'eins\n')
    const changed: RebasedPage[] = []
    const onActorChanged = (page: RebasedPage) => changed.push(page)
    const anna = client(server, 'anna', memoryStore(), { onActorChanged })
    await online(anna)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    // typed and deleted again
    anna.insert(0, 'x')
    anna.edit([{ from: 0, to: 1, insert: '' }])
    expect(anna.session.status.value.unsynced).toBe(true)
    server.offline = false
    server.restartWithNewEpoch('zwei\n')
    await online(anna)
    const { actorId } = anna.session.linkSource()!
    expect(changed).toMatchObject([{ actorId, text: 'zwei\n', typedAt: undefined }])
  })

  it('keeps the time of the unsynced edits through a second epoch and changes of others', async () => {
    const server = new FakeSyncServer(A, 'eins\n')
    const store = memoryStore()
    const changed: RebasedPage[] = []
    const options = { onActorChanged: (page: RebasedPage) => changed.push(page) }
    const first = client(server, 'anna', store, options)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'zwei')
    first.session.close()
    await first.session.released
    // typed long ago
    const typedAt = 1_000
    await store.put({ ...(await store.get('doc-1'))!, typedAt })

    // the server takes no changes meanwhile, so the edit stays unsynced
    server.offline = false
    server.readOnlyUsers.add('anna')
    server.restartWithNewEpoch('eins\nvon Git\n')
    const again = client(server, 'anna', store, options)
    await online(again)
    server.restartWithNewEpoch('eins\nvon Git\nnoch mehr\n')
    await vi.waitFor(() => expect(changed).toHaveLength(2))
    expect(changed.map((page) => page.typedAt)).toEqual([typedAt, typedAt])
  })

  it('applies an edit once when only its acknowledgement was lost before a new epoch', async () => {
    const server = new FakeSyncServer(A, 'start\nmore\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    first.insert('end', 'EARLIER\n')
    await vi.waitFor(() => expect(server.text).toContain('EARLIER'))
    await vi.waitFor(() => expect(first.session.status.value.unsynced).toBe(false))
    // the server takes the next edit, and nothing it answers arrives any more
    server.connections[0]!.socket.mute()
    first.insert(5, '\nLAST')
    await vi.waitFor(() => expect(server.text).toBe('start\nLAST\nmore\nEARLIER\n'))
    first.session.close()
    await vi.waitFor(async () => expect(content((await store.get('doc-1'))!)).toContain('LAST'))

    server.restartWithNewEpoch(server.text)
    const second = client(server, 'anna', store)
    await online(second)
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    expect(second.session.getText()).toBe('start\nLAST\nmore\nEARLIER\n')
    expect(second.mirror).toBe(second.session.getText())
    expect(server.text).toBe('start\nLAST\nmore\nEARLIER\n')
  })

  it('stores when its actor typed last, also once the server has all', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    const before = Date.now()
    first.insert(0, 'x')
    await vi.waitFor(() => expect(first.session.status.value.unsynced).toBe(false))
    first.session.close()
    await first.session.released
    const copy = (await store.get('doc-1'))!
    expect(copy.typedAt).toBeUndefined()
    expect(copy.actorTypedAt).toBeGreaterThanOrEqual(before)

    const reopened = async () => {
      const next = client(server, 'anna', store)
      await online(next)
      server.externalEdit((t) => `${t}!`)
      await vi.waitFor(async () => expect(content((await store.get('doc-1'))!)).toBe(server.text))
      next.session.close()
      await next.session.released
      return (await store.get('doc-1'))!.actorTypedAt
    }
    expect(await reopened()).toBe(copy.actorTypedAt)
    // a record of an older version does not say it
    await store.put({ ...copy, actorTypedAt: undefined })
    expect(await reopened()).toBe(Infinity)
  })

  it('leaves a caret in text that stayed at its text when the server starts a new epoch', async () => {
    const server = new FakeSyncServer(A, 'Der erste Satz.\nIn der Mitte.\nDas Ende.\n')
    const anna = client(server, 'anna')
    await online(anna)
    // the editor's caret after "Mitte", mapped as CodeMirror maps it
    let caret = anna.mirror.indexOf('Mitte') + 5
    anna.session.onRemoteChanges((changes) => {
      caret = toChangeSet(changes, lengthBefore(anna.mirror, changes)).mapPos(caret)
    })
    server.offline = true
    server.restartWithNewEpoch('Ganz neu.\nIn der Mitte.\nDas Ende. Mehr.\n')
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    server.offline = false
    await vi.waitFor(() => expect(anna.mirror).toBe('Ganz neu.\nIn der Mitte.\nDas Ende. Mehr.\n'))
    expect(caret).toBe(anna.mirror.indexOf('Mitte') + 5)
  })

  it('keeps file changes after the insert position in a new epoch', async () => {
    const server = new FakeSyncServer(A, 'Zeile 1')
    const anna = client(server, 'anna')
    await online(anna)
    server.offline = true
    server.restartWithNewEpoch('Zeile 1\nvon Git\n')
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    anna.insert(7, ' offline')
    server.offline = false
    await vi.waitFor(() => {
      expect(server.text).toBe('Zeile 1 offline\nvon Git\n')
      expect(anna.session.getText()).toBe(server.text)
    })
    expect(anna.mirror).toBe(anna.session.getText())
  })

  it('shares cursors as Automerge cursors that follow concurrent edits', async () => {
    const server = new FakeSyncServer(A, 'Hallo Welt')
    const anna = client(server, 'anna')
    const ben = client(server, 'ben')
    await Promise.all([online(anna), online(ben)])
    anna.session.setLocalSelections([{ anchor: 6, head: 10 }])
    await vi.waitFor(() =>
      expect(ben.session.peers.value).toEqual([
        expect.objectContaining({
          username: 'anna',
          displayName: 'Anna',
          color: '#1971c2',
          selections: [{ anchor: 6, head: 10 }],
        }),
      ]),
    )
    ben.insert(0, '>> ')
    await vi.waitFor(() =>
      expect(ben.session.peers.value[0]?.selections).toEqual([{ anchor: 9, head: 13 }]),
    )
    // a caret after the last character travels as the reserved cursor "end"
    anna.session.setLocalSelections([{ anchor: 10, head: 10 }])
    await vi.waitFor(() => {
      const sent = server.connections.find((c) => c.user.username === 'anna')!.socket.sent
      expect(sent.filter((m) => m.type === 'presence').at(-1)).toMatchObject({
        selections: [{ anchor: 'end', head: 'end' }],
      })
    })
    await vi.waitFor(() =>
      expect(ben.session.peers.value[0]?.selections).toEqual([{ anchor: 13, head: 13 }]),
    )
    anna.session.close()
    await vi.waitFor(() => expect(ben.session.peers.value).toEqual([]))
  })

  it('tells a server with presence-indexes the position as code points at its heads', async () => {
    const server = new FakeSyncServer(A, 'Grüße 😀 Welt')
    const anna = client(server, 'anna', memoryStore(), { features: ['presence-indexes'] })
    await online(anna)
    const sent = () =>
      server.connections
        .find((c) => c.user.username === 'anna')!
        .socket.sent.filter((m) => m.type === 'presence')
        .at(-1)
    // "Welt" selected, after the emoji of two UTF-16 units; the whole text on screen
    anna.session.setLocalViewport({ top: 0, bottom: 12 })
    anna.session.setLocalSelections([{ anchor: 9, head: 13 }])
    await vi.waitFor(() =>
      expect(sent()).toMatchObject({
        at: {
          revision: anna.session.sharedRevision(),
          selections: [{ anchor: 8, head: 12 }],
          viewport: { top: 0, bottom: 11 },
        },
      }),
    )
    // the whole position every time: the viewport is in it although only the cursor moved
    anna.session.setLocalSelections([{ anchor: 13, head: 13 }])
    await vi.waitFor(() =>
      expect(sent()).toMatchObject({
        at: { selections: [{ anchor: 12, head: 12 }], viewport: { top: 0, bottom: 11 } },
      }),
    )
    // nothing of the page shown: no viewport, still the cursor
    anna.session.setLocalViewport(null)
    anna.session.setLocalSelections([])
    await vi.waitFor(() =>
      expect(sent()?.at).toEqual({ revision: expect.any(String), selections: [] }),
    )
  })

  it('sends no indexes to a server without presence-indexes', async () => {
    const server = new FakeSyncServer(A, 'Hallo')
    const anna = client(server, 'anna')
    await online(anna)
    anna.session.setLocalSelections([{ anchor: 2, head: 2 }])
    const sent = () =>
      server.connections
        .find((c) => c.user.username === 'anna')!
        .socket.sent.filter((m) => m.type === 'presence')
    await vi.waitFor(() => expect(sent().length).toBeGreaterThan(0))
    expect(sent().every((m) => !('at' in m))).toBe(true)
  })

  it('is read-only for readers and never sends their text to others', async () => {
    const server = new FakeSyncServer(A, 'Nur lesen')
    server.readOnlyUsers.add('carla')
    const carla = client(server, 'carla')
    const anna = client(server, 'anna')
    await Promise.all([online(carla), online(anna)])
    expect(carla.session.status.value.readOnly).toBe(true)
    carla.session.applyLocalChanges([{ from: 0, to: 0, insert: 'X' }])
    expect(carla.session.getText()).toBe('Nur lesen')
    anna.insert(0, 'Anna: ')
    await vi.waitFor(() => expect(carla.session.getText()).toBe('Anna: Nur lesen'))
  })

  it('closes for good when the document is deleted, keeping the text', async () => {
    const server = new FakeSyncServer(A, 'weg')
    const anna = client(server, 'anna')
    await online(anna)
    const ticketsBefore = server.ticketsIssued
    server.disconnectAll(4004)
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(anna.session.status.value.message).toContain('deleted')
    expect(anna.session.getText()).toBe('weg')
    await new Promise((r) => setTimeout(r, 50))
    expect(server.ticketsIssued).toBe(ticketsBefore)
  })

  it('does not call a page deleted that the server cannot open', async () => {
    const server = new FakeSyncServer(A, 'da')
    const anna = client(server, 'anna')
    await online(anna)
    // the file on disk is not UTF-8 any more: an error, then the same close code
    for (const { socket } of server.connections)
      socket.deliver({ type: 'error', code: 'bad-request', message: 'the file is not valid UTF-8' })
    await new Promise((r) => setTimeout(r, 5))
    server.disconnectAll(4004)
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(anna.session.status.value).toMatchObject({ failure: 'refused' })
    expect(anna.session.status.value.message).not.toContain('deleted')
    expect(anna.session.status.value.message).toContain('the file is not valid UTF-8')
    expect(anna.session.getText()).toBe('da')
  })

  it('does not reconnect when the server refuses changes as too large, keeping the text', async () => {
    const server = new FakeSyncServer(A, 'groß')
    const anna = client(server, 'anna')
    await online(anna)
    const ticketsBefore = server.ticketsIssued
    server.disconnectAll(1009)
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(anna.session.status.value.message).toContain('too large')
    expect(anna.session.getText()).toBe('groß')
    await new Promise((r) => setTimeout(r, 50))
    expect(server.ticketsIssued).toBe(ticketsBefore)
  })

  it('waits at least its time before reconnecting when the server is rate-limited, also on a key', async () => {
    const server = new FakeSyncServer(A, 'warte')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { rateLimitedMs: 400, retryNowMs: 0 },
    })
    await online(anna)
    const ticketsBefore = server.ticketsIssued
    const closedAt = Date.now()
    server.disconnectAll(1013)
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    // typing would retry at once (retryNowMs 0), but not before the server's time
    anna.insert('end', '!')
    await new Promise((r) => setTimeout(r, 100))
    expect(server.ticketsIssued).toBe(ticketsBefore)
    await online(anna)
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(400)
    expect(server.ticketsIssued).toBe(ticketsBefore + 1)
    await vi.waitFor(() => expect(server.text).toBe('warte!'))
  })

  it('reconnects when the server stays silent (heartbeat timeout)', async () => {
    const server = new FakeSyncServer(A, 'still')
    const anna = client(server, 'anna', memoryStore(), { timing: { timeoutMs: 400 } })
    await online(anna)
    // the server stops answering without closing the socket
    const socket = server.connections[0]!.socket
    socket.mute()
    await vi.waitFor(() => expect(server.ticketsIssued).toBeGreaterThan(1), { timeout: 3000 })
    await online(anna)
  })

  it('answers server messages with heartbeats while its timers do not run', async () => {
    const server = new FakeSyncServer(A, 'Text')
    // like a background tab: timers are throttled, websocket messages still arrive
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as never)
    const anna = client(server, 'anna', memoryStore(), { timing: { heartbeatMs: 300 } })
    await online(anna)
    setIntervalSpy.mockRestore()
    const socket = server.connections[0]!.socket
    const sent = socket.sent
    // nothing arrives meanwhile (on a busy machine, the sync could still be going on): without
    // timers, nothing is sent either
    socket.mute()
    await new Promise((r) => setTimeout(r, 310))
    expect(sent.filter((m) => m.type === 'heartbeat')).toEqual([])
    socket.mute(false)
    // the clock stops: however slow the machine, the next heartbeat is not due yet
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      server.heartbeat()
      await vi.waitFor(() => expect(sent.filter((m) => m.type === 'heartbeat')).toHaveLength(1))
      // only as often as heartbeats are due
      server.heartbeat()
      await new Promise((r) => setTimeout(r, 20))
      expect(sent.filter((m) => m.type === 'heartbeat')).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('Automerge session: staying connected', () => {
  const never = () => new Promise<never>(() => undefined)

  it('gives up on a ticket request that hangs', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const api = server.api('anna')
    const wsTicket = vi.spyOn(api, 'wsTicket').mockImplementationOnce(never)
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api,
      store: memoryStore(),
      createSocket: server.socketFactory,
      timing: { ...timing, connectTimeoutMs: 50 },
    })
    sessions.push(session)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    expect(wsTicket).toHaveBeenCalledTimes(2)
  })

  it('gives up on a socket that never opens and ignores it afterwards', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const stuck = new FakeSocket(server)
    stuck.keepConnecting = true
    const close = vi.spyOn(stuck, 'close')
    const createSocket = vi.fn(server.socketFactory).mockReturnValueOnce(stuck)
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api: server.api('anna'),
      store: memoryStore(),
      createSocket,
      timing: { ...timing, connectTimeoutMs: 50 },
    })
    sessions.push(session)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    expect(close).toHaveBeenCalled()
    const fresh = server.connections[0]!.socket
    const helloCount = fresh.sent.filter((m) => m.type === 'hello').length

    // the old socket opens and closes late: it must not touch the new connection
    stuck.readyState = 1
    stuck.onopen?.({})
    stuck.onclose?.({ code: 1006 })
    expect(fresh.sent.filter((m) => m.type === 'hello')).toHaveLength(helloCount)
    expect(stuck.sent).toEqual([])
    expect(session.status.value.connection).toBe('online')
  })

  it('typing ends a long backoff', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { backoffMs: [60_000], retryNowMs: 0 },
    })
    await online(anna)
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    anna.insert('end', '!')
    await vi.waitFor(() => expect(server.text).toBe('Text!'))
    await online(anna)
  })

  it('does not retry on every keystroke', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { backoffMs: [60_000], retryNowMs: 60_000 },
    })
    await online(anna)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    const tickets = server.ticketsIssued
    for (const c of 'abc') anna.insert('end', c)
    await new Promise((r) => setTimeout(r, 30))
    expect(server.ticketsIssued).toBe(tickets)
  })

  it.each([
    ['visibilitychange', () => document.dispatchEvent(new Event('visibilitychange'))],
    ['resume', () => document.dispatchEvent(new Event('resume'))],
    ['pageshow', () => globalThis.dispatchEvent(new Event('pageshow'))],
    ['focus', () => globalThis.dispatchEvent(new Event('focus'))],
    ['online', () => globalThis.dispatchEvent(new Event('online'))],
  ])('%s ends a long backoff', async (_name, wake) => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { backoffMs: [60_000], retryNowMs: 0 },
    })
    await online(anna)
    const tickets = server.ticketsIssued
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    wake()
    await online(anna)
    expect(server.ticketsIssued).toBe(tickets + 1)
  })

  it('a page coming back drops a socket that has been silent too long', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { timeoutMs: 60_000, doubtMs: 30, retryNowMs: 0, backoffMs: [60_000] },
    })
    await online(anna)
    const old = server.connections[0]!.socket
    old.mute()
    await new Promise((r) => setTimeout(r, 50))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(old.readyState).toBe(3)
    expect(anna.session.status.value.connection).toBe('offline')
    await online(anna)
    expect(server.ticketsIssued).toBe(2)
  })

  it('a page coming back keeps a working socket', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { timeoutMs: 60_000, doubtMs: 60_000, retryNowMs: 0 },
    })
    await online(anna)
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise((r) => setTimeout(r, 30))
    expect(server.ticketsIssued).toBe(1)
    expect(anna.session.status.value.connection).toBe('online')
  })

  it('typing on a dead socket reconnects sooner than the normal timeout', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      // the check runs at most every second by default, as long as `vi.waitFor` waits
      timing: { timeoutMs: 60_000, doubtMs: 100, heartbeatMs: 50 },
    })
    await online(anna)
    const dead = server.connections[0]!.socket
    dead.mute()
    anna.insert('end', '!')
    await vi.waitFor(() => expect(server.ticketsIssued).toBe(2))
    await vi.waitFor(() => expect(server.text).toBe('Text!'))
  })

  it('edits lost on a dying connection arrive after the reconnect', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), { timing: { doubtMs: 100 } })
    await online(anna)
    // the socket accepts messages but they never arrive
    const dead = server.connections[0]!.socket
    dead.send = () => undefined
    dead.mute()
    anna.insert('end', ' eins')
    await new Promise((r) => setTimeout(r, 20))
    anna.insert('end', ' zwei')
    await vi.waitFor(() => expect(server.text).toBe('Text eins zwei'))
    await vi.waitFor(() => expect(anna.session.status.value.unsynced).toBe(false))
  })

  it('sends a pending edit at once when the page goes to the background', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { flushMs: 60_000, timeoutMs: 60_000 },
    })
    await online(anna)
    anna.insert('end', '!')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    visibility.mockRestore()
    await vi.waitFor(() => expect(server.text).toBe('Text!'))
  })

  it('stops watching the page when closed', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna')
    await online(anna)
    anna.session.close()
    const tickets = server.ticketsIssued
    globalThis.dispatchEvent(new Event('online'))
    await new Promise((r) => setTimeout(r, 20))
    expect(server.ticketsIssued).toBe(tickets)
  })
})

describe('Automerge session: answers of the server', () => {
  it('reconnects after a changed role and applies it', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna')
    await online(anna)
    server.readOnlyUsers.add('anna')
    server.refuse(server.connections[0]!.socket, 'unauthorized')
    await vi.waitFor(() => expect(anna.session.status.value.readOnly).toBe(true))
    await online(anna)
    expect(anna.session.status.value.message).toContain('only read')

    server.readOnlyUsers.delete('anna')
    server.refuse(server.connections[0]!.socket, 'unauthorized')
    await vi.waitFor(() => expect(anna.session.status.value.readOnly).toBe(false))
    await online(anna)
    anna.insert('end', '!')
    await vi.waitFor(() => expect(server.text).toBe('Text!'))
  })

  it('stops after a second refusal in a row', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna')
    await online(anna)
    const original = server.receive.bind(server)
    server.receive = (socket, message) =>
      message.type === 'hello' ? server.refuse(socket, 'unauthorized') : original(socket, message)
    server.refuse(server.connections[0]!.socket, 'unauthorized')
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(anna.session.status.value.message).toContain('refused')
    expect(server.ticketsIssued).toBe(2)
  })

  it('does not publish the edits of a refused actor, and keeps them aside', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'von Anna\n')
    first.session.close()
    await vi.waitFor(async () =>
      expect(content((await store.get('doc-1'))!)).toBe('Hallo\nvon Anna\n'),
    )
    const stored = (await store.get('doc-1'))!
    server.foreignActors.add(stored.actorId)
    server.offline = false

    const ben = client(server, 'ben', store)
    await vi.waitFor(() => expect(ben.session.getText()).toBe('Hallo\n'))
    await online(ben)
    expect(ben.mirror).toBe('Hallo\n')
    ben.insert('end', 'von Ben\n')
    await vi.waitFor(() => expect(server.text).toBe('Hallo\nvon Ben\n'))
    await vi.waitFor(async () =>
      expect((await store.get('doc-1'))!.actorId).not.toBe(stored.actorId),
    )
    expect(content((await store.get(refusedCopyId('doc-1', stored.actorId)))!)).toBe(
      'Hallo\nvon Anna\n',
    )
    // the page hears of it: "Kept copies" reads again, and the message says why
    expect(ben.session.status.value.keptVersion).toBe(1)
    expect(ben.session.status.value.message).toMatch(/another account.*only kept until this tab/)
  })

  it('reports a page deleted while the client was away, keeping the text', async () => {
    const server = new FakeSyncServer(A, 'weg')
    const anna = client(server, 'anna')
    await online(anna)
    server.deleted = true
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(anna.session.status.value.message).toContain('deleted')
    expect(anna.session.getText()).toBe('weg')
  })

  it('keeps reconnecting when a proxy answers 404 while the backend restarts', async () => {
    const server = new FakeSyncServer(A, 'da')
    const api = server.api('anna')
    // no code of the backend
    const getDocument = vi.fn(() => Promise.reject(new ApiError('404 page not found', 404)))
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api: { ...api, getDocument },
      store: memoryStore(),
      createSocket: server.socketFactory,
      timing,
    })
    sessions.push(session)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    server.deleted = true
    server.disconnectAll()
    await vi.waitFor(() => expect(getDocument).toHaveBeenCalled())
    server.deleted = false
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
  })

  it('keeps reconnecting when the upgrade fails but the page exists', async () => {
    const server = new FakeSyncServer(A, 'da')
    const api = server.api('anna')
    const getDocument = vi.spyOn(api, 'getDocument')
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api,
      store: memoryStore(),
      createSocket: server.socketFactory,
      timing,
    })
    sessions.push(session)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    // the check says that it exists (a proxy problem, for example)
    getDocument.mockResolvedValue({})
    server.deleted = true
    server.disconnectAll()
    await vi.waitFor(() => expect(session.status.value.connection).not.toBe('online'))
    await vi.waitFor(() => expect(getDocument).toHaveBeenCalled())
    server.deleted = false
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
  })
})

describe('Automerge session: sync robustness', () => {
  it('keeps offline edits when a new epoch interrupts the first sync after a reconnect', async () => {
    const server = new FakeSyncServer(A, 'Zeile\n')
    const anna = client(server, 'anna')
    await online(anna)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    anna.insert(0, 'Offline. ')
    server.externalEdit((t) => t + 'Von Platte.\n')
    await new Promise((r) => setTimeout(r, 5))

    // the server dies when the client answers its first sync message, and has lost its state
    const receive = server.receive.bind(server)
    let syncMessages = 0
    server.receive = (socket, message) => {
      if (message.type === 'sync-request' && ++syncMessages === 2) {
        server.receive = receive
        server.restartWithNewEpoch()
        return
      }
      receive(socket, message)
      // like the real server, which starts the sync loop itself after `initial-content`
      if (message.type === 'hello') server.syncAll()
    }
    server.offline = false
    await vi.waitFor(() => {
      expect(server.text).toContain('Offline. ')
      expect(server.text).toContain('Von Platte.')
      expect(anna.session.getText()).toBe(server.text)
    })
  })

  /**
   * A stored copy of `server`'s page with an offline edit, whose server heads are replaced by
   * `heads`; then the server starts a new epoch from `fileText`.
   */
  async function copyWithHeads(
    server: FakeSyncServer,
    heads: string[],
    fileText: string,
    store: OfflineStore = memoryStore(),
  ) {
    const first = client(server, 'anna', store)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'Offline.\n')
    first.session.close()
    await vi.waitFor(async () => expect(content((await store.get('doc-1'))!)).toContain('Offline.'))
    const stored = (await store.get('doc-1'))!
    await store.put({ ...stored, serverHeads: heads })
    server.restartWithNewEpoch(fileText)
    server.offline = false
    return { store, stored }
  }

  for (const [name, heads] of [
    ['no server heads', []],
    ['server heads it does not have', ['ab'.repeat(32)]],
  ] as const) {
    it(`keeps offline edits aside instead of losing them in a new epoch, with ${name}`, async () => {
      const server = new FakeSyncServer(A, 'Zeile\n')
      const { store, stored } = await copyWithHeads(server, [...heads], 'Zeile\nVon Git.\n')

      const anna = client(server, 'anna', store)
      await online(anna)
      expect(anna.session.getText()).toBe('Zeile\nVon Git.\n')
      expect(anna.mirror).toBe(anna.session.getText())
      expect(server.text).toBe('Zeile\nVon Git.\n')
      // a store in memory: the text only stays while the tab is open
      await vi.waitFor(() =>
        expect(anna.session.status.value.message).toMatch(
          /could not be merged.*only kept until this tab is closed/,
        ),
      )
      const aside = await store.get(refusedCopyId('doc-1', stored.actorId))
      expect(content(aside!)).toBe('Zeile\nOffline.\n')
    })
  }

  it('says that the text set aside is kept in the browser when the store keeps it', async () => {
    const server = new FakeSyncServer(A, 'Zeile\n')
    const memory = memoryStore()
    const durable: OfflineStore = {
      ...memory,
      put: async (copy) => {
        await memory.put(copy)
        return true
      },
    }
    const { store } = await copyWithHeads(server, [], 'Zeile\nVon Git.\n', durable)

    const anna = client(server, 'anna', store)
    await online(anna)
    await vi.waitFor(() =>
      expect(anna.session.status.value.message).toMatch(
        /could not be merged.*kept in this browser, under "Kept copies"/,
      ),
    )
  })

  it('keeps the read-only hint next to the message about the text set aside', async () => {
    const server = new FakeSyncServer(A, 'Zeile\n')
    const { store } = await copyWithHeads(server, [], 'Zeile\nVon Git.\n')
    server.readOnlyUsers.add('anna')

    const anna = client(server, 'anna', store)
    await online(anna)
    await vi.waitFor(() => expect(anna.session.status.value.keptVersion).toBe(1))
    expect(anna.session.status.value.message).toMatch(
      /could not be merged.*You can only read this page\./,
    )
  })

  it('says that the text could not be kept when setting it aside fails', async () => {
    const server = new FakeSyncServer(A, 'Zeile\n')
    const memory = memoryStore()
    const failing: OfflineStore = {
      ...memory,
      put: async (copy) => {
        if (copy.documentId.startsWith('refused:')) throw new Error('disk full')
        return memory.put(copy)
      },
    }
    const { store } = await copyWithHeads(server, [], 'Zeile\nVon Git.\n', failing)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const anna = client(server, 'anna', store)
    await online(anna)
    await vi.waitFor(() =>
      expect(anna.session.status.value.message).toMatch(
        /could not be merged.*Your text could not be kept\./,
      ),
    )
    expect(anna.session.status.value.message).not.toContain('kept in this browser')
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('says nothing when a copy without server heads has the text of the new epoch', async () => {
    const server = new FakeSyncServer(A, 'Zeile\n')
    const { store, stored } = await copyWithHeads(server, [], 'Zeile\nOffline.\n')

    const anna = client(server, 'anna', store)
    await online(anna)
    expect(anna.session.getText()).toBe('Zeile\nOffline.\n')
    expect(anna.session.status.value.message).toBeUndefined()
    expect(await store.get(refusedCopyId('doc-1', stored.actorId))).toBeUndefined()
  })

  it('stores the server heads that only an acknowledgement advanced', async () => {
    const server = new FakeSyncServer(A, 'Zeile\n')
    const store = memoryStore()
    const anna = client(server, 'anna', store)
    await online(anna)
    anna.insert('end', 'Bestätigt.\n')
    await vi.waitFor(() => expect(server.text).toBe('Zeile\nBestätigt.\n'))
    await vi.waitFor(() => expect(anna.session.status.value.unsynced).toBe(false))
    await vi.waitFor(async () => {
      const stored = (await store.get('doc-1'))!
      expect(content(stored)).toBe('Zeile\nBestätigt.\n')
      expect([...stored.serverHeads].sort()).toEqual([...A.getHeads(A.load(stored.bytes))].sort())
    })
    anna.session.close()
    await new Promise((r) => setTimeout(r, 5))

    // a reload while offline: nothing is unsynced, and a new epoch applies nothing twice
    server.offline = true
    server.restartWithNewEpoch()
    const again = client(server, 'anna', store)
    await again.session.ready
    expect(again.session.status.value.unsynced).toBe(false)
    server.offline = false
    await online(again)
    expect(again.session.getText()).toBe('Zeile\nBestätigt.\n')
    expect(server.text).toBe('Zeile\nBestätigt.\n')
  })

  it('reconnects when the initial content cannot be loaded', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const socketFactory = server.socketFactory
    const deliverBroken = (socket: FakeSocket) => {
      const deliver = socket.deliver.bind(socket)
      socket.deliver = (message) =>
        deliver(
          message.type === 'initial-content' ? { ...message, documentState: 'AAAA' } : message,
        )
      return socket
    }
    const createSocket = vi
      .fn(socketFactory)
      .mockImplementationOnce(() => deliverBroken(socketFactory()))
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api: server.api('anna'),
      store: memoryStore(),
      createSocket,
      timing: { ...timing, timeoutMs: 60_000 },
    })
    sessions.push(session)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    expect(session.getText()).toBe('Text')
  })

  it('reconnects when a sync message cannot be applied', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), { timing: { timeoutMs: 60_000 } })
    await online(anna)
    server.connections[0]!.socket.deliver({ type: 'sync-request', syncMessage: 'AAAA' })
    await vi.waitFor(() => expect(server.ticketsIssued).toBe(2))
    await online(anna)
  })

  it('backs off when sync messages keep failing', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), {
      timing: { timeoutMs: 60_000, backoffMs: [1, 60_000] },
    })
    await online(anna)
    server.connections[0]!.socket.deliver({ type: 'sync-request', syncMessage: 'AAAA' })
    await vi.waitFor(() => expect(server.ticketsIssued).toBe(2))
    await online(anna)
    server.connections.at(-1)!.socket.deliver({ type: 'sync-request', syncMessage: 'AAAA' })
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('offline'))
    await new Promise((r) => setTimeout(r, 30))
    expect(server.ticketsIssued).toBe(2)
  })

  it('ignores a bad presence message without dropping the connection', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), { timing: { timeoutMs: 60_000 } })
    await online(anna)
    const socket = server.connections[0]!.socket
    socket.onmessage?.({ data: 'kein JSON' })
    socket.deliver({ type: 'presence' })
    await new Promise((r) => setTimeout(r, 20))
    expect(server.ticketsIssued).toBe(1)
  })
})

describe('Automerge session: other changes under the numbers of a stored copy', () => {
  const actors = (doc: Parameters<typeof A.getAllChanges>[0]) => [
    ...new Set(A.getAllChanges(doc).map((change) => A.decodeChange(change).actor)),
  ]

  /**
   * The stored copy from before the last edit of its session, which the server has: the browser
   * was killed after sending it. `edit` is what the copy got after that, by the same actor.
   */
  async function killed(server: FakeSyncServer, store: OfflineStore, edit = '') {
    const first = client(server, 'anna', store)
    await online(first)
    first.insert('end', 'gespeichert\n')
    await vi.waitFor(() => expect(first.session.status.value.unsynced).toBe(false))
    await vi.waitFor(async () =>
      expect((await store.get('doc-1'))?.serverHeads).toEqual(A.getHeads(server.doc)),
    )
    const copy = (await store.get('doc-1'))!
    first.insert('end', 'nur gesendet\n')
    await vi.waitFor(() => expect(server.text).toContain('nur gesendet'))
    first.session.close()
    await first.session.released
    const doc = A.load<{ content: string }>(copy.bytes, { actor: copy.actorId })
    const edited = A.change(doc, (d) => A.splice(d, ['content'], 0, 0, edit))
    const stored = { ...copy, bytes: A.save(edit ? edited : doc), typedAt: 5 }
    await store.put(stored)
    return stored
  }

  /** The text of all stored copies at the moment the server gets `edit`. */
  function storedWhenSent(server: FakeSyncServer, store: OfflineStore, edit: string) {
    let stored: Promise<(string | undefined)[]> | undefined
    const receive = server.receive.bind(server)
    server.receive = (socket, message) => {
      receive(socket, message)
      if (!server.text.includes(edit)) return
      stored ??= store.keptKeys().then((kept) =>
        Promise.all(
          ['doc-1', ...kept].map(async (id) => {
            const copy = await store.get(id)
            return copy?.epoch === server.epoch ? content(copy) : undefined
          }),
        ),
      )
    }
    return () => vi.waitFor(() => (expect(stored).toBeDefined(), stored!))
  }

  it.each([
    ['another document of the same epoch', false],
    ['a new epoch', true],
  ])('stores edits that it applied to %s before it sends them', async (_, epoch) => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await killed(server, store, 'offline ')
    if (epoch) server.restartWithNewEpoch('Neu\nText\ngespeichert\n')
    const stored = storedWhenSent(server, store, 'offline ')
    // the usual write comes too late
    const second = client(server, 'anna', store, { timing: { persistMs: 60_000 } })
    await online(second)
    expect(await stored()).toEqual([server.text])
    expect(server.text.match(/offline/g)).toHaveLength(1)
  })

  it('stores edits that another tab left of an older epoch before it sends them', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    let blocked = true
    const gated = { ...store, claim: async (id: string) => (blocked ? null : store.claim(id)) }
    const old = await killed(server, store, 'offline ')
    server.restartWithNewEpoch('Neu\nText\ngespeichert\n')
    const timing = { retryClaimMs: 0, persistMs: 60_000, flushMs: 20 }
    const second = client(server, 'anna', gated, { timing })
    await online(second)
    expect((await store.get('doc-1'))!.epoch).toBe(old.epoch)
    const stored = storedWhenSent(server, store, 'offline ')
    blocked = false
    second.insert('end', 'x')
    expect((await stored())[0]).toContain('offline ')
  })

  it('stores edits typed beside the copy before it sends them, when they cannot be merged', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const beside = await killed(server, store, 'offline ')
    await store.delete('doc-1')
    // the page itself was stored since, with the edit that the text beside it lacks
    const first = client(server, 'anna', store)
    await online(first)
    first.session.close()
    await first.session.released
    const listeners: ((id: string) => void)[] = []
    const leftText = {
      announce: () => undefined,
      onAnnounced: (listener: (id: string) => void) => (listeners.push(listener), () => undefined),
    }
    const timing = { persistMs: 60_000 }
    const second = client(server, 'anna', store, { timing, leftText })
    await online(second)
    await new Promise((r) => setTimeout(r, 30))
    const stored = storedWhenSent(server, store, 'offline ')
    await store.put({ ...beside, documentId: typedCopyId('doc-1', beside.actorId) })
    listeners[0]!('doc-1')
    expect((await stored())[0]).toBe(server.text)
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
  })

  it.each([
    ['is full', async () => false],
    ['cannot be written', () => Promise.reject(new Error('disk'))],
    ['does not answer', () => new Promise<never>(() => undefined)],
  ])('sends them all the same when the disk %s', async (_, put) => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await killed(server, store, 'offline ')
    const second = client(server, 'anna', { ...store, put }, { timing: { storeFirstMs: 50 } })
    await online(second)
    await vi.waitFor(() => expect(server.text).toContain('offline '))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
  })

  it('takes in all texts beside the copy when the disk does not answer', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await killed(server, store)
    const texts = Array.from({ length: 8 }, (_, i) => `Nummer${i} `)
    for (const [i, text] of texts.entries()) {
      // each one has another change under the same number
      const doc = A.load<{ content: string }>(stored.bytes, { actor: stored.actorId })
      const bytes = A.save(A.change(doc, (d) => A.splice(d, ['content'], 0, 0, text)))
      await store.put({ ...stored, bytes, documentId: typedCopyId('doc-1', `a${i}`) })
    }
    const put = () => new Promise<never>(() => undefined)
    const second = client(server, 'anna', { ...store, put }, { timing: { storeFirstMs: 50 } })
    await online(second)
    await vi.waitFor(() => {
      for (const text of texts) expect(server.text.split(text)).toHaveLength(2)
    })
  })

  it('goes on under a new actor, which it tells, from the first edit', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await killed(server, store)
    server.offline = true
    const second = client(server, 'anna', store)
    await second.session.ready
    const { actorId } = second.session.linkSource()!
    expect(actorId).not.toBe(stored.actorId)
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))

    second.insert(0, 'offline ')
    second.insert(0, 'noch ')
    expect(second.session.linkSource()!.actorId).toBe(actorId)
    await vi.waitFor(async () => expect((await store.get('doc-1'))!.actorId).toBe(actorId))

    server.offline = false
    const text = 'noch offline Text\ngespeichert\nnur gesendet\n'
    await vi.waitFor(() => expect(server.text).toBe(text))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    expect(second.mirror).toBe(text)
    expect(actors(server.doc)).toContain(actorId)
    // one connection was enough
    expect(server.connections).toHaveLength(1)
    expect(server.connections[0]!.socket.sent[0]).toMatchObject({ epoch: 'epoch-1', actorId })
  })

  it('keeps the actor of a copy that is only read', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await killed(server, store)
    const second = client(server, 'anna', store)
    await online(second)
    await vi.waitFor(async () =>
      expect(content((await store.get('doc-1'))!)).toContain('nur gesendet'),
    )
    expect((await store.get('doc-1'))!.actorId).toBe(stored.actorId)
    expect(server.connections[0]!.socket.sent[0]!.actorId).toBe(stored.actorId)
  })

  it.each([
    ['the client', 0],
    ['the server', 1],
  ])(
    'applies the edits of such a copy to the document of the server when %s finds out',
    async (_, refused) => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      const stored = await killed(server, store, 'offline ')
      server.refuseSyncs = refused
      const onActorChanged = vi.fn()
      const second = client(server, 'anna', store, { onActorChanged })
      const text = 'offline Text\ngespeichert\nnur gesendet\n'
      await vi.waitFor(() => expect(server.text).toBe(text))
      await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
      expect(second.mirror).toBe(text)
      expect(second.session.status.value).toMatchObject({
        connection: 'online',
        message: undefined,
      })
      const { actorId } = second.session.linkSource()!
      expect(actorId).not.toBe(stored.actorId)
      expect(onActorChanged.mock.calls).toEqual([
        [expect.objectContaining({ id: 'doc-1', actorId, text, typedAt: 5 })],
      ])
      expect(server.connections[0]!.socket.sent[0]!.epoch).toBeUndefined()
      await vi.waitFor(async () => expect(content((await store.get('doc-1'))!)).toBe(text))

      // it goes on as usual
      second.insert(0, 'weiter ')
      await vi.waitFor(() => expect(server.text).toBe(`weiter ${text}`))
      await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
      // and could do the same again
      server.refuseSyncs = 1
      second.insert(0, 'noch ')
      await vi.waitFor(() => expect(server.text).toBe(`noch weiter ${text}`))
      await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
      // a new connection is like any other
      server.disconnectAll()
      await vi.waitFor(() => expect(server.connections).toHaveLength(1))
      expect(server.connections[0]!.socket.sent[0]!.epoch).toBe('epoch-1')
    },
  )

  it('has edits once that the server took without the copy knowing it', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await killed(server, store, 'offline ')
    // only the first text of the page is known to be on the server
    const doc = A.load<{ content: string }>(stored.bytes)
    const [first] = A.getAllChanges(doc)
    await store.put({ ...stored, serverHeads: [A.decodeChange(first!).hash] })
    const second = client(server, 'anna', store)
    const text = 'offline Text\ngespeichert\nnur gesendet\n'
    await vi.waitFor(() => expect(server.text).toBe(text))
    await vi.waitFor(() => expect(second.mirror).toBe(text))
  })

  it('keeps such a copy aside, and says so, when nothing tells what the server has of it', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await killed(server, store, 'offline ')
    await store.put({ ...stored, serverHeads: ['ff'.repeat(32)] })
    const second = client(server, 'anna', store)
    await vi.waitFor(() =>
      expect(second.session.status.value.message).toMatch(/could not be merged.*Kept copies/),
    )
    expect(second.session.getText()).toBe('Text\ngespeichert\nnur gesendet\n')
    expect(content((await store.get(refusedCopyId('doc-1', stored.actorId)))!)).toBe(
      'offline Text\ngespeichert\n',
    )
  })

  it('shows a reader the page of the server together with such edits', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await killed(server, store, 'offline ')
    server.readOnlyUsers.add('anna')
    const second = client(server, 'anna', store)
    await vi.waitFor(() => expect(second.mirror).toBe('offline Text\ngespeichert\nnur gesendet\n'))
    await online(second)
    expect(second.session.status.value).toMatchObject({ readOnly: true, unsynced: true })
    expect(server.text).not.toContain('offline ')
  })

  it('stops when the server does not take the edits after that either', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await killed(server, store, 'offline ')
    server.refuseSyncs = 2
    const second = client(server, 'anna', store)
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('closed'))
    expect(second.session.status.value.failure).toBe('refused')
    expect(server.refuseSyncs).toBe(0)
    expect(second.session.getText()).toContain('offline ')
    expect(server.text).not.toContain('offline ')
  })

  it('stops at once when the server does not take a message without edits', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    server.refuseSyncs = 1
    const anna = client(server, 'anna')
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(server.ticketsIssued).toBe(1)
  })

  it('stops at once when the server closes for another reason', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const anna = client(server, 'anna')
    await online(anna)
    anna.insert(0, 'x')
    await vi.waitFor(() => expect(anna.session.status.value.unsynced).toBe(false))
    server.refusal = 'invalid sync message'
    server.refuseSyncs = 1
    anna.insert(0, 'y')
    await vi.waitFor(() => expect(anna.session.status.value.connection).toBe('closed'))
    expect(server.ticketsIssued).toBe(1)
  })

  it('takes in the edits of such a copy that it can read only later', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await killed(server, store, 'offline ')
    // it does not know either that the server has the text stored before
    const [change] = A.getAllChanges(A.load<{ content: string }>(stored.bytes))
    await store.put({ ...stored, serverHeads: [A.decodeChange(change!).hash] })
    let broken = true
    const failing: OfflineStore = {
      ...store,
      get: async (id, strict) => {
        if (!broken) return store.get(id, strict)
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    const second = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(second)
    broken = false
    second.insert('end', 'neu\n')
    const text = 'offline Text\ngespeichert\nnur gesendet\nneu\n'
    await vi.waitFor(() => expect(server.text).toBe(text))
    await vi.waitFor(async () => expect(content((await store.get('doc-1'))!)).toBe(text))
    expect(second.mirror).toBe(text)
  })
})

describe('Automerge session: records without an owner', () => {
  /** A record of an older version under the plain id, with an unsynced edit. */
  async function olderRecord(server: FakeSyncServer, raw: OfflineStore) {
    const first = client(server, 'anna', raw)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'von Anna\n')
    first.session.close()
    await vi.waitFor(async () =>
      expect(content((await raw.get('doc-1'))!)).toBe('Hallo\nvon Anna\n'),
    )
    await new Promise((r) => setTimeout(r, 5))
    return (await raw.get('doc-1'))!
  }

  function open(
    server: FakeSyncServer,
    user: string,
    raw: OfflineStore,
    documentId?: string,
    retryClaimMs = timing.retryClaimMs,
  ) {
    const session = createAutomergeSession({
      documentId: documentId ?? server.documentId,
      automerge: A,
      api: server.api(user),
      store: accountStore(raw, user),
      unowned: unownedStore(raw),
      createSocket: server.socketFactory,
      timing: { ...timing, retryClaimMs },
    })
    sessions.push(session)
    return session
  }

  it('leaves the record of someone else alone and starts from the server copy', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    const record = await olderRecord(server, raw)
    server.foreignActors.add(record.actorId)
    server.offline = false

    const ben = open(server, 'ben', raw)
    await vi.waitFor(() => expect(ben.status.value.connection).toBe('online'))
    expect(ben.getText()).toBe('Hallo\n')
    expect(ben.status.value.readOnly).toBe(false)
    ben.applyLocalChanges([{ from: 0, to: 0, insert: 'Ben ' }])
    await vi.waitFor(() => expect(server.text).toBe('Ben Hallo\n'))

    // the record is untouched, and Ben's own copy is a separate one
    const after = (await raw.get('doc-1'))!
    expect(after.actorId).toBe(record.actorId)
    expect(content(after)).toBe('Hallo\nvon Anna\n')
    await vi.waitFor(async () =>
      expect(content((await accountStore(raw, 'ben').get('doc-1'))!)).toBe('Ben Hallo\n'),
    )
    expect(await raw.keys()).not.toContain(refusedCopyId('doc-1', record.actorId))
  })

  it('becomes a copy of the account the server accepts it for', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    await olderRecord(server, raw)
    server.offline = false

    const anna = open(server, 'anna', raw)
    await anna.ready
    expect(anna.getText()).toBe('Hallo\nvon Anna\n')
    await vi.waitFor(() => expect(server.text).toBe('Hallo\nvon Anna\n'))
    await vi.waitFor(async () => expect(await raw.get('doc-1')).toBeUndefined())
    expect(content((await accountStore(raw, 'anna').get('doc-1'))!)).toBe('Hallo\nvon Anna\n')
  })

  it('sends its edits of an older epoch once the copy of the account is stored', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    await olderRecord(server, raw)
    server.restartWithNewEpoch('Neu\nHallo\n')
    server.offline = false
    open(server, 'anna', raw)
    await vi.waitFor(() => expect(server.text).toBe('Neu\nHallo\nvon Anna\n'))
    expect(content((await accountStore(raw, 'anna').get('doc-1'))!)).toBe(server.text)
  })

  /** `raw`, whose records without an owner cannot be read until `broken` is false. */
  function unreadable(raw: OfflineStore) {
    const state = { broken: true }
    const failing: OfflineStore = {
      ...raw,
      get: async (id, strict) => {
        if (!state.broken || id !== 'doc-1') return raw.get(id, strict)
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    return { failing, state }
  }

  it('is not passed over when it cannot be read: a later start takes it', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    const record = await olderRecord(server, raw)
    server.offline = false
    const { failing, state } = unreadable(raw)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const first = open(server, 'anna', failing, undefined, 5)
    await vi.waitFor(() => expect(first.status.value.connection).toBe('online'))
    expect(first.status.value.unreadable).toBe(true)
    state.broken = false
    // the text of this session is on the server's already: whose record it is cannot be asked
    first.applyLocalChanges([{ from: 0, to: 0, insert: 'neu ' }])
    await vi.waitFor(() => expect(server.text).toBe('neu Hallo\n'))
    await new Promise((r) => setTimeout(r, 30))
    expect((await raw.get('doc-1'))!.actorId).toBe(record.actorId)
    expect(await accountStore(raw, 'anna').get('doc-1')).toBeUndefined()
    expect(first.status.value.unreadable).toBe(true)
    first.close()
    await first.released

    open(server, 'anna', failing)
    await vi.waitFor(() => expect(server.text).toBe('neu Hallo\nvon Anna\n'))
    error.mockRestore()
  })

  it('stops saying that it cannot be read once another tab has taken it', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    await olderRecord(server, raw)
    server.offline = false
    const { failing, state } = unreadable(raw)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const own = accountStore(raw, 'anna')
    const first = open(server, 'anna', failing, undefined, 20)
    await vi.waitFor(() => expect(first.status.value.connection).toBe('online'))
    state.broken = false
    // it can be read, but is left to a session that starts with it
    await new Promise((r) => setTimeout(r, 60))
    expect(first.status.value.unreadable).toBe(true)
    await vi.waitFor(async () => expect(await own.claim('doc-1')).not.toBeNull())
    await vi.waitFor(() => expect(first.status.value.unreadable).toBeUndefined())
    error.mockRestore()
  })

  it('is not taken when the server answers while it is loaded a second time', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    const record = await olderRecord(server, raw)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let blocked = true
    let failures = 0
    const gated: OfflineStore = {
      ...raw,
      claim: async (id) => (blocked && id !== 'doc-1' ? null : raw.claim(id)),
    }
    const load = A.load
    const flaky = {
      ...A,
      load: ((bytes: Uint8Array, options: never) => {
        if (bytes.length === record.bytes.length && failures++ === 0) throw new Error('no memory')
        return load(bytes, options)
      }) as typeof A.load,
    } as typeof Automerge
    const ben = createAutomergeSession({
      documentId: 'doc-1',
      automerge: flaky,
      api: server.api('ben'),
      store: accountStore(gated, 'ben'),
      unowned: unownedStore(gated),
      createSocket: server.socketFactory,
      timing: { ...timing, retryClaimMs: 5, reloadMs: 200 },
    })
    sessions.push(ben)
    await new Promise((r) => setTimeout(r, 10))
    blocked = false
    await vi.waitFor(() => expect(failures).toBe(1))
    server.offline = false
    await vi.waitFor(() => expect(ben.status.value.connection).toBe('online'))
    expect(failures).toBe(1)
    await vi.waitFor(() => expect(failures).toBeGreaterThan(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(ben.getText()).toBe('Hallo\n')
    expect(server.text).toBe('Hallo\n')
    expect((await raw.get('doc-1'))!.actorId).toBe(record.actorId)
    error.mockRestore()
    warn.mockRestore()
  })

  it('takes in what was typed while it could not be read, once its owner is known', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    await olderRecord(server, raw)
    server.offline = false
    const { failing } = unreadable(raw)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const first = open(server, 'anna', failing)
    await vi.waitFor(() => expect(first.status.value.connection).toBe('online'))
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.status.value.connection).toBe('offline'))
    first.applyLocalChanges([{ from: 0, to: 0, insert: 'neu ' }])
    first.close()
    await first.released
    const own = accountStore(raw, 'anna')
    expect(await own.keptKeys()).toHaveLength(1)

    // not into the record while only the server can tell whose it is
    const second = open(server, 'anna', { ...raw, put: async (c) => (await raw.put(c), true) })
    await second.ready
    await new Promise((r) => setTimeout(r, 30))
    expect(second.getText()).toBe('Hallo\nvon Anna\n')
    second.close()
    await second.released

    server.offline = false
    open(server, 'anna', { ...raw, put: async (c) => (await raw.put(c), true) })
    await vi.waitFor(() => expect(server.text).toBe('neu Hallo\nvon Anna\n'))
    await vi.waitFor(async () => expect(await own.keptKeys()).toEqual([]))
    error.mockRestore()
  })

  it('is taken later by a session that has no text yet', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    await olderRecord(server, raw)
    const { failing, state } = unreadable(raw)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const anna = open(server, 'anna', failing, undefined, 5)
    await vi.waitFor(() => expect(anna.status.value.unreadable).toBe(true))
    state.broken = false
    await anna.ready
    expect(anna.getText()).toBe('Hallo\nvon Anna\n')
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('Hallo\nvon Anna\n'))
    await vi.waitFor(async () => expect(await raw.get('doc-1')).toBeUndefined())
    error.mockRestore()
  })

  it('is read-only while the server cannot tell whose it is', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    const record = await olderRecord(server, raw)

    // still offline
    const anna = open(server, 'anna', raw)
    await anna.ready
    expect(anna.getText()).toBe('Hallo\nvon Anna\n')
    expect(anna.status.value.readOnly).toBe(true)
    anna.applyLocalChanges([{ from: 0, to: 0, insert: 'X' }])
    expect(anna.getText()).toBe('Hallo\nvon Anna\n')

    anna.close()
    await new Promise((r) => setTimeout(r, 5))
    expect((await raw.get('doc-1'))!.actorId).toBe(record.actorId)
    expect(await accountStore(raw, 'anna').get('doc-1')).toBeUndefined()
    const claim = await raw.claim('doc-1')
    expect(claim).not.toBeNull()
    claim?.()
  })

  it('an own copy wins over a record without an owner', async () => {
    const server = new FakeSyncServer(A, 'Hallo\n')
    const raw = memoryStore()
    const record = await olderRecord(server, raw)
    server.offline = false
    const own = accountStore(raw, 'ben')
    const doc = A.load<{ content: string }>(record.bytes)
    await own.put({ ...record, bytes: A.save(A.clone(doc)), actorId: '0'.repeat(31) + 'a' })
    server.foreignActors.add(record.actorId)
    const ben = open(server, 'ben', raw)
    await vi.waitFor(() => expect(ben.status.value.connection).toBe('online'))
    expect((await raw.get('doc-1'))!.actorId).toBe(record.actorId)
  })

  for (const durable of [true, false]) {
    it(`keeps a record without server heads aside for its account when a new epoch cannot take its edits (${durable ? 'stored' : 'only in memory'})`, async () => {
      const server = new FakeSyncServer(A, 'Hallo\n')
      const memory = memoryStore()
      const raw: OfflineStore = {
        ...memory,
        put: async (copy) => {
          await memory.put(copy)
          return durable
        },
      }
      const record = await olderRecord(server, raw)
      await raw.put({ ...record, serverHeads: [] })
      server.restartWithNewEpoch('Hallo\nVon Git.\n')
      server.offline = false

      const anna = open(server, 'anna', raw)
      await vi.waitFor(() => expect(anna.status.value.connection).toBe('online'))
      expect(anna.getText()).toBe('Hallo\nVon Git.\n')
      await vi.waitFor(() => expect(anna.status.value.keptVersion).toBe(1))
      expect(anna.status.value.message).toMatch(
        durable
          ? /could not be merged.*kept in this browser/
          : /could not be merged.*only kept until this tab/,
      )
      await vi.waitFor(async () =>
        expect(content((await accountStore(raw, 'anna').get('doc-1'))!)).toBe('Hallo\nVon Git.\n'),
      )
      // a kept copy of the account, which the page lists
      const kept = await keptCopies(raw, 'anna', 'doc-1')
      expect(kept.map((c) => c.actorId)).toEqual([record.actorId])
      expect(A.load<{ content: string }>(kept[0]!.bytes).content).toBe('Hallo\nvon Anna\n')
      // the record goes only when its kept copy outlives the tab; else it stays where it is
      await new Promise((r) => setTimeout(r, 20))
      await vi.waitFor(async () => {
        const left = await raw.get('doc-1')
        expect(left && content(left)).toBe(durable ? undefined : 'Hallo\nvon Anna\n')
      })
    })
  }
})

describe('Automerge session: failures of the connection', () => {
  function withApi(server: FakeSyncServer, wsTicket: () => Promise<{ ticket: string }>) {
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api: { ...server.api('anna'), wsTicket },
      store: memoryStore(),
      createSocket: server.socketFactory,
      timing,
    })
    sessions.push(session)
    return session
  }

  it('asks to sign in again when the ticket is refused', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const wsTicket = vi.fn(() => Promise.reject(new ApiError('unauthenticated', 401)))
    const session = withApi(server, wsTicket)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('closed'))
    expect(session.status.value.message).toContain('sign in')
    await expect(session.ready).rejects.toThrow('sign in')
    expect(wsTicket).toHaveBeenCalledTimes(1)
  })

  it.each([500, 502, 503, 0, 429])('keeps trying after a ticket failure %i', async (status) => {
    const server = new FakeSyncServer(A, 'Text')
    const real = server.api('anna')
    const wsTicket = vi
      .fn(real.wsTicket)
      .mockRejectedValueOnce(new ApiError('failed', status))
      .mockRejectedValueOnce(new Error('network'))
    const session = withApi(server, wsTicket)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    expect(wsTicket).toHaveBeenCalledTimes(3)
  })

  it('gets a new ticket after a refused one (4001)', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna')
    await online(anna)
    server.disconnectAll(4001)
    await vi.waitFor(() => expect(server.ticketsIssued).toBe(2))
    await online(anna)
  })

  it('typing during a reconnect does not leave two connections', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna', memoryStore(), { timing: { retryNowMs: 0 } })
    await online(anna)
    server.disconnectAll()
    await new Promise((r) => setTimeout(r, 1))
    for (const c of 'abcdef') anna.insert('end', c)
    await vi.waitFor(() => expect(server.text).toBe('Textabcdef'))
    await new Promise((r) => setTimeout(r, 30))
    expect(server.connections).toHaveLength(1)
  })
})

describe('Automerge session: read-only state', () => {
  it('stays read-only from the start for a reader with a stored copy', async () => {
    const server = new FakeSyncServer(A, 'Nur lesen')
    server.readOnlyUsers.add('carla')
    const store = memoryStore()
    const first = client(server, 'carla', store)
    await online(first)
    await vi.waitFor(async () => expect(await store.get('doc-1')).toBeDefined())
    first.session.close()
    await new Promise((r) => setTimeout(r, 5))

    server.offline = true
    const again = client(server, 'carla', store)
    await again.session.ready
    expect(again.session.status.value.readOnly).toBe(true)
    again.session.applyLocalChanges([{ from: 0, to: 0, insert: 'X' }])
    expect(again.session.getText()).toBe('Nur lesen')
  })

  it('tells the user when the server does not take the changes, and stops taking edits', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const anna = client(server, 'anna')
    await online(anna)
    server.connections[0]!.socket.deliver({ type: 'error', code: 'read-only' })
    await vi.waitFor(() => expect(anna.session.status.value.readOnly).toBe(true))
    expect(anna.session.status.value.message).toContain('not saved')
    anna.session.applyLocalChanges([{ from: 0, to: 0, insert: 'X' }])
    expect(anna.session.getText()).toBe('Text')
  })
})

describe('Automerge session: stored copy and other tabs', () => {
  it('gives up the claim when closed while it is still being claimed', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    first.session.close()
    await new Promise((r) => setTimeout(r, 20))
    const release = await store.claim('doc-1')
    expect(release).not.toBeNull()
    release?.()
  })

  it('does not write over offline edits when their copy cannot be read, and sends them later', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'nicht verloren\n')
    first.session.close()
    await first.session.released
    server.offline = false

    let broken = true
    const failing: OfflineStore = {
      ...store,
      get: async (id, strict) => {
        if (!broken) return store.get(id, strict)
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    const second = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(second)
    second.insert(0, 'neu ')
    await vi.waitFor(() => expect(server.text).toBe('neu Text\n'))
    await new Promise((r) => setTimeout(r, 30))
    expect(content((await store.get('doc-1'))!)).toContain('nicht verloren')

    broken = false
    await vi.waitFor(() => expect(server.text).toBe('neu Text\nnicht verloren\n'))
    await vi.waitFor(async () =>
      expect(content((await store.get('doc-1'))!)).toBe('neu Text\nnicht verloren\n'),
    )
  })

  it('a second tab takes over the stored copy when the first one is gone', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    const second = client(server, 'anna', store, { timing: { retryClaimMs: 0 } })
    await online(second)

    // the first tab has offline edits when it closes
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'von Tab 1\n')
    first.session.close()
    await vi.waitFor(async () =>
      expect(A.load<{ content: string }>((await store.get('doc-1'))!.bytes).content).toContain(
        'von Tab 1',
      ),
    )

    // the second tab edits offline too: its copy is persisted now, with both edits
    second.insert('end', 'von Tab 2\n')
    await vi.waitFor(async () => {
      const content = A.load<{ content: string }>((await store.get('doc-1'))!.bytes).content
      expect(content).toContain('von Tab 1')
      expect(content).toContain('von Tab 2')
    })
    expect(second.mirror).toBe(second.session.getText())
    server.offline = false
    await vi.waitFor(() => {
      expect(server.text).toContain('von Tab 1')
      expect(server.text).toContain('von Tab 2')
    })
  })

  it.each([
    ['the first', ['first']],
    ['the second', ['second']],
    ['both, the first one first', ['first', 'second']],
    ['both, the second one first', ['second', 'first']],
  ] as const)(
    'keeps what was typed offline in two tabs with the same page when these close: %s',
    async (_, closing) => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      const tabs = {
        first: client(server, 'anna', store),
        second: client(server, 'anna', store, { timing: { retryClaimMs: 5 } }),
      }
      await online(tabs.first)
      await online(tabs.second)
      server.offline = true
      server.disconnectAll()
      for (const { session } of Object.values(tabs))
        await vi.waitFor(() => expect(session.status.value.connection).toBe('offline'))
      tabs.first.insert('end', 'von Tab 1\n')
      tabs.second.insert('end', 'von Tab 2\n')
      for (const tab of closing) {
        tabs[tab].session.close()
        await tabs[tab].session.released
      }

      server.offline = false
      if (closing.length > 1) await online(client(server, 'anna', store))
      const lines = () => server.text.split('\n').sort()
      await vi.waitFor(() => expect(lines()).toEqual(['', 'Text', 'von Tab 1', 'von Tab 2']))
      await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    },
  )

  /** What the tabs of one browser tell each other (`leftText.ts`). */
  function leftTexts() {
    const listeners = new Set<(id: string) => void>()
    return {
      announce: (id: string) => listeners.forEach((listener) => listener(id)),
      onAnnounced: (listener: (id: string) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  }

  /** Two tabs with the same page: `first` has the stored copy. */
  async function twoTabs(server: FakeSyncServer, store: OfflineStore, options: ClientOptions = {}) {
    const leftText = leftTexts()
    const first = client(server, 'anna', store, { leftText, ...options })
    await online(first)
    const second = client(server, 'anna', store, { leftText, ...options })
    await online(second)
    return { first, second, leftText }
  }

  it('keeps the texts of several tabs without the stored copy apart', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const { first, second } = await twoTabs(server, store)
    const third = client(server, 'anna', store)
    await online(third)
    server.offline = true
    server.disconnectAll()
    for (const { session } of [first, second, third])
      await vi.waitFor(() => expect(session.status.value.connection).toBe('offline'))
    second.insert('end', 'von Tab 2\n')
    third.insert('end', 'von Tab 3\n')
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(2))
    for (const { session } of [third, second, first]) {
      session.close()
      await session.released
    }
    // offline too: the page has all of it when it is opened again
    const again = client(server, 'anna', store)
    await vi.waitFor(() =>
      expect(again.mirror.split('\n').sort()).toEqual(['', 'Text', 'von Tab 2', 'von Tab 3']),
    )
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
  })

  it('sends what another tab left without a new connection', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const { first, second } = await twoTabs(server, store)
    // only the second tab does not reach the server any more
    const receive = server.receive.bind(server)
    const [, cut] = server.connections
    server.receive = (socket, message) => {
      if (socket !== cut!.socket) receive(socket, message)
    }
    second.insert('end', 'von Tab 2\n')
    second.session.close()
    await vi.waitFor(() => expect(server.text).toBe('Text\nvon Tab 2\n'))
    expect(first.mirror).toBe(server.text)
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
  })

  it('takes in what a crashed tab left once the user is back at any tab of the page', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const { first, second } = await twoTabs(server, store)
    const copy = await vi.waitFor(async () => (await store.get('doc-1'))!)
    const actorId = 'bb'.repeat(16)
    const typed = A.change(A.load<{ content: string }>(copy.bytes, { actor: actorId }), (d) =>
      A.splice(d, ['content'], 0, 0, 'vor dem Absturz '),
    )
    const documentId = typedCopyId('doc-1', actorId)
    await store.put({ ...copy, documentId, actorId, bytes: A.save(typed) })
    await new Promise((r) => setTimeout(r, 30))
    expect(first.mirror).toBe('Text\n')

    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    visible.mockRestore()
    await vi.waitFor(() => expect(first.mirror).toBe('vor dem Absturz Text\n'))
    await vi.waitFor(() => expect(second.mirror).toBe(first.mirror))
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
  })

  it('has a text once that the server took from the other tab without an answer', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const { first, second } = await twoTabs(server, store)
    second.insert('end', 'vorher\n')
    await vi.waitFor(() => expect(first.mirror).toBe('Text\nvorher\n'))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    server.connections[1]!.socket.mute()
    second.insert('end', 'von Tab 2\n')
    // the first tab has it from the server
    await vi.waitFor(() => expect(first.mirror).toBe('Text\nvorher\nvon Tab 2\n'))
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    second.session.close()
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    await vi.waitFor(() => expect(first.session.status.value.unsynced).toBe(false))
    expect(first.mirror).toBe('Text\nvorher\nvon Tab 2\n')
    expect(server.text).toBe(first.mirror)
  })

  it('keeps the text another tab left before a new epoch under "Kept copies", and says so', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const leftText = leftTexts()
    const first = client(server, 'anna', store, { leftText })
    await online(first)
    const second = client(server, 'anna', store)
    await online(second)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert('end', 'von Tab 2\n')
    second.session.close()
    await second.session.released
    const [key] = await store.keptKeys()
    server.restartWithNewEpoch('Text\nvon Git\n')
    server.offline = false
    await online(first)
    await vi.waitFor(() => expect(first.session.status.value.keptVersion).toBe(1))
    leftText.announce('doc-1')
    await new Promise((r) => setTimeout(r, 30))
    // once is enough
    expect(first.session.status.value.keptVersion).toBe(1)
    expect(await store.keptKeys()).toEqual([key])
    expect(content((await store.get(key!))!)).toBe('Text\nvon Tab 2\n')
    expect(server.text).toBe('Text\nvon Git\n')
  })

  it('keeps the text of a tab without the stored copy when the page is deleted', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const { second } = await twoTabs(server, store)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert('end', 'von Tab 2\n')
    server.deleted = true
    server.offline = false
    await vi.waitFor(() => expect(second.session.status.value.failure).toBe('deleted'))
    await second.session.released
    // beside the copy, or in it when the first tab took it in before it heard of the deletion
    const keys = [...(await store.keys()), ...(await store.keptKeys())]
    const texts = await Promise.all(keys.map(async (key) => content((await store.get(key))!)))
    expect(texts).toContain('Text\nvon Tab 2\n')
  })

  it.each([true, false])(
    'says that changes are only in the tab until they are stored beside the copy (stored: %s)',
    async (stored) => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      const disk = {
        ...store,
        persistent: true,
        put: async (copy: StoredCopy) => (await store.put(copy), stored),
      }
      const { second } = await twoTabs(server, disk)
      server.offline = true
      server.disconnectAll()
      await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
      second.insert('end', 'von Tab 2\n')
      expect(second.session.status.value.onlyInTab).toBe(true)
      await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
      await new Promise((r) => setTimeout(r, 20))
      expect(second.session.status.value.onlyInTab).toBe(stored ? undefined : true)
    },
  )

  /** Both tabs are offline, and the second one typed something. */
  async function typedInSecond(server: FakeSyncServer, tabs: Awaited<ReturnType<typeof twoTabs>>) {
    server.offline = true
    server.disconnectAll()
    for (const { session } of [tabs.first, tabs.second])
      await vi.waitFor(() => expect(session.status.value.connection).toBe('offline'))
    tabs.second.insert('end', 'von Tab 2\n')
  }

  it('stores the text of a tab without the stored copy at once when the page is hidden or left', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const tabs = await twoTabs(server, store, { timing: { persistMs: 60_000 } })
    const announced: string[] = []
    tabs.leftText.onAnnounced((id) => announced.push(id))
    await typedInSecond(server, tabs)
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    hidden.mockRestore()
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    tabs.second.insert('end', 'mehr\n')
    globalThis.dispatchEvent(new Event('beforeunload'))
    const stored = async () => content((await store.get((await store.keptKeys())[0]!))!)
    await vi.waitFor(async () => expect(await stored()).toBe('Text\nvon Tab 2\nmehr\n'))
    // the browser may show the page again
    globalThis.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
    expect(announced).toEqual([])

    // it was stored already
    globalThis.dispatchEvent(new Event('pagehide'))
    expect(announced).toEqual(['doc-1'])
    tabs.second.insert('end', 'am Ende\n')
    globalThis.dispatchEvent(new Event('pagehide'))
    expect(announced).toEqual(['doc-1', 'doc-1'])
    await vi.waitFor(async () => expect(await stored()).toContain('am Ende'))
  })

  it('leaves the text of a tab that is still open to it, so a new epoch does not double it', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const tabs = await twoTabs(server, store)
    await typedInSecond(server, tabs)
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    tabs.leftText.announce('doc-1')
    await new Promise((r) => setTimeout(r, 50))
    expect(tabs.first.mirror).toBe('Text\n')
    server.restartWithNewEpoch('Text\nvon Git\n')
    server.offline = false
    await online(tabs.first)
    await online(tabs.second)
    await vi.waitFor(() => expect(server.text).toContain('von Tab 2'))
    await vi.waitFor(() => expect(tabs.first.mirror).toBe(server.text))
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    expect(server.text.match(/von Tab 2/g)).toHaveLength(1)
    // it was never in trouble
    expect(tabs.first.session.status.value.keptVersion).toBeUndefined()
  })

  it('takes it in when that tab needs a while to be gone', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const slow = {
      ...store,
      claim: async (id: string) => {
        const release = await store.claim(id)
        return release && (() => void setTimeout(release, id === 'doc-1' ? 0 : 30))
      },
    }
    const tabs = await twoTabs(server, slow, { timing: { leftTextMs: 20 } })
    await typedInSecond(server, tabs)
    tabs.second.session.close()
    await vi.waitFor(() => expect(tabs.first.mirror).toBe('Text\nvon Tab 2\n'))
  })

  it('keeps text that came after the one it took in, and takes it in as well', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const leftText = leftTexts()
    let write!: () => void
    let slow: Promise<void> | null = null
    const waiting = {
      ...store,
      put: async (copy: StoredCopy) => {
        await slow
        return store.put(copy)
      },
    }
    const first = client(server, 'anna', waiting, { leftText })
    await online(first)
    const copy = await vi.waitFor(async () => (await store.get('doc-1'))!)
    const actorId = 'bb'.repeat(16)
    const documentId = typedCopyId('doc-1', actorId)
    let typed = A.load<{ content: string }>(copy.bytes, { actor: actorId })
    const type = async (text: string, savedAt: number) => {
      typed = A.change(typed, (d) => A.splice(d, ['content'], 0, 0, text))
      await store.put({ ...copy, documentId, actorId, bytes: A.save(typed), savedAt })
    }
    slow = new Promise((resolve) => (write = resolve))
    await type('eins ', 1)
    leftText.announce('doc-1')
    await vi.waitFor(() => expect(first.mirror).toBe('eins Text\n'))
    // the other tab stores more before the text is in the copy of the page
    await type('zwei ', 2)
    slow = null
    write()
    await vi.waitFor(() => expect(first.mirror).toBe('zwei eins Text\n'))
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
  })

  it('keeps the text under its old actor until it is stored under the new one', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    let full = false
    const disk = {
      ...store,
      persistent: true,
      put: async (copy: StoredCopy) => (full ? false : (await store.put(copy), true)),
    }
    const tabs = await twoTabs(server, disk)
    await typedInSecond(server, tabs)
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    const [key] = await store.keptKeys()
    full = true
    // the text has a new actor now, and the server does not get it
    server.receive = ((receive) => (socket, message) => {
      if (message.type === 'hello') receive.call(server, socket, message)
    })(server.receive)
    server.restartWithNewEpoch('Text\nvon Git\n')
    server.offline = false
    await vi.waitFor(() => expect(tabs.second.mirror).toContain('von Git'))
    await new Promise((r) => setTimeout(r, 30))
    expect(await store.keptKeys()).toEqual([key])
    full = false
    tabs.second.insert('end', 'x')
    await vi.waitFor(async () => {
      const keys = await store.keptKeys()
      expect(keys).toHaveLength(1)
      expect(keys).not.toEqual([key])
    })
  })

  it('sets text beside the copy aside when it is damaged, and says so', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const disk = { ...store, put: async (copy: StoredCopy) => (await store.put(copy), true) }
    const { first, leftText } = await twoTabs(server, disk)
    const copy = await vi.waitFor(async () => (await store.get('doc-1'))!)
    const damaged = { ...copy, actorId: 'b', bytes: new Uint8Array([1, 2, 3]) }
    await store.put({ ...damaged, documentId: typedCopyId('doc-1', 'b') })
    leftText.announce('doc-1')
    await vi.waitFor(async () =>
      expect(await store.keptKeys()).toEqual([refusedCopyId('doc-1', 'b')]),
    )
    expect(first.session.status.value.message).toMatch(/damaged/)
  })

  it('tells every tab when such text is gone, and none of a closed page', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const tabs = await twoTabs(server, store)
    const third = client(server, 'anna', store, { leftText: tabs.leftText })
    await online(third)
    await typedInSecond(server, tabs)
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    expect(third.session.status.value.leftTexts).toBeUndefined()
    tabs.first.session.close()
    await tabs.first.session.released
    tabs.leftText.announce('another')
    server.offline = false
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    await vi.waitFor(() => expect(third.session.status.value.leftTexts).toBe(1))
    expect(tabs.first.session.status.value.leftTexts).toBeUndefined()
  })

  it('does not count on taking such text in while the copy of the page cannot be read', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    let damaged = true
    const disk: OfflineStore = {
      ...store,
      get: async (id, strict) => {
        if (damaged && id === 'doc-1') throw new Error('unreadable')
        return store.get(id, strict)
      },
    }
    const options = { timing: { retryClaimMs: 20 } }
    const first = client(server, 'anna', disk, options)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'verloren?\n')
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    first.session.close()
    await first.session.released
    server.offline = false

    const second = client(server, 'anna', disk, options)
    await online(second)
    expect(second.mirror).toBe('Text\n')
    expect(await store.keptKeys()).toHaveLength(1)
    expect(second.session.status.value).toMatchObject({ unreadable: true, takesIn: null })

    damaged = false
    second.insert(0, 'x')
    await vi.waitFor(() => expect(second.session.status.value.takesIn).toBe('epoch-1'))
    await vi.waitFor(() => expect(second.mirror).toBe('xText\nverloren?\n'))
  })

  it('does not count on taking such text in after that failed', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const leftText = leftTexts()
    const automerge = {
      ...A,
      merge: () => {
        throw new Error('does not go together')
      },
    }
    const anna = client(server, 'anna', store, { leftText, automerge })
    await online(anna)
    const copy = await vi.waitFor(async () => (await store.get('doc-1'))!)
    expect(anna.session.status.value.takesIn).toBe('epoch-1')
    const documentId = typedCopyId('doc-1', 'ff'.repeat(16))
    await store.put({ ...copy, documentId })
    leftText.announce('doc-1')
    await vi.waitFor(() => expect(anna.session.status.value.takesIn).toBeNull())
    expect(await store.keptKeys()).toEqual([documentId])
    // for the rest of the session
    const { socket } = server.connections[0]!
    server.disconnectAll()
    await vi.waitFor(() => expect(server.connections[0]?.socket).not.toBe(socket))
    await online(anna)
    expect(anna.session.status.value.takesIn).toBeNull()
  })

  it('says which text beside the copy the page takes in', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const anna = client(server, 'anna', store)
    const takesIn = () => anna.session.status.value.takesIn
    expect(takesIn()).toBeUndefined()
    await online(anna)
    expect(takesIn()).toBe('epoch-1')
    server.restartWithNewEpoch()
    await vi.waitFor(() => expect(takesIn()).toBe(server.epoch))
    server.readOnlyUsers.add('anna')
    server.refuse(server.connections[0]!.socket, 'role-changed')
    await vi.waitFor(() => expect(takesIn()).toBeNull())
    server.readOnlyUsers.clear()
    server.refuse(server.connections[0]!.socket, 'role-changed')
    await vi.waitFor(() => expect(takesIn()).toBe(server.epoch))
    server.deleted = true
    server.disconnectAll(4004)
    await vi.waitFor(() => expect(takesIn()).toBeNull())
  })

  it('a second tab keeps its caret at its text when it takes in the copy of the first', async () => {
    const server = new FakeSyncServer(A, 'Kopf\nMitte\nFuß\n')
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    const second = client(server, 'anna', store, { timing: { retryClaimMs: 0 } })
    await online(second)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    // the first tab changes the top and the end, and closes
    first.insert(0, 'Oben ')
    first.insert('end', 'Unten\n')
    first.session.close()
    await vi.waitFor(async () =>
      expect(A.load<{ content: string }>((await store.get('doc-1'))!.bytes).content).toContain(
        'Unten',
      ),
    )
    // the second tab types in the middle, its caret right behind it
    second.insert(second.mirror.indexOf('Mitte') + 5, '!')
    let caret = second.mirror.indexOf('Mitte!') + 6
    second.session.onRemoteChanges((changes) => {
      caret = toChangeSet(changes, lengthBefore(second.mirror, changes)).mapPos(caret)
    })
    await vi.waitFor(() => expect(second.mirror).toBe('Oben Kopf\nMitte!\nFuß\nUnten\n'))
    expect(caret).toBe(second.mirror.indexOf('Mitte!') + 6)
  })

  /** The stored copy of a page as another tab left it, which this tab gets once `free` is called. */
  async function besideAnotherTab(
    server: FakeSyncServer,
    typed = '',
    onActorChanged?: (page: RebasedPage) => void,
  ) {
    const store = memoryStore()
    const first = client(server, 'anna', store)
    await online(first)
    let blocked = true
    const gated = { ...store, claim: async (id: string) => (blocked ? null : store.claim(id)) }
    const second = client(server, 'anna', gated, { timing: { retryClaimMs: 0 }, onActorChanged })
    await online(second)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    if (typed) first.insert('end', typed)
    first.session.close()
    await first.session.released
    return { store, second, free: () => (blocked = false) }
  }

  it('leaves a stored copy of another epoch alone while the server cannot say which is newer', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const { store, second, free } = await besideAnotherTab(server)
    await store.put({ ...(await store.get('doc-1'))!, epoch: 'another' })
    free()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert('end', 'x')
    await new Promise((r) => setTimeout(r, 20))
    expect((await store.get('doc-1'))!.epoch).toBe('another')
    const release = await store.claim('doc-1')
    expect(release).not.toBeNull()
    release?.()
    expect(second.session.status.value.onlyInTab).toBe(true)
  })

  it('keeps the later time of the unsynced edits of two tabs', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n')
    const typedAt = Date.now() + 60_000
    await store.put({ ...(await store.get('doc-1'))!, typedAt })
    second.insert(0, 'x')
    free()
    await vi.waitFor(() => expect(second.session.getText()).toBe('xText\nvon Tab 1\n'))
    await vi.waitFor(async () => {
      const stored = (await store.get('doc-1'))!
      expect(content(stored)).toBe('xText\nvon Tab 1\n')
      expect(stored.typedAt).toBe(typedAt)
    })
  })

  it('applies the edits of a stored copy that it gets after a new epoch started', async () => {
    const server = new FakeSyncServer(A, 'Zeile 1\nZeile 2\n')
    const changed: RebasedPage[] = []
    const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n', (page) =>
      changed.push(page),
    )
    // later than what this tab types below
    const typedAt = Date.now() + 60_000
    await store.put({ ...(await store.get('doc-1'))!, typedAt })
    server.restartWithNewEpoch('von Git\nZeile 1\nZeile 2\n')
    server.offline = false
    await vi.waitFor(() => expect(second.session.getText()).toContain('von Git'))
    await online(second)
    free()
    second.insert(0, 'x')
    await vi.waitFor(() => expect(server.text).toBe('xvon Git\nZeile 1\nZeile 2\nvon Tab 1\n'))
    expect(second.mirror).toBe(server.text)
    // the later time of the two tabs
    expect(changed.at(-1)!.typedAt).toBe(typedAt)
    await vi.waitFor(async () => {
      const stored = (await store.get('doc-1'))!
      expect(stored.epoch).toBe(server.epoch)
      expect(content(stored)).toBe(server.text)
    })
  })

  it('knows no time for such a copy without edits left', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const changed: RebasedPage[] = []
    const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n', (page) =>
      changed.push(page),
    )
    const stored = (await store.get('doc-1'))!
    const undone = A.change(
      A.load<{ content: string }>(stored.bytes, { actor: stored.actorId }),
      (d) => A.splice(d, ['content'], 'Text\n'.length, 'von Tab 1\n'.length),
    )
    await store.put({ ...stored, bytes: A.save(undone) })
    server.restartWithNewEpoch('Neu\n')
    server.offline = false
    await vi.waitFor(() => expect(second.session.getText()).toBe('Neu\n'))
    await online(second)
    // this tab has edits of its own that the server did not confirm
    server.connections.at(-1)!.socket.mute()
    changed.length = 0
    second.insert(0, 'x')
    free()
    await vi.waitFor(() => expect(changed).toHaveLength(1))
    expect(second.session.status.value.unsynced).toBe(true)
    expect(changed[0]).toMatchObject({ text: 'xNeu\n', typedAt: undefined })
  })

  it('tells of the later edits its actor has synced when it takes over older ones', async () => {
    const server = new FakeSyncServer(A, 'Zeile 1\n')
    const changed: RebasedPage[] = []
    const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n', (page) =>
      changed.push(page),
    )
    await store.put({ ...(await store.get('doc-1'))!, typedAt: 1_000 })
    server.restartWithNewEpoch('von Git\nZeile 1\n')
    server.offline = false
    await vi.waitFor(() => expect(second.session.getText()).toContain('von Git'))
    await online(second)
    const before = Date.now()
    second.insert(0, 'x')
    await vi.waitFor(() => expect(server.text).toBe('xvon Git\nZeile 1\n'))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    free()
    // the session asks for the copy when it stores something
    second.session.setLocalSelections([])
    await vi.waitFor(() => expect(second.session.getText()).toContain('von Tab 1'))
    expect(changed.at(-1)!.typedAt).toBeGreaterThanOrEqual(before)
    // of the unsynced edits, only the older one is left
    await vi.waitFor(() => expect(server.text).toBe('xvon Git\nZeile 1\nvon Tab 1\n'))
  })

  it('tells only of the edits since the new epoch when it takes over older ones', async () => {
    const server = new FakeSyncServer(A, 'Zeile 1\n')
    const changed: RebasedPage[] = []
    const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n', (page) =>
      changed.push(page),
    )
    await store.put({ ...(await store.get('doc-1'))!, typedAt: 1_000 })
    server.offline = false
    await online(second)
    second.insert(0, 'x')
    await vi.waitFor(() => expect(server.text).toBe('xZeile 1\n'))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    // what it typed belongs to the actor of the epoch before
    server.restartWithNewEpoch('von Git\nxZeile 1\n')
    await vi.waitFor(() => expect(second.session.getText()).toContain('von Git'))
    await online(second)
    free()
    await vi.waitFor(() => expect(second.session.getText()).toContain('von Tab 1'))
    expect(changed.at(-1)!.typedAt).toBe(1_000)
  })

  it('does not know the time of the edits when the other tab did not know that of its own', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n')
    await store.put({ ...(await store.get('doc-1'))!, typedAt: undefined })
    second.insert(0, 'x')
    free()
    await vi.waitFor(() => expect(second.session.getText()).toBe('xText\nvon Tab 1\n'))
    // later than any other time
    await vi.waitFor(async () => expect((await store.get('doc-1'))!.typedAt).toBe(Infinity))
  })

  for (const durable of [true, false]) {
    it(`sets such a copy without server heads aside (${durable ? 'stored' : 'only in memory, so it also stays'})`, async () => {
      const server = new FakeSyncServer(A, 'Text\n')
      const { store, second, free } = await besideAnotherTab(server, 'von Tab 1\n')
      const stored = (await store.get('doc-1'))!
      await store.put({ ...stored, serverHeads: [], serverHeadsUnusable: true })
      const put = vi.spyOn(second.store, 'put')
      put.mockImplementation(async (copy) => (await store.put(copy), durable))
      server.restartWithNewEpoch('Neu\n')
      server.offline = false
      await vi.waitFor(() => expect(second.session.getText()).toBe('Neu\n'))
      await online(second)
      free()
      second.insert('end', 'x')
      const aside = refusedCopyId('doc-1', stored.actorId)
      await vi.waitFor(async () =>
        expect(content((await store.get(aside))!)).toBe('Text\nvon Tab 1\n'),
      )
      await vi.waitFor(() => expect(second.session.status.value.message).toBeTruthy())
      expect(server.text).not.toContain('von Tab 1')
      await new Promise((r) => setTimeout(r, 20))
      expect((await store.get('doc-1'))!.epoch).toBe(durable ? server.epoch : stored.epoch)
    })
  }
})

describe('Automerge session: a stored copy that cannot be used', () => {
  const DAMAGED = new Uint8Array([1, 2, 3, 4])

  /** A stored copy with an edit the server does not have; the server is reachable again. */
  async function offlineEdit(server: FakeSyncServer, store: OfflineStore) {
    const first = client(server, 'anna', store)
    await online(first)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(first.session.status.value.connection).toBe('offline'))
    first.insert('end', 'nicht verloren\n')
    first.session.close()
    await first.session.released
    server.offline = false
    return (await store.get('doc-1'))!
  }

  /** `store` in a browser that stores (`persistent`), whose reads of the page fail at first. */
  function unreadableStore(store: OfflineStore) {
    const state = { broken: true }
    const failing: OfflineStore = {
      ...store,
      persistent: true,
      put: async (copy) => (await store.put(copy), true),
      get: async (id, strict) => {
        if (!state.broken || id !== 'doc-1') return store.get(id, strict)
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    return { failing, state }
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  for (const when of ['at the start', 'when it gets the claim later']) {
    it(`keeps a damaged copy aside, tells it, and the page is stored again (${when})`, async () => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      const stored = await offlineEdit(server, store)
      await store.put({ ...stored, bytes: DAMAGED })
      let blocked = when !== 'at the start'
      const durable: OfflineStore = {
        ...store,
        claim: async (id) => (blocked ? null : store.claim(id)),
        put: async (copy) => (await store.put(copy), true),
      }
      const second = client(server, 'anna', durable, { timing: { retryClaimMs: 0 } })
      const { session } = second
      await online(second)
      blocked = false
      second.insert(0, 'neu ')
      await vi.waitFor(() => expect(server.text).toBe('neu Text\n'))
      await vi.waitFor(async () => expect(content((await store.get('doc-1'))!)).toBe('neu Text\n'))
      const kept = await store.get(refusedCopyId('doc-1', stored.actorId))
      expect(kept!.bytes).toEqual(DAMAGED)
      expect(session.status.value.message).toContain('damaged')
      expect(session.status.value.message).toContain('Kept copies')
      expect(session.status.value.keptVersion).toBe(1)
      expect(session.status.value.unreadable).toBeUndefined()
    })
  }

  it('writes nothing over a damaged copy that it cannot set aside', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    const stored = await offlineEdit(server, store)
    await store.put({ ...stored, bytes: DAMAGED })
    const full: OfflineStore = {
      ...store,
      put: async (copy) => {
        if (!copy.documentId.includes('refused:')) await store.put(copy)
        return false
      },
    }
    const second = client(server, 'anna', full, { timing: { retryClaimMs: 0 } })
    await online(second)
    second.insert(0, 'neu ')
    await vi.waitFor(() => expect(server.text).toBe('neu Text\n'))
    await new Promise((r) => setTimeout(r, 20))
    expect((await store.get('doc-1'))!.bytes).toEqual(DAMAGED)
    expect(second.session.status.value).toMatchObject({ unreadable: true })
    expect(second.session.status.value.message).toContain('damaged')
    expect(second.session.status.value.message).not.toContain('Kept copies')
  })

  it('says while a copy cannot be read, and stores what is typed meanwhile beside it', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await offlineEdit(server, store)
    const { failing, state } = unreadableStore(store)
    const second = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(second)
    expect(second.session.status.value.unreadable).toBe(true)
    expect(second.session.status.value.message).toContain('cannot read')

    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert(0, 'offline ')
    await vi.waitFor(async () => {
      const [key] = await store.keptKeys()
      expect(content((await store.get(key!))!)).toBe('offline Text\n')
    })
    await vi.waitFor(() => expect(second.session.status.value.onlyInTab).toBeUndefined())
    expect(content((await store.get('doc-1'))!)).toBe('Text\nnicht verloren\n')

    state.broken = false
    await vi.waitFor(async () =>
      expect(content((await store.get('doc-1'))!)).toBe('offline Text\nnicht verloren\n'),
    )
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    expect(second.session.status.value.unreadable).toBeUndefined()
    expect(second.session.status.value.message).toBeUndefined()
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('offline Text\nnicht verloren\n'))
  })

  it('stores what is typed beside the record while the browser refuses the claim', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await offlineEdit(server, store)
    let refused = 0
    let broken = true
    const failing: OfflineStore = {
      ...store,
      persistent: true,
      put: async (copy) => (await store.put(copy), true),
      claim: async (id) => {
        if (!broken) return store.claim(id)
        refused += 1
        throw new DOMException('denied', 'SecurityError')
      },
    }
    const second = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(second)
    expect(second.session.status.value.unreadable).toBe(true)

    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert(0, 'offline ')
    await vi.waitFor(async () => {
      const [key] = await store.keptKeys()
      expect(content((await store.get(key!))!)).toBe('offline Text\n')
    })
    expect(content((await store.get('doc-1'))!)).toBe('Text\nnicht verloren\n')
    // the claim is asked for again and again, but only the first failure is logged
    await vi.waitFor(() => expect(refused).toBeGreaterThan(4))
    expect(
      vi
        .mocked(console.error)
        .mock.calls.filter(([text]) => String(text).includes('could not claim')),
    ).toHaveLength(1)

    broken = false
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    expect(second.session.status.value.unreadable).toBeUndefined()
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('offline Text\nnicht verloren\n'))
  })

  it('removes the text stored beside it once the server has it', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await offlineEdit(server, store)
    const { failing } = unreadableStore(store)
    const second = client(server, 'anna', failing)
    await online(second)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert(0, 'offline ')
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('offline Text\n'))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    second.session.close()
    await second.session.released
    expect(await store.keptKeys()).toEqual([])
    expect(content((await store.get('doc-1'))!)).toBe('Text\nnicht verloren\n')
  })

  for (const durable of [true, false]) {
    it(`keeps the text stored beside it when the server refuses the actor (${durable ? 'stored' : 'the disk is full by then'})`, async () => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      await offlineEdit(server, store)
      const { failing } = unreadableStore(store)
      const second = client(server, 'anna', {
        ...failing,
        put: async (copy) => {
          // a full disk takes only what is there already
          if (!durable && !copy.documentId.includes('.typed:')) return false
          await store.put(copy)
          return true
        },
      })
      await online(second)
      server.offline = true
      server.disconnectAll()
      await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
      second.insert(0, 'offline ')
      await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
      const typed = (await store.get((await store.keptKeys())[0]!))!
      server.foreignActors.add(typed.actorId)
      server.offline = false
      await vi.waitFor(() => expect(second.session.getText()).toBe('Text\n'))
      await online(second)
      second.insert('end', 'x')
      await vi.waitFor(() => expect(server.text).toBe('Text\nx'))
      // else it would store this edit beside the record as well
      await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
      second.session.close()
      await second.session.released
      const keys = await store.keptKeys()
      expect(keys).toEqual([
        durable ? refusedCopyId('doc-1', typed.actorId) : typedCopyId('doc-1', typed.actorId),
      ])
      expect(content((await store.get(keys[0]!))!)).toBe('offline Text\n')
    })
  }

  for (const when of ['at the start', 'when it gets the claim later']) {
    it(`does not take one failure to load a copy for damage (${when})`, async () => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      const stored = await offlineEdit(server, store)
      let blocked = when !== 'at the start'
      let failures = 1
      const gated = { ...store, claim: async (id: string) => (blocked ? null : store.claim(id)) }
      const load = A.load
      const flaky = {
        ...A,
        load: ((bytes: Uint8Array, options: never) => {
          if (bytes.length === stored.bytes.length && failures-- > 0) throw new Error('no memory')
          return load(bytes, options)
        }) as typeof A.load,
      } as typeof Automerge
      const second = client(server, 'anna', gated, {
        automerge: flaky,
        timing: { retryClaimMs: 0 },
      })
      await online(second)
      blocked = false
      second.insert(0, 'neu ')
      await vi.waitFor(() => expect(server.text).toBe('neu Text\nnicht verloren\n'))
      expect(failures).toBeLessThan(1)
      expect(await store.keptKeys()).toEqual([])
      expect(second.session.status.value.message).toBeUndefined()
    })
  }

  /** The record as it is, and beside it what a session typed offline while it was unreadable. */
  async function typedBeside(server: FakeSyncServer, store: OfflineStore, text = 'offline ') {
    await offlineEdit(server, store)
    const { failing } = unreadableStore(store)
    const second = client(server, 'anna', failing)
    await online(second)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert(0, text)
    second.session.close()
    await second.session.released
    expect(await store.keptKeys()).toHaveLength(1)
    return (await store.get((await store.keptKeys())[0]!))!
  }

  it('takes in at the next start what was typed beside the record, also offline', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await typedBeside(server, store)
    const durable = { ...store, put: async (c: StoredCopy) => (await store.put(c), true) }
    const third = client(server, 'anna', durable)
    await vi.waitFor(() => expect(third.mirror).toBe('offline Text\nnicht verloren\n'))
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
    expect(content((await store.get('doc-1'))!)).toBe('offline Text\nnicht verloren\n')
    expect(third.session.status.value.leftTexts).toBe(1)
    expect(third.session.status.value.keptVersion).toBeUndefined()
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('offline Text\nnicht verloren\n'))
  })

  it('does not know the time of its edits either when only that of the text beside them is known', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await typedBeside(server, store)
    await store.put({ ...(await store.get('doc-1'))!, typedAt: undefined })
    const third = client(server, 'anna', store)
    await vi.waitFor(() => expect(third.mirror).toBe('offline Text\nnicht verloren\n'))
    await vi.waitFor(async () => expect((await store.get('doc-1'))!.typedAt).toBe(Infinity))
  })

  for (const when of ['before', 'after']) {
    it(`does not double what others wrote when a new epoch starts ${when} the page opens with it`, async () => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      await offlineEdit(server, store)
      // the text typed beside the record knows more of the server than the record
      const bob = client(server, 'bob')
      await online(bob)
      bob.insert('end', 'BOB\n')
      await vi.waitFor(() => expect(server.text).toBe('Text\nBOB\n'))
      const second = client(server, 'anna', unreadableStore(store).failing)
      await online(second)
      expect(second.session.getText()).toBe('Text\nBOB\n')
      server.offline = true
      server.disconnectAll()
      await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
      second.insert(0, 'offline ')
      second.session.close()
      await second.session.released
      bob.session.close()

      if (when === 'before') server.restartWithNewEpoch()
      const third = client(server, 'anna', store)
      await vi.waitFor(() => expect(third.session.getText()).toContain('offline '))
      if (when === 'after') server.restartWithNewEpoch()
      server.offline = false
      await online(third)
      await vi.waitFor(() => expect(server.text).toContain('offline '))
      await vi.waitFor(() => expect(third.session.status.value.unsynced).toBe(false))
      expect(server.text.match(/BOB/g)).toHaveLength(1)
      expect(server.text.match(/nicht verloren/g)).toHaveLength(1)
      expect(server.text.match(/offline /g)).toHaveLength(1)
    })
  }

  it('takes it in as well when the record can be read only later', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await typedBeside(server, store)
    server.offline = false
    const { failing, state } = unreadableStore(store)
    const third = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(third)
    state.broken = false
    await vi.waitFor(() => expect(server.text).toBe('offline Text\nnicht verloren\n'))
    await vi.waitFor(async () => expect(await store.keptKeys()).toEqual([]))
  })

  it('leaves it when the user may only read the page now', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await typedBeside(server, store)
    await store.delete('doc-1')
    server.readOnlyUsers.add('anna')
    server.offline = false
    const third = client(server, 'anna', store)
    await online(third)
    await new Promise((r) => setTimeout(r, 50))
    expect(third.session.getText()).toBe('Text\n')
    expect(await store.keptKeys()).toHaveLength(1)
  })

  it('keeps what was typed beside the record until the page with it is stored', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await typedBeside(server, store)
    const full = { ...store, persistent: true, put: async () => false }
    const third = client(server, 'anna', full)
    await vi.waitFor(() => expect(third.mirror).toContain('offline '))
    await new Promise((r) => setTimeout(r, 20))
    expect(await store.keptKeys()).toHaveLength(1)
  })

  for (const [why, account, epoch, taken] of [
    ['the same account', 'anna', undefined, true],
    ['another account', 'ben', undefined, false],
    ['another epoch', 'anna', 'another', false],
  ] as const) {
    it(`${taken ? 'takes in' : 'leaves'} such text of ${why} when the page starts from the server`, async () => {
      const server = new FakeSyncServer(A, 'Text\n')
      const store = memoryStore()
      const typed = await typedBeside(server, store)
      if (epoch) await store.put({ ...typed, epoch })
      // no record in use: the server says who this is
      await store.delete('doc-1')
      server.offline = false
      const durable = { ...store, put: async (c: StoredCopy) => (await store.put(c), true) }
      const third = client(server, 'anna', durable, { account })
      await online(third)
      await new Promise((r) => setTimeout(r, 200))
      expect(server.text).toBe(taken ? 'offline Text\n' : 'Text\n')
      expect(await store.keptKeys()).toHaveLength(taken ? 0 : 1)
    })
  }

  it('does not say it any more in a second tab once the first one has the record', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await offlineEdit(server, store)
    const { failing, state } = unreadableStore(store)
    const second = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(second)
    expect(second.session.status.value.unreadable).toBe(true)
    const release = await vi.waitFor(async () => {
      const claim = await store.claim('doc-1')
      expect(claim).not.toBeNull()
      return claim!
    })
    state.broken = false
    await vi.waitFor(() => expect(second.session.status.value.unreadable).toBeUndefined())
    expect(second.session.status.value.message).toBeUndefined()
    release()
  })

  it('still removes the text typed beside the record when another tab has that by now', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await offlineEdit(server, store)
    const { failing } = unreadableStore(store)
    const second = client(server, 'anna', failing, { timing: { retryClaimMs: 5 } })
    await online(second)
    server.offline = true
    server.disconnectAll()
    await vi.waitFor(() => expect(second.session.status.value.connection).toBe('offline'))
    second.insert(0, 'eins ')
    await vi.waitFor(async () => expect(await store.keptKeys()).toHaveLength(1))
    await vi.waitFor(async () => expect(await store.claim('doc-1')).not.toBeNull())
    await vi.waitFor(() => expect(second.session.status.value.unreadable).toBeUndefined())
    // what is typed now is stored there as well
    second.insert(0, 'zwei ')
    await vi.waitFor(async () =>
      expect(content((await store.get((await store.keptKeys())[0]!))!)).toBe('zwei eins Text\n'),
    )
    server.offline = false
    await vi.waitFor(() => expect(server.text).toBe('zwei eins Text\n'))
    await vi.waitFor(() => expect(second.session.status.value.unsynced).toBe(false))
    second.session.close()
    await second.session.released
    expect(await store.keptKeys()).toEqual([])
  })

  it('says it also when it starts without the server', async () => {
    const server = new FakeSyncServer(A, 'Text\n')
    const store = memoryStore()
    await offlineEdit(server, store)
    server.offline = true
    const second = client(server, 'anna', unreadableStore(store).failing)
    await vi.waitFor(() => expect(second.session.status.value.unreadable).toBe(true))
    expect(second.session.status.value.message).toContain('cannot read')
  })
})

describe('rebaseChanges', () => {
  it('places changes by their context when the target text moved', () => {
    const base = 'eins\nzwei\n'
    const unsynced = [{ from: 5, to: 9, insert: 'ZWEI' }]
    const target = 'null\neins\nzwei\n'
    expect(applyChanges(target, rebaseChanges(base, unsynced, target))).toBe('null\neins\nZWEI\n')
  })

  it('never drops inserted text', () => {
    const changes = rebaseChanges('abc', [{ from: 1, to: 1, insert: 'X' }], 'völlig anders')
    expect(applyChanges('völlig anders', changes)).toContain('X')
  })

  it('keeps text the server added after the insert position', () => {
    const base = 'Titel\nVor dem Absturz.'
    const unsynced = [{ from: base.length, to: base.length, insert: ' Offline.' }]
    const target = 'Titel\nVor dem Absturz.\nVon Git.\n'
    expect(applyChanges(target, rebaseChanges(base, unsynced, target))).toBe(
      'Titel\nVor dem Absturz. Offline.\nVon Git.\n',
    )
  })

  it('keeps text the server added before the insert position', () => {
    const base = 'eins\nzwei\n'
    const unsynced = [{ from: 0, to: 0, insert: 'null\n' }]
    const target = 'eins\nneu\nzwei\n'
    expect(applyChanges(target, rebaseChanges(base, unsynced, target))).toBe(
      'null\neins\nneu\nzwei\n',
    )
  })

  it('places a middle edit by its local context when both ends changed', () => {
    const base = 'Anfang\nApfel und Birne\nEnde'
    const from = base.indexOf('Birne')
    const unsynced = [{ from, to: from + 5, insert: 'Kirsche' }]
    const target = 'Neuer Anfang\nApfel und Birne\nNeues Ende'
    expect(applyChanges(target, rebaseChanges(base, unsynced, target))).toBe(
      'Neuer Anfang\nApfel und Kirsche\nNeues Ende',
    )
  })

  it('puts a change next to the other version of what it replaced, not at the old position', () => {
    const base = 'Anfang\nApfel und Birne\nEnde'
    const from = base.indexOf('Birne')
    const unsynced = [{ from, to: from + 5, insert: 'Kirsche' }]
    const target = 'Viel neuer Text davor.\nAnfang\nApfel und Banane\nEnde'
    expect(applyChanges(target, rebaseChanges(base, unsynced, target))).toBe(
      'Viel neuer Text davor.\nAnfang\nApfel und Kirsche Banane\nEnde',
    )
  })

  it('puts it before the other version also when the text around it is gone', () => {
    const base = 'Anfang\nApfel und Birne\nEnde'
    const from = base.indexOf('Birne')
    const unsynced = [{ from, to: from + 5, insert: 'Kirsche' }]
    const target = 'Ganz anders: Banane\nEnde'
    expect(applyChanges(target, rebaseChanges(base, unsynced, target))).toBe(
      'Kirsche Ganz anders: Banane\nEnde',
    )
  })

  it('does not replace text that differs from what was removed', () => {
    const base = 'a b c'
    const unsynced = [{ from: 2, to: 3, insert: 'X' }]
    const target = 'a B c'
    const result = applyChanges(target, rebaseChanges(base, unsynced, target))
    expect(result).toContain('B')
    expect(result).toContain('X')
  })

  it('writes a pending change at once when the page is hidden', async () => {
    const server = new FakeSyncServer(A, 'Text')
    const store = memoryStore()
    const session = createAutomergeSession({
      documentId: server.documentId,
      automerge: A,
      api: server.api('anna'),
      store,
      createSocket: server.socketFactory,
      timing: { ...timing, persistMs: 60_000 },
    })
    sessions.push(session)
    await vi.waitFor(() => expect(session.status.value.connection).toBe('online'))
    session.applyLocalChanges([{ from: 4, to: 4, insert: '!' }])
    globalThis.dispatchEvent(new Event('pagehide'))
    await vi.waitFor(async () =>
      expect(A.load<{ content: string }>((await store.get('doc-1'))!.bytes).content).toBe('Text!'),
    )
  })
})
