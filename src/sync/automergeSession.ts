import { ref, shallowRef } from 'vue'

import { ApiError } from '@/api'
import type { AuthorshipResponse, WsTicket } from '@/api'

import { createAuthors } from './authors'
import { createConnection } from './connection'
import { isDuplicateSeq, sameHeads } from './automerge'
import type { AmDoc, Automerge, AutomergeApi, DocContent } from './automerge'
import type { OfflineStore, StoredCopy } from './offlineStore'
import { isPlaceholderEpoch, placeholderEpoch } from './pageQueue'
import type { StagedPage } from './pageQueue'
import { instanceColor, instanceId, randomHexId } from './instance'
import { createPresence } from './presence'
import { fromBase64, toBase64 } from './protocol'
import type { ServerMessage } from './protocol'
import { rebaseChanges } from './rebase'
import type { RebasedPage } from './renamedItems'
import {
  CLOSE_DELETED,
  CLOSE_PROTOCOL_ERROR,
  CLOSE_RATE_LIMITED,
  CLOSE_REFUSED,
  CLOSE_TOO_LARGE,
} from './socket'
import type { SocketLike } from './socket'
import { diffForMerge, diffText } from './session'
import type { DocumentSession, SessionMe, SessionStatus, TextChange, WrittenRange } from './session'
import { createStoredCopy } from './storedCopy'
import { WAIT_LIMIT_MS, headsOf } from './agentFocus'
import { patchesToChanges, writtenRanges } from './writtenRanges'

/**
 * Live collaborative editing over the backend's document websocket, as specified in
 * `docs/sync-protocol.md` of MkDocsEditor-Backend (version 1):
 *
 * - `hello` with the actor id of this document copy and a single-use ticket,
 * - `initial-content` (epoch, document state, actors, own user, read-only flag),
 * - the standard Automerge sync loop with one sync state per connection,
 * - presence with Automerge cursors, heartbeats, close codes,
 * - the local copy is persisted (with its actor id, epoch and server heads), so edits survive
 *   reloads and offline periods, even when the server starts a new epoch.
 */

export interface SessionApi {
  wsTicket(): Promise<WsTicket>
  wsUrl(path: string): string
  getAuthorship(id: string): Promise<AuthorshipResponse | null>
  getDocument(id: string): Promise<unknown>
}

export interface AutomergeSessionOptions {
  documentId: string
  /** The Automerge API, or a promise of it (the WebAssembly module loads lazily). */
  automerge: AutomergeApi | Promise<AutomergeApi>
  api: SessionApi
  store: OfflineStore
  /** Records of older versions without an owner, used until the server tells whose they are. */
  unowned?: OfflineStore
  /** Whose copies `store` has; null or undefined without accounts. */
  account?: string | null
  createSocket?: (url: string) => SocketLike
  /** A page of this browser got a new id (`renewLocal`); the session follows it itself. */
  onRenamed?: (newDocumentId: string) => void
  timing?: Partial<typeof DEFAULT_TIMING>
  clientName?: string
  /** The features of the server, for `presence-indexes`; none without. */
  features?: Promise<readonly string[]>
  /** Waited for before the stored copy is opened: a session in the background gives it up. */
  startAfter?: Promise<void>
  /** Waited for before every connect: the uploads' gate. */
  beforeConnect?: () => Promise<void>
  /** The session's actor in the page changed (a new epoch): files linked from it register again. */
  onActorChanged?: (page: RebasedPage) => void
  /** The path of a page now. */
  pathOf?: (documentId: string) => string | undefined
  /** Tells the sessions of all tabs that the texts beside the stored copy changed (`leftText.ts`). */
  leftText?: {
    announce(documentId: string): void
    onAnnounced(listener: (documentId: string) => void): () => void
  }
  /** The pages of this browser the server does not have yet (`localPages.ts`). */
  localPages?: LocalPageHooks
}

/**
 * What a session needs of the pages this browser created (`docs/offline-resources.md` section 7,
 * `docs/stable-ids.md` section 7): a copy with the placeholder epoch never connects; it waits for
 * the server's answer in the record of the page, then takes its epoch and heads and connects.
 */
export interface LocalPageHooks {
  /** The record of the page `id`, if it is one of this browser's. */
  record(id: string): Promise<StagedPage | undefined>
  /** The copy of the page when it is still under an id the page had before (`formerCopy`). */
  formerCopy(record: StagedPage): Promise<StoredCopy | undefined>
  /** Called when the records change, also in other tabs. */
  onChange(listener: () => void): () => void
  /** The copy is under the page's new id now: the record and what names the page follow. */
  completeRenew(oldId: string): Promise<void>
  /**
   * The session stored its copy: a tab that only reads the page follows. `durable`: the copy
   * outlives this tab.
   */
  saved(id: string, durable: boolean): void
  /** The session wrote the server's answer into its stored copy. */
  applied(id: string): Promise<void>
  /** The server has all of the page since then. */
  synced(id: string): Promise<void>
  /** Whether a document has the heads the server adopted (`headsUsable`). */
  headsUsable(A: AutomergeApi, doc: AmDoc, heads: readonly string[]): boolean
}

const DEFAULT_TIMING = {
  heartbeatMs: 5_000,
  timeoutMs: 15_000,
  /**
   * Silence that already means a dead connection when there is a reason to doubt it (the page
   * woke up, the network changed, the user types): the server sends something every 5 s.
   */
  doubtMs: 8_000,
  /** How long the ticket request, and then the socket until it opens, may take. */
  connectTimeoutMs: 10_000,
  /** A wake-up or a keystroke starts a new connection attempt at most this often. */
  retryNowMs: 2_000,
  /** The same for a network that is back: often enough not to wait, also when it comes and goes. */
  onlineRetryMs: 500,
  /** An attempt that takes this long hangs: a keystroke replaces it. */
  slowAttemptMs: 5_000,
  /** How often a tab without the stored copy tries again to claim it, while there are changes. */
  retryClaimMs: 5_000,
  /** How long another tab that closes may take to store the text it leaves, and to be gone. */
  leftTextMs: 1_000,
  flushMs: 50,
  /** Edits that wait until they are stored go out after this at the latest. */
  storeFirstMs: 2_000,
  presenceMs: 100,
  persistMs: 300,
  /** A stored copy that Automerge cannot load is loaded again after this, before it counts as damaged. */
  reloadMs: 1_000,
  authorshipRefetchMs: 3_000,
  backoffMs: [500, 1_000, 2_000, 5_000, 10_000, 15_000],
  /** The least wait after the server closed with `1013` (`rate-limited`). */
  rateLimitedMs: 10_000,
}

const SYNC_FAILURES_FORGOTTEN_MS = 60_000

const DELETED_MESSAGE =
  'This page was deleted. Your text is still here – copy it if you want to keep it.'

const UNMERGED =
  'Your changes made offline could not be merged into the current version of this page, which ' +
  'is shown now.'
const FOREIGN =
  'The changes in this browser were made under another account, so the server did not take them.'
/** Where the text set aside is, by whether it outlives this tab (null: it could not be kept). */
const KEPT_TRUE = 'Your text is kept in this browser, under "Kept copies".'
const KEPT_FALSE =
  'This browser cannot store your text, so it is only kept until this tab is closed: copy or ' +
  'download it now, under "Kept copies".'
const KEPT_NULL = 'Your text could not be kept.'
const READ_ONLY_MESSAGE = 'You can only read this page.'

const OTHER_TAB_MESSAGE =
  'This page is open in another tab and is not on the server yet. Edit it there, or close it ' +
  'there to edit it here.'

const UNREADABLE_CHANGES =
  'This browser may have changes of this page that it cannot read now. They stay stored, and go ' +
  'to the server once they can be read. If this stays, reload the page.'
const DAMAGED =
  'The copy of this page in this browser is damaged, so changes that were only in it are missing ' +
  'here.'
const DAMAGED_KEPT = 'The damaged copy is kept in this browser, under "Kept copies".'
const DAMAGED_LEFT = 'The damaged copy stays stored as it is.'

const UNREADABLE_MESSAGE =
  'This browser cannot read the text of this page now. It is still stored: reload to try again.'

const TOO_LARGE_MESSAGE =
  'The server does not take the changes of this page: they are too large. They stay in this ' +
  'browser – copy the text if you want to keep it.'

/** What the server says (`bad-request`) when Automerge does not take the changes of this copy. */
const UNAPPLICABLE = 'unable to apply the sync message'

/** 16 random bytes as lower-case hex, the format of Automerge actor ids. */
const randomActorId = randomHexId

export function createAutomergeSession(options: AutomergeSessionOptions): DocumentSession {
  // Assigned in start(); every use happens after a document exists.
  let A!: AutomergeApi
  const timing = { ...DEFAULT_TIMING, ...options.timing }
  let documentId = options.documentId

  const status = ref<SessionStatus>({ connection: 'connecting', readOnly: true, unsynced: false })
  const me = shallowRef<SessionMe | null>(null)
  /** Announced live agent changes (`agent-change`) until their change arrives: hash to base. */
  const agentChanges = new Map<string, { base: string[]; at: number }>()
  const listeners = new Set<
    (changes: readonly TextChange[], written: () => readonly WrittenRange[]) => void
  >()

  let doc: AmDoc | null = null
  let actorId = randomActorId()
  let epoch: string | null = null
  let serverHeads: string[] = []
  /**
   * The server heads are not in this copy (a page created here whose document lacks the heads the
   * server adopted): the next connection goes without an epoch, and its rebase takes the server's
   * text as the base, so the local text survives as it is.
   */
  let headsUnusable = false
  /** A page of this browser open in a second tab, read-only until this tab has its copy. */
  let localReadOnly = false
  /** The copy here was another tab's, only read: the files that tab linked keep its actor. */
  let otherTabsCopy = false
  /** The server adopted the page in this session, and does not have all of its text yet. */
  let adopting = false
  /** While a page of this browser waits for the server: looks at its record again. */
  let checkLocal: (() => void) | null = null
  let syncState: Automerge.SyncState | null = null
  let readOnly = false
  let closed = false
  /** Sync messages in a row that could not be applied, counted from 0. */
  let syncFailures = 0
  let lastSyncFailureAt = 0
  /** The error message of the server on the current socket; a fatal one precedes the close. */
  let serverError: string | undefined
  let serverErrorText: string | undefined
  /** The server closed with 4003 and did not accept a connection since. */
  let refused = false
  /** The next initial content replaces the local copy, because its edits are not ours to send. */
  let discardLocalEdits = false
  /**
   * The actor of the next edit, in a page from a stored copy. The copy can lack the last changes of
   * its own actor: a tab that ends sends them and may not store them. An edit under the same number
   * could never be merged with them.
   */
  let nextActorId: string | null = null
  /** The server has other changes under numbers of this copy: it starts on the server's document. */
  let unmergeable = false
  /** Whether it did that already, and the server has not taken the edits since. */
  let startedOver = false
  /** Says that edits were set aside instead of merged or sent; shown until the session ends. */
  let keptMessage: string | undefined
  /** A text beside the copy did not come in, and may never do. */
  let mergeFailed = false
  /** Copies of other sessions that cannot come into the page, already told. */
  const toldTyped = new Set<string>()
  let leftTimer: ReturnType<typeof setTimeout> | null = null
  /** How many copies this session set aside, for `SessionStatus.keptVersion`. */
  let keptVersion = 0
  /** The path the page had when the oldest edits the server does not have were made. */
  let editedAt: string | undefined
  /** When the user typed the newest of them; undefined when there are none, or it is not known. */
  let typedAt: number | undefined
  /** When the user last typed anything with `actorId`, also when the server has it already. */
  let actorTypedAt = 0
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  let resolveReady!: () => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  ready.catch(() => undefined)
  let isReady = false

  const text = () => doc?.content ?? ''

  /** The copy as it would be stored now, also for a record without an owner. */
  const currentSnapshot = () =>
    doc && epoch !== null
      ? {
          epoch,
          actorId,
          bytes: A.save(doc),
          serverHeads,
          readOnly: readOnly && !localReadOnly,
          serverHeadsUnusable: headsUnusable || undefined,
          path: editedAt,
          typedAt,
          actorTypedAt,
        }
      : null

  const copy = createStoredCopy({
    store: options.store,
    unowned: options.unowned,
    persistMs: timing.persistMs,
    retryClaimMs: timing.retryClaimMs,
    documentId: () => documentId,
    snapshot: () => (copy.isUnowned ? null : currentSnapshot()),
    onLateClaim: async (existing) => {
      const taken = !existing || (await takeLate(existing))
      if (taken) checkLocal?.()
      return taken
    },
    onClaimed: () => {
      if (holdTimer) void storeHeld()
      void takeTyped()
    },
    // a tab that crashed, or that the browser dropped from its history, told nobody of its text
    onVisible: () => options.leftText?.announce(documentId),
    waiting: () => doc === null,
    unsynced: () => status.value.unsynced,
    onStorage: ({ unreadable, durable }) => {
      if (closed) return
      const before = status.value.unreadable === true
      setStatus({ unreadable: unreadable || undefined, onlyInTab: !durable || undefined })
      if (before === unreadable) return
      setStatus({ message: statusMessage() })
      tellTakesIn()
    },
    onTexts: () => {
      textsChanged()
      options.leftText?.announce(documentId)
    },
    onPersisted: (durable) => {
      if (isPlaceholderEpoch(epoch) || adopting) options.localPages?.saved(documentId, durable)
    },
  })
  const connection = createConnection({
    timing,
    createSocket: options.createSocket,
    api: options.api,
    documentId: () => documentId,
    hasDocument: () => doc !== null,
    beforeConnect: async () => {
      await options.beforeConnect?.()
    },
    hello: (ticket) => {
      const hello: Record<string, unknown> = {
        type: 'hello',
        documentId,
        actorId,
        instanceId: instanceId(),
        ticket,
        client: options.clientName ?? 'MkDocsEditor-Web',
      }
      if (instanceColor.value) hello.instanceColor = instanceColor.value
      // the placeholder of a page the server does not have yet is never sent
      if (doc && epoch && !headsUnusable && !unmergeable && !isPlaceholderEpoch(epoch))
        hello.epoch = epoch
      return hello
    },
    onState: (state) => setStatus({ connection: state }),
    onNewSocket: () => {
      serverError = undefined
      serverErrorText = undefined
    },
    onMessage: receive,
    onClose: handleClose,
    onSignedOut: () => fail('Please sign in again to keep editing.'),
    onUpgradeRefused: () => void checkDocumentExists(),
  })
  const send = connection.send
  // the server takes positions as indexes too: until it is known, presence goes without them
  let indexes = false
  void options.features
    ?.then((features) => (indexes = features.includes('presence-indexes')))
    .catch(() => undefined)
  const presence = createPresence({
    indexes: () => indexes,
    ownInstance: () => me.value?.instanceId,
    automerge: () => A,
    doc: () => doc,
    documentId: () => documentId,
    isSynced: () => connection.synced,
    send,
    presenceMs: timing.presenceMs,
    beforeSend: () => flush(),
  })
  const authors = createAuthors({
    automerge: () => A,
    doc: () => doc,
    documentId: () => documentId,
    getAuthorship: (id) => options.api.getAuthorship(id),
    refetchMs: timing.authorshipRefetchMs,
  })

  function setStatus(patch: Partial<SessionStatus>): void {
    status.value = { ...status.value, ...patch }
  }

  function updateUnsynced(): void {
    const unsynced = doc ? !sameHeads(A.getHeads(doc), serverHeads) : false
    if (unsynced !== status.value.unsynced) setStatus({ unsynced })
    if (!unsynced) {
      typedAt = undefined
      startedOver = false
    }
    if (adopting && !unsynced && status.value.connection === 'online') {
      adopting = false
      options.localPages?.synced(documentId).catch((error: unknown) => {
        console.warn('mkdocseditor: could not note that a new page is synced', error)
      })
    }
  }

  function emit(
    changes: readonly TextChange[],
    written: () => readonly WrittenRange[] = () => [],
  ): void {
    if (changes.length === 0) return
    let known: readonly WrittenRange[] | null = null
    const once = () => (known ??= written())
    for (const listener of listeners) listener(changes, once)
  }

  function markReady(): void {
    if (isReady) return
    isReady = true
    resolveReady()
  }

  function flush(): void {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!doc || !syncState || !connection.synced || holdTimer) return
    let state: Automerge.SyncState = syncState
    for (;;) {
      const [nextState, message]: [Automerge.SyncState, Uint8Array | null] = A.generateSyncMessage(
        doc,
        state,
      )
      state = nextState
      if (!message) break
      send({ type: 'sync-request', documentId, syncMessage: toBase64(message) })
    }
    syncState = state
  }

  function scheduleFlush(): void {
    flushTimer ??= setTimeout(flush, timing.flushMs)
  }

  /**
   * Edits of a stored copy were applied to another document: nothing goes out until that one is
   * stored (`storeHeld`). After a crash in between, the copy would bring them once more, next to
   * the ones the server has.
   */
  function holdEdits(): void {
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = setTimeout(sendHeld, timing.storeFirstMs)
  }

  function sendHeld(): void {
    if (!holdTimer) return
    clearTimeout(holdTimer)
    holdTimer = null
    flush()
  }

  /**
   * Stores the held edits, and sends them, also when this browser cannot store them. Waits for the
   * browser no longer than they are held.
   */
  async function storeHeld(store: () => Promise<unknown> = copy.persist): Promise<void> {
    const held = holdTimer
    let limit: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>(
      (resolve) => (limit = setTimeout(resolve, timing.storeFirstMs)),
    )
    const stored = store().catch((error: unknown) => {
      console.error('mkdocseditor: could not write the local copy', error)
    })
    await Promise.race([stored, waited])
    clearTimeout(limit)
    // others may have come in meanwhile
    if (holdTimer === held) sendHeld()
  }

  /**
   * Handles what the server sent. Returns false when the sync loop cannot go on from here, and a
   * new connection has to start it over.
   */
  function receive(data: unknown): boolean {
    let message: ServerMessage | undefined
    try {
      message = JSON.parse(String(data)) as ServerMessage
      handleMessage(message)
    } catch (error) {
      console.error('mkdocseditor: bad sync message', error)
      if (message?.type === 'initial-content' || message?.type === 'sync-request') {
        // The initial content resets the backoff, so failures in a row have to keep it up.
        const now = Date.now()
        syncFailures = now - lastSyncFailureAt < SYNC_FAILURES_FORGOTTEN_MS ? syncFailures + 1 : 0
        lastSyncFailureAt = now
        connection.holdBackoff(syncFailures)
        return false
      }
    }
    return true
  }

  async function checkDocumentExists(): Promise<void> {
    try {
      await options.api.getDocument(documentId)
    } catch (error) {
      if (!closed && error instanceof ApiError && error.isGone) {
        fail(doc ? DELETED_MESSAGE : 'This page does not exist any more.', 'deleted')
      }
    }
  }

  /**
   * The server does not accept the actor id of this copy for this user. Its unsynced edits are
   * someone else's, so they must not be published here: the next connection starts on the server's
   * document with a new actor. A record without an owner stays where it is, for its owner. Any
   * other copy with edits is set aside ("Kept copies").
   */
  function forgetActor(): void {
    if (copy.isUnowned) copy.leaveUnowned()
    else if (status.value.unsynced) tellKept(FOREIGN, copy.setAside())
    actorId = randomActorId()
    nextActorId = null
    epoch = null
    discardLocalEdits = true
  }

  /** Before each edit: a page from a stored copy goes on under a new actor. */
  function takeNextActor(): void {
    if (nextActorId === null) return
    actorId = nextActorId
    nextActorId = null
  }

  /**
   * The edits of this copy cannot be merged with the server's document, which has other changes
   * under the same numbers. The next connection loads that document and applies them to it. False
   * when it did so before and the server still does not take them, or there are none.
   */
  function startOver(): boolean {
    if (startedOver || !status.value.unsynced) return false
    unmergeable = true
    return true
  }

  function fail(message: string, failure?: SessionStatus['failure']): void {
    setStatus({ connection: 'closed', readOnly: true, message, failure, takesIn: null })
    shutdown(false)
    if (!isReady) rejectReady(new Error(message))
  }

  function handleClose(code: number): void {
    presence.clear()
    if (closed) return
    switch (code) {
      case CLOSE_REFUSED:
        // A changed role also closes with 4003, and the next connection applies it. A second
        // refusal in a row means that the server really does not want this connection.
        if (refused) {
          fail('The server refused this connection.', 'refused')
          return
        }
        refused = true
        if (serverError === 'foreign-actor') forgetActor()
        connection.scheduleReconnect()
        return
      case CLOSE_DELETED:
        // the page is there, but the server cannot open its file (not UTF-8)
        if (serverError === 'bad-request') {
          fail(
            `The server cannot open this page: ${serverErrorText ?? 'its file cannot be read'}.` +
              (doc ? ' Your text is still here.' : ''),
            'refused',
          )
          return
        }
        fail(DELETED_MESSAGE, 'deleted')
        return
      case CLOSE_PROTOCOL_ERROR:
        // whoever gets the other's changes first finds that they do not go together
        if (serverErrorText === UNAPPLICABLE && startOver()) {
          connection.scheduleReconnect()
          return
        }
        fail('Connection error (protocol). Please reload the page.', 'refused')
        return
      case CLOSE_RATE_LIMITED:
        // the server takes the changes again later: no attempt before then, not even on a key
        connection.scheduleReconnect(timing.rateLimitedMs)
        return
      case CLOSE_TOO_LARGE:
        // no reconnect: it would send the same changes again; they stay in the stored copy
        fail(TOO_LARGE_MESSAGE, 'too-large')
        return
      default:
        connection.scheduleReconnect()
    }
  }

  function handleMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'initial-content':
        onInitialContent(message)
        break
      case 'sync-request':
        onSyncMessage(message.syncMessage ?? '')
        break
      case 'presence':
        presence.update(message)
        break
      case 'presence-snapshot':
        presence.replaceAll(message.peers ?? [], message.lastPositions ?? [], message.ghosts ?? [])
        break
      case 'presence-leave':
        presence.remove(message)
        break
      case 'actor':
        authors.rememberUser(message)
        authors.publish()
        break
      case 'agent-change':
        if (message.change && message.base !== undefined)
          agentChanges.set(message.change, { base: headsOf(message.base), at: Date.now() })
        break
      case 'document-deleted':
        // the close frame (4004) follows
        break
      case 'error':
        serverError = message.code
        serverErrorText = message.message
        if (message.code === 'read-only') {
          // It only says so when it gets changes, which stay in this copy (a role that changed
          // while offline, for example).
          readOnly = true
          tellTakesIn()
          setStatus({
            readOnly: true,
            message: [keptMessage, `${READ_ONLY_MESSAGE} Your changes here were not saved.`]
              .filter(Boolean)
              .join(' '),
          })
        }
        break
      default:
      // heartbeat and unknown types
    }
  }

  /**
   * Merges another stored copy of this document, so that its edits are kept. Of an older epoch,
   * its unsynced edits are applied like at the start. Returns false when the copy stays as it is:
   * while it is not certain that this session has the newer epoch, or that all is kept.
   */
  function mergeStoredCopy(existing: StoredCopy): boolean | Promise<boolean> {
    if (!doc) return false
    if (existing.epoch !== epoch) {
      if (!connection.synced || isPlaceholderEpoch(existing.epoch)) return false
      return rebaseStoredCopy(existing)
    }
    const before = text()
    const other = A.load<DocContent>(existing.bytes, { actor: existing.actorId })
    let merged: AmDoc
    try {
      merged = A.merge(doc, other)
    } catch (error) {
      if (!isDuplicateSeq(error)) throw error
      console.warn('mkdocseditor: another copy has other changes of the same actor', error)
      return rebaseStoredCopy(existing)
    }
    if (!sameHeads(A.getHeads(other), existing.serverHeads)) joinTypedAt(existing)
    doc = merged
    // What the server had when that copy was written is not unsynced here either: a rebase onto a
    // new epoch would insert it a second time.
    if (!existing.serverHeadsUnusable && !headsUnusable && A.hasHeads(doc, existing.serverHeads)) {
      serverHeads = newestHeads(doc, [...serverHeads, ...existing.serverHeads])
    }
    emit(diffText(before, text()))
    updateUnsynced()
    scheduleFlush()
    return true
  }

  /**
   * What other sessions typed without the stored copy (another tab had it, or it could not be
   * read) comes into the page, now that this session has the copy. Text of another epoch, or that
   * this session cannot send, stays under "Kept copies". Resolves to whether there is more, of tabs
   * that are still open.
   */
  async function takeTyped(): Promise<boolean> {
    const mine = () =>
      doc !== null &&
      !closed &&
      copy.claimed &&
      // also true for a record without an owner, until the server tells whose it is
      !readOnly &&
      !discardLocalEdits &&
      // the login can have changed since the store was opened
      (!me.value ||
        !options.account ||
        options.account === me.value.accountId ||
        options.account === me.value.username)
    if (!mine()) return false
    try {
      const { copies, open } = await copy.typedCopies()
      for (const typed of copies) if (mine()) await takeOne(typed)
      return open
    } catch (error) {
      console.warn('mkdocseditor: could not read the text typed beside a copy', error)
      return false
    }
  }

  async function takeOne(typed: StoredCopy): Promise<void> {
    if (typed.epoch !== epoch) {
      tellTyped(typed.documentId)
      return
    }
    try {
      await loadTwice(() => void A.load<DocContent>(typed.bytes))
    } catch (error) {
      console.error('mkdocseditor: could not load the text typed beside a copy', error)
      if (closed || !(await keepDamaged(typed))) return
      copy.include(typed)
      copy.schedule()
      return
    }
    // the server may have started a new epoch meanwhile
    if (closed || typed.epoch !== epoch) return
    try {
      if (!(await mergeStoredCopy(typed))) return
      copy.include(typed)
      copy.schedule()
      if (holdTimer) await storeHeld()
    } catch (error) {
      console.warn('mkdocseditor: could not take in the text typed beside a copy', error)
      mergeFailed = true
      tellTakesIn()
    }
  }

  /** `heads` without those that others of them come after: they would never be those of a document. */
  function newestHeads(of: AmDoc, heads: readonly string[]): string[] {
    const all = [...new Set(heads)]
    return all.filter((head) => {
      const others = all.filter((other) => other !== head)
      return (
        others.length === 0 || A.getChangesMetaSince(of, others).some(({ hash }) => hash === head)
      )
    })
  }

  /** "Kept copies" looks again: there is one which came after it was read the last time. */
  function tellTyped(key: string): void {
    if (toldTyped.has(key)) return
    toldTyped.add(key)
    keptVersion += 1
    setStatus({ keptVersion })
  }

  /** "Kept copies" looks again. */
  function textsChanged(): void {
    if (!closed) setStatus({ leftTexts: (status.value.leftTexts ?? 0) + 1 })
  }

  /**
   * The texts beside the copy changed (`leftText`), maybe because another tab ends: a moment later
   * its copy is written, and it is gone. On a slow machine that takes longer.
   */
  function takeLeft(id: string, tries = 3): void {
    if (closed || id !== documentId || leftTimer) return
    leftTimer = setTimeout(() => {
      leftTimer = null
      textsChanged()
      void takeTyped().then((open) => {
        if (open && tries > 1) takeLeft(id, tries - 1)
      })
    }, timing.leftTextMs)
  }

  /** What becomes of texts beside the copy, for "Kept copies". */
  function tellTakesIn(): void {
    const takesNone = readOnly || status.value.unreadable || mergeFailed
    setStatus({ takesIn: copy.isUnowned ? undefined : takesNone ? null : (epoch ?? undefined) })
  }

  /**
   * The unsynced edits of a stored copy that cannot be merged (of an older epoch, or with other
   * changes of the same actor) come into the current document.
   */
  function rebaseStoredCopy(existing: StoredCopy): boolean | Promise<boolean> {
    const old = A.load<DocContent>(existing.bytes)
    const base = existing.serverHeadsUnusable
      ? null
      : textAt(
          old,
          existing.epoch === epoch
            ? commonHeads(old, doc!, existing.serverHeads)
            : existing.serverHeads,
        )
    if (base === null) {
      if (old.content === text()) return true
      return keepAside(UNMERGED, existing)
    }
    const before = text()
    const rebased = rebaseChanges(base, diffForMerge(base, old.content), before)
    if (rebased.length > 0) {
      joinTypedAt(existing)
      takeNextActor()
      doc = A.change(doc!, (d) => {
        for (const c of rebased) A.splice(d, ['content'], c.from, c.to - c.from, c.insert)
      })
      emit(diffText(before, text()))
      updateUnsynced()
      holdEdits()
      scheduleFlush()
    }
    // The files linked in these edits belong to this session's actor now. It may have typed others
    // that the server has already, and later than these.
    if (epoch !== null)
      actorChanged(existing.path, rebased.length > 0 ? typedAt && actorTypedAt : undefined)
    return true
  }

  /** Unsynced edits of another copy come in: the later time counts, one not known as the latest. */
  function joinTypedAt(other: StoredCopy): void {
    const own = typedAt ?? (status.value.unsynced ? Infinity : 0)
    typedAt = Math.max(own, other.typedAt ?? Infinity)
    actorTypedAt = Math.max(actorTypedAt, typedAt)
  }

  /**
   * The unsynced edits belong to another actor now. `path`: where the page was when they were made;
   * `newest`: when the newest edit of that actor was made, undefined when nothing of it is from
   * before.
   */
  function actorChanged(path: string | undefined, newest: number | undefined): void {
    options.onActorChanged?.({
      id: documentId,
      actorId,
      text: text(),
      paths: [path, options.pathOf?.(documentId)],
      typedAt: newest,
    })
  }

  /** Sets a stored copy aside, for `reason`; false when it would not outlive this tab. */
  async function keepAside(reason: string, stored: StoredCopy): Promise<boolean> {
    const kept = copy.setAside(stored)
    tellKept(reason, kept)
    return (await kept) === true
  }

  /** `mergeStoredCopy` or `adoptLate` for a copy that came late, and may be damaged. */
  async function takeLate(existing: StoredCopy): Promise<boolean> {
    // the server's answer to this session resets it
    const ownerless = copy.isUnowned
    try {
      await loadTwice(() => void A.load<DocContent>(existing.bytes))
    } catch (error) {
      console.error('mkdocseditor: could not load the local copy', error)
      return closed ? false : keepDamaged(existing)
    }
    if (closed) return false
    // only the server can tell whose it is, and it answered for this session meanwhile
    if (doc && ownerless) throw new Error('the copy without an owner came too late')
    return doc ? mergeStoredCopy(existing) : adoptLate(existing)
  }

  /**
   * Runs `load`, and once more after a pause when it fails: one failure (no memory, for example)
   * does not mean that the bytes are damaged. The first step of `load` has to be the loading.
   */
  async function loadTwice(load: () => void): Promise<void> {
    try {
      load()
    } catch (error) {
      console.warn('mkdocseditor: could not load the local copy, trying again', error)
      await new Promise((resolve) => setTimeout(resolve, timing.reloadMs))
      if (!closed) load()
    }
  }

  /**
   * The stored copy is there, but Automerge cannot load it. Its bytes are set aside, so that the
   * page gets a working copy again; when that is not certain, the record stays instead: false.
   */
  async function keepDamaged(stored: StoredCopy): Promise<boolean> {
    // it may be another account's: it stays for its owner
    const owned = !copy.isUnowned
    if (!owned) copy.leaveUnowned()
    const kept =
      owned &&
      (await copy.setAside(stored).catch((error: unknown) => {
        console.error('mkdocseditor: could not set the damaged copy aside', error)
        return false
      })) === true
    if (closed) return kept || !owned
    if (kept) keptVersion += 1
    keptMessage = `${DAMAGED} ${kept ? DAMAGED_KEPT : DAMAGED_LEFT}`
    setStatus({ message: statusMessage(), keptVersion })
    return kept || !owned
  }

  /**
   * The stored copy, which another session held when this one started, came before the server's
   * text: the page starts with it. The hello of a connection under way did not name its epoch and
   * actor, so that starts over.
   */
  function adoptLate(existing: StoredCopy): boolean {
    if (closed || discardLocalEdits || isPlaceholderEpoch(existing.epoch)) return false
    adoptStoredCopy(existing)
    noteUnsent()
    connection.restart()
    return true
  }

  /** The page has text the server did not have when it was adopted: its record hears when it has. */
  function noteUnsent(): void {
    options.localPages
      ?.record(documentId)
      .then((record) => {
        if (closed || !record?.unsent) return
        adopting = true
        updateUnsynced()
      })
      .catch((error: unknown) => {
        console.warn('mkdocseditor: could not read the record of a page', error)
      })
  }

  /** Editing works offline on a persisted copy; the server merges it after the reconnect. */
  function adoptStoredCopy(stored: StoredCopy): void {
    actorId = stored.actorId
    // a page the server does not have yet is only here, with all its changes
    nextActorId = isPlaceholderEpoch(stored.epoch) ? null : randomActorId()
    doc = A.load<DocContent>(stored.bytes, { actor: nextActorId ?? actorId })
    epoch = stored.epoch
    serverHeads = stored.serverHeads
    editedAt = stored.path
    typedAt = stored.typedAt
    actorTypedAt = stored.actorTypedAt ?? typedAt ?? Infinity
    headsUnusable = stored.serverHeadsUnusable === true
    readOnly = stored.readOnly ?? false
    setStatus({ readOnly })
    if (copy.isUnowned) {
      // Edits here might end up with the wrong account if the record is someone else's.
      readOnly = true
      setStatus({
        readOnly: true,
        message: 'This local copy comes from an older version. It can be edited once it is online.',
      })
    }
    tellTakesIn()
    emit(diffText('', text()))
    updateUnsynced()
    markReady()
  }

  /**
   * The text of `old` at `heads`, the base of its unsynced edits for a rebase onto a new epoch.
   * Null when the heads cannot tell it: none (the copy never completed a sync) or some that `old`
   * does not have.
   */
  function textAt(old: AmDoc, heads: readonly string[]): string | null {
    if (heads.length === 0 || !A.hasHeads(old, [...heads])) return null
    return A.view(old, [...heads]).content
  }

  /**
   * The heads of what two documents of one epoch have in common: `heads`, which both have, and the
   * changes of `mine` after them that `other` has too.
   */
  function commonHeads(mine: AmDoc, other: AmDoc, heads: readonly string[]): string[] {
    const later = A.getChangesMetaSince(mine, [...heads])
    const common = later.filter(({ hash }) => A.hasHeads(other, [hash]))
    // what a common change builds on is common too
    const followed = new Set(common.flatMap(({ deps }) => deps))
    return [...heads, ...common.map(({ hash }) => hash)].filter((hash) => !followed.has(hash))
  }

  /**
   * Leaves the record without an owner where it is (its text is not kept aside for good) and
   * stores the current copy as the account's own.
   */
  function leaveRecord(): void {
    copy.leaveUnowned()
    if (!closed) copy.schedule()
  }

  /** The message of the status: what happened to set-aside edits, and the read-only hint. */
  function statusMessage(): string | undefined {
    const parts = [
      keptMessage,
      status.value.unreadable && !keptMessage ? UNREADABLE_CHANGES : undefined,
      readOnly ? READ_ONLY_MESSAGE : undefined,
    ].filter(Boolean)
    return parts.length > 0 ? parts.join(' ') : undefined
  }

  /**
   * Edits were set aside instead of merged or sent, for `reason`: tells the user where their text
   * is once `kept` says whether it outlives this tab, and lets "Kept copies" read it again.
   */
  function tellKept(reason: string, kept: Promise<boolean | null>): void {
    const show = (durable: boolean | null) => {
      if (closed) return
      keptVersion += 1
      const where = durable === true ? KEPT_TRUE : durable === false ? KEPT_FALSE : KEPT_NULL
      keptMessage = `${reason} ${where}`
      setStatus({ message: statusMessage(), keptVersion })
    }
    void kept.then(show, (error: unknown) => {
      console.error('mkdocseditor: could not keep the local copy aside', error)
      show(null)
    })
  }

  function onInitialContent(message: Extract<ServerMessage, { type: 'initial-content' }>): void {
    const serverEpoch = message.epoch ?? ''
    readOnly = message.readOnly === true
    const you = message.you
    if (you) {
      me.value = {
        username: you.username,
        displayName: you.displayName || you.username,
        color: you.color,
        accountId: you.accountId,
        avatar: you.avatar,
        instanceId: you.instanceId,
      }
      authors.rememberUser(you)
    }
    for (const actor of message.actors ?? []) authors.rememberUser(actor)

    const before = text()
    /** The set-aside copy of a record without an owner, which stays until that copy is safe. */
    let keptUnowned: Promise<boolean | null> | null = null
    if (doc && epoch === serverEpoch && !headsUnusable && !unmergeable) {
      // Same lineage: keep our copy (with offline edits) and let the sync loop merge.
    } else {
      const loaded = A.load<DocContent>(fromBase64(message.documentState ?? ''), {
        actor: doc ? randomActorId() : actorId,
      })
      let next = loaded
      /** The copy set aside: whether it outlives this tab, null if it could not be kept. */
      let kept: Promise<boolean | null> | null = null
      if (doc && !discardLocalEdits) {
        // The server started a new epoch, or has changes that do not go together with ours:
        // re-apply our unsynced edits onto its document.
        // Without usable server heads (a page created here), the server's text is the base: the
        // local text survives as it is.
        const base = headsUnusable
          ? loaded.content
          : textAt(doc, epoch === serverEpoch ? commonHeads(doc, loaded, serverHeads) : serverHeads)
        if (base !== null) {
          const unsynced = diffForMerge(base, doc.content)
          const rebased = rebaseChanges(base, unsynced, loaded.content)
          if (rebased.length > 0) {
            next = A.change(loaded, (d) => {
              for (const c of rebased) A.splice(d, ['content'], c.from, c.to - c.from, c.insert)
            })
          }
        } else if (doc.content !== loaded.content) {
          // Without the text the server had, the unsynced edits cannot be told apart: a rebase
          // would drop them or apply them twice. The server's text wins, and the local copy is
          // kept aside (its snapshot is taken right away, before `doc` changes below). A record
          // without an owner is this account's (the server took its actor), so it is kept aside
          // with the account's copies, and becomes one below.
          kept = copy.setAside(currentSnapshot())
        }
      }
      const previousActor = doc ? actorId : null
      actorId = A.getActorId(next)
      nextActorId = null
      startedOver = unmergeable
      unmergeable = false
      serverHeads = A.getHeads(loaded)
      doc = next
      if (next !== loaded) holdEdits()
      epoch = serverEpoch
      actorTypedAt = typedAt ?? 0
      if (previousActor !== null && previousActor !== actorId && !otherTabsCopy)
        actorChanged(editedAt, next === loaded ? undefined : typedAt)
      authors.reset()
      // a new lineage: announced changes and their hashes mean nothing here
      agentChanges.clear()
      discardLocalEdits = false
      otherTabsCopy = false
      headsUnusable = false
      emit(diffText(before, text()))
      if (kept) tellKept(UNMERGED, kept)
      if (kept && copy.isUnowned) keptUnowned = kept
    }

    syncState = A.initSyncState()
    connection.markSynced()
    refused = false
    setStatus({
      connection: 'online',
      readOnly,
      message: statusMessage(),
    })
    updateUnsynced()
    markReady()
    flush()
    if (copy.isUnowned) {
      if (keptUnowned) {
        // the record without an owner only goes once its text is kept aside for good
        const record = keptUnowned
        void record
          .then((durable) => (durable === true ? copy.keepUnowned() : leaveRecord()), leaveRecord)
          .then(() => {
            tellTakesIn()
            void takeTyped()
          })
      } else {
        void storeHeld(() => copy.keepUnowned()).then(() => takeTyped())
      }
    } else {
      copy.schedule()
      if (holdTimer) void storeHeld()
      void takeTyped()
    }
    tellTakesIn()
    presence.resolve()
    authors.publish()
    authors.refresh()
    presence.sendCurrent()
  }

  /**
   * The announced agent changes among the ones that just arrived (hash to base), taken out of the
   * queue. Announcements whose change is here already, or did not come within the wait limit,
   * are dropped: that text was shown without a reveal.
   */
  function announcedChanges(arrived: readonly string[]): Map<string, readonly string[]> {
    const found = new Map<string, readonly string[]>()
    const now = Date.now()
    for (const hash of arrived) {
      const queued = agentChanges.get(hash)
      if (queued) found.set(hash, queued.base)
    }
    for (const [hash, queued] of agentChanges) {
      if (found.has(hash) || now - queued.at > WAIT_LIMIT_MS || (doc && A.hasHeads(doc, [hash])))
        agentChanges.delete(hash)
    }
    return found
  }

  function receiveSync(
    current: AmDoc,
    state: Automerge.SyncState,
    message: Uint8Array,
  ): [AmDoc, Automerge.SyncState] {
    try {
      const [next, nextState] = A.receiveSyncMessage(current, state, message)
      return [next, nextState]
    } catch (error) {
      if (isDuplicateSeq(error)) startOver()
      throw error
    }
  }

  function onSyncMessage(encoded: string): void {
    if (!doc || !syncState) return
    const before = doc
    // Slow on long pages: see "Known issues" in the README (automerge#1591).
    const [nextDoc, nextState] = receiveSync(doc, syncState, fromBase64(encoded))
    doc = nextDoc
    syncState = nextState
    // Empty while the first round of a new sync state runs. That says nothing about the server,
    // and without heads a new epoch could not tell the unsynced edits any more.
    // An acknowledgement alone can advance them: the stored copy needs them too, or a reload
    // takes edits the server has as unsynced, and a new epoch would apply them twice.
    let headsAdvanced = false
    if (nextState.sharedHeads.length > 0 && !sameHeads(nextState.sharedHeads, serverHeads)) {
      serverHeads = [...nextState.sharedHeads]
      headsAdvanced = true
    }
    const beforeHeads = A.getHeads(before)
    const afterHeads = A.getHeads(doc)
    if (!sameHeads(beforeHeads, afterHeads)) {
      const changes =
        patchesToChanges(A.diff(doc, beforeHeads, afterHeads)) ??
        diffText(before.content, doc.content)
      const newChanges = A.getChanges(before, doc).map((change) => A.decodeChange(change))
      const reveals = announcedChanges(newChanges.map((change) => change.hash))
      // colored at once when the new changes are all of one person; the server's answer follows
      authors.follow(changes, authors.authorOf(newChanges.map((change) => change.actor)))
      const after = doc
      emit(changes, () => writtenRanges(A, after, newChanges, changes, reveals))
      authors.publish()
      authors.scheduleRefetch()
      presence.resolve()
      copy.schedule()
    } else if (headsAdvanced) {
      copy.schedule()
    }
    updateUnsynced()
    flush()
  }

  /**
   * A page of this browser the server does not have yet: edits stay in its copy until the server
   * adopted it. Resolves true once the copy has the epoch and heads of the answer, false when the
   * session ended or the page was discarded.
   */
  function waitForServer(): Promise<boolean> {
    const hooks = options.localPages
    if (!hooks) {
      fail('This page is not on the server yet.')
      return Promise.resolve(false)
    }
    setStatus({ connection: 'local' })
    return new Promise<boolean>((resolve) => {
      let busy = false
      let again = false
      let unsubscribe: (() => void) | null = null
      const finish = (result: boolean) => {
        unsubscribe?.()
        checkLocal = null
        resolve(result)
      }
      const check = async (): Promise<void> => {
        if (busy) {
          again = true
          return
        }
        busy = true
        try {
          do {
            again = false
            if (closed) return finish(false)
            const record = await hooks.record(documentId)
            if (closed) return finish(false)
            if (!record || record.discarded) {
              copy.drop()
              fail(
                record
                  ? 'This page was discarded.'
                  : 'This page is not in this browser any more. Copy the text if you want to keep it.',
              )
              return finish(false)
            }
            if (localReadOnly && copy.claimed) {
              // the other tab closed: this one has the copy now
              localReadOnly = false
              readOnly = false
              setStatus({ readOnly: false, message: undefined })
            } else if (localReadOnly) {
              // what the other tab wrote meanwhile
              const other = await options.store.get(documentId)
              if (closed) return finish(false)
              if (other) await mergeStoredCopy(other)
              // asks for the copy again in a while
              copy.schedule()
            }
            if (record.renewTo) {
              if (copy.claimed) await renewLocal(record.renewTo, hooks)
            } else if (record.state === 'done' && record.epoch) {
              await adoptAnswer(record, hooks)
              return finish(true)
            }
          } while (again)
        } catch (error) {
          console.error('mkdocseditor: could not follow the registration of a new page', error)
        } finally {
          busy = false
        }
      }
      checkLocal = () => void check()
      unsubscribe = hooks.onChange(() => void check())
      void check()
    })
  }

  /**
   * The page registers again under a new id (`docs/stable-ids.md` section 7): its copy moves there
   * through this session, which holds it, before the record takes the new id.
   */
  async function renewLocal(newId: string, hooks: LocalPageHooks): Promise<void> {
    const claim = await options.store.claim(newId)
    if (!claim) return
    if (closed) {
      claim()
      return
    }
    const oldId = documentId
    documentId = newId
    epoch = placeholderEpoch(newId)
    const durable = await copy.moveTo(newId, claim)
    await hooks.completeRenew(oldId)
    // the record has the new id only now
    if (!durable) hooks.saved(newId, false)
    // the user went to another page meanwhile: its route stays
    if (!closed) options.onRenamed?.(newId)
  }

  /** The server adopted the page: its epoch and heads come into this copy, which then connects. */
  async function adoptAnswer(record: StagedPage, hooks: LocalPageHooks): Promise<void> {
    const heads = record.heads ?? []
    if (localReadOnly && !copy.claimed) {
      // Only a reader of the other tab's copy: what it has beyond the server's text is that tab's
      // to send (both would rebase it onto a newer epoch), so this one starts on the server's
      // document. It stays read-only until that is here.
      localReadOnly = false
      otherTabsCopy = true
      epoch = null
      serverHeads = []
      discardLocalEdits = true
      setStatus({ message: undefined })
      return
    }
    const usable = doc !== null && hooks.headsUsable(A, doc, heads)
    epoch = record.epoch ?? null
    serverHeads = usable ? heads : []
    headsUnusable = !usable
    if (localReadOnly) {
      // a registered page is edited like any other, also without the stored copy
      localReadOnly = false
      readOnly = false
      setStatus({ readOnly: false, message: undefined })
    }
    updateUnsynced()
    if (copy.claimed) {
      await copy.persist()
      await hooks.applied(documentId)
      adopting = true
    }
  }

  function shutdown(normal: boolean): void {
    closed = true
    if (flushTimer) clearTimeout(flushTimer)
    if (holdTimer) clearTimeout(holdTimer)
    if (leftTimer) clearTimeout(leftTimer)
    stopListening?.()
    presence.stop()
    authors.stop()
    copy.close()
    connection.stop(normal)
  }

  async function start(): Promise<void> {
    try {
      A = await options.automerge
    } catch (error) {
      fail('Could not load the editor.')
      console.error(error)
      return
    }
    await options.startAfter
    if (closed) return
    let stored: StoredCopy | undefined
    try {
      stored = await copy.open(documentId)
      const found = stored
      if (found && !closed) {
        await loadTwice(() => adoptStoredCopy(found))
        // the write tells whether the browser stores the page, which only it has
        if (!closed && isPlaceholderEpoch(epoch)) copy.schedule()
        else if (!closed) noteUnsent()
        void takeTyped()
      } else if (!stored && copy.claimed && !closed) {
        const record = await options.localPages?.record(documentId)
        const former = record && (await options.localPages?.formerCopy(record))
        if (former && !closed) {
          adoptStoredCopy(former)
          // under its id now
          copy.schedule()
        }
      } else if (!stored && !closed) {
        // another tab holds the copy: a page the server does not have yet is only there
        const other = await options.store.get(documentId)
        if (other && isPlaceholderEpoch(other.epoch) && !closed) {
          // its own actor: two live copies never share one
          adoptStoredCopy({ ...other, actorId: randomActorId() })
          localReadOnly = true
          readOnly = true
          setStatus({ readOnly: true, message: OTHER_TAB_MESSAGE })
        }
      }
    } catch (error) {
      console.error('mkdocseditor: could not load the local copy', error)
      const record = await options.localPages?.record(documentId).catch((failure: unknown) => {
        console.warn('mkdocseditor: could not read the record of a page', failure)
        return undefined
      })
      // the server does not have it: it would only say that there is no such page
      if (!closed && record && record.state !== 'done') {
        fail(UNREADABLE_MESSAGE)
        return
      }
      // it was read, but cannot be loaded: nothing is written over it before it is kept
      if (stored && !doc && !closed) {
        if (await keepDamaged(stored)) noteUnsent()
        else copy.giveUp()
      }
    }
    if (closed) return
    // the holder may give it up soon (a session in the background), or it can be read again:
    // without the server, the text is only there
    if (!doc && !copy.claimed) copy.schedule()
    copy.watchPage()
    if (isPlaceholderEpoch(epoch) && !(await waitForServer())) return
    // a timer would run late in the background
    await connection.start({ onHidden: flush })
  }

  const stopListening = options.leftText?.onAnnounced((id) => takeLeft(id))
  void start()

  return {
    status,
    peers: presence.peers,
    ghosts: presence.ghosts,
    presenceKnown: presence.known,
    lastPositionOf: presence.lastPositionOf,
    authorship: authors.authorship,
    me,
    ready,
    released: copy.released,
    getText: text,
    sharedRevision: () => (serverHeads.length > 0 ? [...serverHeads].sort().join('.') : null),
    // the link is an edit itself
    linkSource: () => (epoch ? { documentId, actorId: nextActorId ?? actorId } : null),
    applyLocalChanges(changes) {
      if (!doc || changes.length === 0) return
      if (readOnly || status.value.connection === 'closed') return
      if (editedAt === undefined || !status.value.unsynced) editedAt = options.pathOf?.(documentId)
      typedAt = actorTypedAt = Date.now()
      takeNextActor()
      doc = A.change(doc, (d) => {
        for (const c of changes) A.splice(d, ['content'], c.from, c.to - c.from, c.insert)
      })
      authors.follow(changes, me.value?.username ?? null)
      authors.publish()
      updateUnsynced()
      scheduleFlush()
      copy.schedule()
      presence.onLocalEdit()
      connection.check(false)
    },
    setLocalSelections: presence.setLocalSelections,
    setLocalViewport: presence.setLocalViewport,
    setLocalColor: presence.setLocalColor,
    onRemoteChanges(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      if (closed) return
      flush()
      listeners.clear()
      shutdown(true)
    },
  }
}
