import {
  movedSafely,
  moveKeptCopies,
  parseRefusedCopyId,
  refusedCopyId,
  typedCopyId,
  typedCopyOf,
} from './offlineStore'
import type { OfflineStore, StoredCopy } from './offlineStore'

export interface StoredCopyOptions {
  store: OfflineStore
  /** Records without an owner, to look in when `store` has none for a document. */
  unowned?: OfflineStore
  persistMs: number
  /** How often to try again for a claim that another tab held; see `retryClaim`. */
  retryClaimMs: number
  /** The current id of the document. */
  documentId: () => string
  /** The current copy, or null while there is nothing to persist. */
  snapshot: () => Pick<
    StoredCopy,
    | 'epoch'
    | 'actorId'
    | 'bytes'
    | 'serverHeads'
    | 'readOnly'
    | 'serverHeadsUnusable'
    | 'path'
    | 'typedAt'
    | 'actorTypedAt'
  > | null
  /**
   * A claim that another tab held came through. The session takes in what the record holds; if
   * it returns false, the record stays as it is and this tab keeps working without it.
   */
  onLateClaim: (existing: StoredCopy | undefined) => boolean | Promise<boolean>
  /** The session has the claim that came late, after `onLateClaim`. */
  onClaimed?: () => void
  /** The user is back at this tab. */
  onVisible?: () => void
  /** Whether the session has no document yet: then it asks for the claim more often. */
  waiting?: () => boolean
  /** The copy was written; `durable` when it outlives this tab (see `OfflineStore.put`). */
  onPersisted?: (durable: boolean) => void
  /** Whether the session has edits the server does not have. */
  unsynced?: () => boolean
  /** What the user has to know about the copy changed. */
  onStorage?: (storage: CopyStorage) => void
  /**
   * The copies beside the record changed: the session or its tab ends and leaves its edits there,
   * or some are gone because their edits are in the record, or on the server.
   */
  onTexts?: () => void
}

export interface CopyStorage {
  /** There is a record that cannot be read: it stays as it is, and this session works without. */
  unreadable: boolean
  /** Edits outlive this tab. */
  durable: boolean
}

/** How often a session without a document asks for a claim: the text may only be in that copy. */
const WAITING_CLAIM_MS = 500

/** How often a copy that did not fit on the disk is written again, while other records wait for it. */
const FULL_DISK_RETRY_MS = 30_000

/**
 * Keeps the persisted copy of a session's document: holds the claim on its record, writes
 * changes shortly after they happen, and right away when the page is hidden or closed.
 */
export function createStoredCopy(options: StoredCopyOptions) {
  let release: (() => void) | null = null
  let resolveReleased!: () => void
  const released = new Promise<void>((resolve) => (resolveReleased = resolve))
  /** Id under which the copy is persisted: the old one until `moveTo`, for a page's new id. */
  let storedId = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  let fullDiskTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let claiming = false
  let lastClaimAt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  /** A record without an owner in use, until the server tells whose it is. */
  let unowned: { id: string; release: () => void } | null = null
  /** The record could not be read: nothing is written over it. */
  let unreadable = false
  /** Whether the last write outlives this tab; until there is one, it is expected to. */
  let lastDurable = true
  /** Where edits go meanwhile (`typedCopyId`), so that closing the tab does not lose them. */
  let asideId: string | null = null
  let asideDurable = false
  /** The claims on it, and on the one before, tell other tabs that this one still has the edits. */
  const asideClaims = new Map<string, Promise<(() => void) | null>>()
  /**
   * Records whose edits are in this copy: the one it was moved from while the disk was full, the
   * one of an earlier actor, and what earlier sessions typed beside it. They go once the copy is
   * stored; of the latter only the version that was read (its `savedAt`), as the tab that typed it
   * may still be open.
   */
  const leftIds = new Map<string, number | null>()
  /** How often in a row the claim was not free. */
  let refusals = 0
  /** The last try to claim the record failed: the ones after it fail the same way, unlogged. */
  let claimFailed = false
  let told: CopyStorage = { unreadable: false, durable: true }

  function tellStorage(): void {
    const next = { unreadable, durable: release ? lastDurable : asideDurable }
    if (next.unreadable === told.unreadable && next.durable === told.durable) return
    told = next
    options.onStorage?.(next)
  }

  /** Writes the copy; resolves to whether it outlives this tab, null when nothing was written. */
  async function persist(): Promise<boolean | null> {
    if (!release) {
      await persistAside()
      return null
    }
    const copy = options.snapshot()
    if (!copy) return null
    // what comes in while this writes is not in it
    const inCopy = new Map(leftIds)
    const durable = await options.store.put({ ...copy, documentId: storedId, savedAt: Date.now() })
    lastDurable = durable
    tellStorage()
    options.onPersisted?.(durable)
    if (movedSafely(options.store, durable)) await dropLeftovers(inCopy)
    else if (inCopy.size > 0) writeAgainLater()
    return durable
  }

  /**
   * The copy did not fit on the disk, so records whose edits are in it stay. After a new epoch they
   * would look like edits it lacks.
   */
  function writeAgainLater(): void {
    if (closed) return
    fullDiskTimer ??= setTimeout(() => {
      fullDiskTimer = null
      persistSoon()
    }, FULL_DISK_RETRY_MS)
  }

  /**
   * Keeps the edits of a session without the claim, until the server has them: the record cannot be
   * read, or another tab has it, which does not know them.
   */
  async function persistAside(): Promise<void> {
    const unsynced = options.unsynced?.() === true
    if (!unsynced && asideId === null) return
    const copy = options.snapshot()
    if (!copy) return
    if (!unsynced) return dropLeftovers()
    const id = typedCopyId(options.documentId(), copy.actorId)
    if (asideId !== null && asideId !== id) leftIds.set(asideId, null)
    asideId = id
    claimAside(id)
    asideDurable = await options.store.put({ ...copy, documentId: id, savedAt: Date.now() })
    tellStorage()
    if (!movedSafely(options.store, asideDurable)) return
    for (const [left, savedAt] of [...leftIds]) {
      leftIds.delete(left)
      if (left !== asideId) await remove(left, savedAt)
    }
  }

  /** Asks for the claim on `id`; writing does not wait for it, as the tab may be about to end. */
  function claimAside(id: string): void {
    if (asideClaims.has(id)) return
    const claim = options.store.claim(id).catch((error: unknown) => {
      // another tab can take the edits in while this one still has them
      console.warn(`mkdocseditor: could not claim the local copy ${id}`, error)
      return null
    })
    asideClaims.set(id, claim)
  }

  /** Other tabs can take in what this one typed there: it does not have it any more. */
  function leaveAside(id: string): void {
    void asideClaims.get(id)?.then((release) => release?.())
    asideClaims.delete(id)
  }

  /** The edits are in the record of the page, or on the server: other records of them go. */
  async function dropLeftovers(left: ReadonlyMap<string, number | null> = leftIds): Promise<void> {
    const ids = new Map(left)
    for (const [id, savedAt] of ids) if (leftIds.get(id) === savedAt) leftIds.delete(id)
    if (asideId !== null) ids.set(asideId, null)
    asideId = null
    asideDurable = false
    tellStorage()
    ids.delete(storedId)
    for (const [id, savedAt] of ids) await remove(id, savedAt)
    if (ids.size > 0) options.onTexts?.()
  }

  async function remove(id: string, savedAt: number | null = null): Promise<void> {
    try {
      if (savedAt === null) await options.store.delete(id)
      else await options.store.deleteVersion(id, savedAt)
    } catch (error) {
      console.warn(`mkdocseditor: could not clean up the local copy ${id}`, error)
    }
    if (id !== asideId) leaveAside(id)
  }

  /** `persist` for timers and listeners: a failure is logged, the next change writes again. */
  function persistSoon(): void {
    persist().catch((error: unknown) => {
      console.error('mkdocseditor: could not write the local copy', error)
    })
  }

  function persistPending(): void {
    if (!timer) return
    clearTimeout(timer)
    timer = null
    persistSoon()
  }

  /** The tab ends, maybe before the copy is written. A page that can come back keeps its edits. */
  function onPageHide(event: Event): void {
    persistPending()
    if ((event as PageTransitionEvent).persisted) return
    if (asideId !== null || (!release && options.unsynced?.() === true)) options.onTexts?.()
  }

  const claimEvery = () =>
    options.waiting?.() ? Math.min(WAITING_CLAIM_MS, options.retryClaimMs) : options.retryClaimMs

  /** Asks for the claim again in a while, until it comes through or the session ends. */
  function retryLater(): void {
    if (closed || release || retryTimer) return
    const wait = Math.max(0, lastClaimAt + claimEvery() - Date.now())
    retryTimer = setTimeout(() => {
      retryTimer = null
      void retryClaim()
    }, wait)
  }

  /**
   * Another tab held the record when this session started, and without it edits here do not
   * survive a reload. The holder may be gone by now, so ask again: once changes are to be kept,
   * until the claim comes through. Its record can hold edits that are not here yet, which only the
   * late claim brings in.
   */
  async function retryClaim(): Promise<void> {
    if (closed || claiming || release) return
    if (Date.now() - lastClaimAt < claimEvery()) {
      retryLater()
      return
    }
    claiming = true
    lastClaimAt = Date.now()
    // a record the session refuses (another lineage) stays as it is: no point in asking again
    let askAgain = true
    try {
      const id = options.documentId()
      const claim = await options.store.claim(id)
      if (!claim) {
        claimFailed = false
        // Another tab works with the record, so it can be read, and that tab sends what it holds.
        // Not at the first refusal: a tab that only tries to read it holds it for a moment too.
        refusals += 1
        if (refusals > 1 && unreadable) {
          unreadable = false
          tellStorage()
        }
        return
      }
      refusals = 0
      let taken = false
      try {
        // a copy that cannot be read may be readable the next time: nothing is written over it
        const existing = closed ? undefined : await readRecord(id)
        askAgain = false
        // An older version's record has edits of an actor only the server can tell the owner of:
        // a session that has the server's text already leaves it for the next start.
        if (unowned && options.waiting?.() !== true) {
          unreadable = true
          // that start may be in another tab
          askAgain = true
        } else taken = !closed && (await options.onLateClaim(existing)) && !closed
      } catch (error) {
        unreadable = true
        askAgain = true
        throw error
      } finally {
        if (!taken) {
          claim()
          leaveUnowned()
        }
        tellStorage()
      }
      claimFailed = false
      if (!taken) return
      storedId = id
      release = claim
      unreadable = false
      tellStorage()
      schedule()
      options.onClaimed?.()
    } catch (error) {
      if (!claimFailed) console.error('mkdocseditor: could not claim the local copy', error)
      claimFailed = true
    } finally {
      claiming = false
      if (askAgain) retryLater()
    }
  }

  function schedule(): void {
    if (!release) void retryClaim()
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      persistSoon()
    }, options.persistMs)
  }

  async function openUnowned(id: string): Promise<StoredCopy | undefined> {
    const claim = await options.unowned?.claim(id)
    if (!claim) return undefined
    let copy: StoredCopy | undefined
    try {
      copy = closed ? undefined : await options.unowned?.get(id, true)
    } finally {
      if (!copy) claim()
    }
    if (copy) unowned = { id, release: claim }
    return copy
  }

  function leaveUnowned(): void {
    unowned?.release()
    unowned = null
  }

  /** The record of `id`, or the one without an owner; rejects when they cannot be read. */
  async function readRecord(id: string): Promise<StoredCopy | undefined> {
    return (await options.store.get(id, true)) ?? (await openUnowned(id))
  }

  /** Works on without the record, which stays as it is. */
  function giveUp(): void {
    release?.()
    release = null
    unreadable = true
    tellStorage()
  }

  const onVisibility = () => {
    if (globalThis.document?.visibilityState === 'visible') options.onVisible?.()
    else persistPending()
  }

  return {
    persist,
    /** Resolves once the copy was given up, by `close` or `drop`. */
    released,
    get claimed(): boolean {
      return release !== null
    },
    /**
     * Claims the record of `id` and returns what it holds (nothing if another tab owns it).
     * Rejects without the claim when the record cannot be read, so that nothing is written over it.
     */
    async open(id: string): Promise<StoredCopy | undefined> {
      storedId = id
      lastClaimAt = Date.now()
      let claim: (() => void) | null
      try {
        claim = await options.store.claim(id)
      } catch (error) {
        // like a record that cannot be read: what is typed goes beside it
        giveUp()
        throw error
      }
      if (closed) {
        claim?.()
        return undefined
      }
      release = claim
      if (!release) {
        tellStorage()
        return undefined
      }
      try {
        return await readRecord(id)
      } catch (error) {
        giveUp()
        throw error
      }
    },
    giveUp,
    /**
     * What other sessions of this account typed without the record: they could not read it, or
     * another tab had it. After its edits came into the session, `include` lets such a copy go with
     * the next write. A tab that is still open sends its edits itself, and would do so again after a
     * new epoch: `open` tells of those.
     */
    async typedCopies(): Promise<{ copies: StoredCopy[]; open: boolean }> {
      const id = options.documentId()
      const copies: StoredCopy[] = []
      let open = false
      for (const key of await options.store.keptKeys()) {
        if (key === asideId || typedCopyOf(key) !== id) continue
        if (await options.store.isClaimed(key)) {
          open = true
          continue
        }
        const copy = await options.store.get(key, true)
        if (copy && leftIds.get(key) !== copy.savedAt) copies.push({ ...copy, documentId: key })
      }
      return { copies, open }
    },
    include({ documentId: key, savedAt }: StoredCopy): void {
      leftIds.set(key, savedAt)
    },
    /**
     * Moves the copy of a new page to `newId`, the id it registers again under, whose claim is
     * `claim`. The copy is written under the new id before the old record goes, so a crash leaves
     * two copies, never none. On a full disk the old record stays until the new one is stored.
     * Resolves to whether the copy outlives this tab.
     */
    async moveTo(newId: string, claim: () => void): Promise<boolean> {
      const oldId = storedId
      storedId = newId
      const durable = await persist()
      try {
        // its copies set aside move along, or "Kept copies" would not find them any more. Before
        // the old record goes, so that a crash in between leaves a sign of what is not done yet
        await moveKeptCopies(options.store, oldId, newId)
        if (durable !== null && movedSafely(options.store, durable))
          await options.store.delete(oldId)
        else if (durable === false) {
          leftIds.set(oldId, null)
          writeAgainLater()
        }
      } catch (error) {
        // the copy is under the new id already: the claims follow it all the same
        console.warn(`mkdocseditor: could not clean up the local copies of ${oldId}`, error)
      }
      if (closed) {
        claim()
        return durable !== false
      }
      const previous = release
      release = claim
      previous?.()
      return durable !== false
    },
    schedule,
    /** The copy from `open` is a record without an owner, and the server has not answered yet. */
    get isUnowned(): boolean {
      return unowned !== null
    },
    /** The server accepts the actor of the record: it becomes a copy of this account. */
    async keepUnowned(): Promise<void> {
      const record = unowned
      if (!record) return
      unowned = null
      try {
        const durable = await persist()
        if (durable !== null && movedSafely(options.store, durable))
          await options.unowned?.delete(record.id)
      } catch (error) {
        // the copy works on; the record without an owner stays for the next start
        console.warn(`mkdocseditor: could not take over the local copy ${record.id}`, error)
      } finally {
        record.release()
      }
    },
    /** The record belongs to someone else: it stays where it is for its owner. */
    leaveUnowned,
    /**
     * Keeps the current copy out of the way, for edits the server will not take. Resolves to
     * whether it outlives this tab (see `OfflineStore.put`), null when there was nothing to keep.
     * The snapshot is taken at the call; `snapshot` replaces it (a record without an owner, whose
     * snapshot the session does not give).
     */
    async setAside(
      snapshot: ReturnType<StoredCopyOptions['snapshot']> = options.snapshot(),
    ): Promise<boolean | null> {
      const copy = snapshot
      if (!copy) return null
      // the same edits as in the copy beside the record: that one goes only once these are stored
      const typed = asideId
      const same =
        typed !== null &&
        parseRefusedCopyId(typed)?.actorId ===
          parseRefusedCopyId(typedCopyId(storedId, copy.actorId))?.actorId
      if (same) {
        asideId = null
        asideDurable = false
      }
      const durable = await options.store.put({
        ...copy,
        documentId: refusedCopyId(storedId, copy.actorId),
        savedAt: Date.now(),
      })
      if (same && movedSafely(options.store, durable) && asideId !== typed) await remove(typed)
      return durable
    },
    watchPage(): void {
      globalThis.addEventListener?.('pagehide', onPageHide)
      globalThis.addEventListener?.('beforeunload', persistPending)
      globalThis.document?.addEventListener('visibilitychange', onVisibility)
    },
    /** Gives up the claim without writing the copy again: it was discarded. */
    drop(): void {
      closed = true
      if (timer) clearTimeout(timer)
      timer = null
      if (fullDiskTimer) clearTimeout(fullDiskTimer)
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      release?.()
      release = null
      for (const id of asideClaims.keys()) leaveAside(id)
      resolveReleased()
    },
    /** Writes the copy one last time and gives up the claim. */
    close(): void {
      closed = true
      globalThis.removeEventListener?.('pagehide', onPageHide)
      globalThis.removeEventListener?.('beforeunload', persistPending)
      globalThis.document?.removeEventListener('visibilitychange', onVisibility)
      if (timer) clearTimeout(timer)
      timer = null
      if (fullDiskTimer) clearTimeout(fullDiskTimer)
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      void persist()
        .catch((error: unknown) => {
          console.error('mkdocseditor: could not write the local copy', error)
        })
        .finally(() => {
          for (const id of asideClaims.keys()) leaveAside(id)
          if (asideId !== null) options.onTexts?.()
          release?.()
          release = null
          unowned?.release()
          unowned = null
          resolveReleased()
        })
    },
  }
}
