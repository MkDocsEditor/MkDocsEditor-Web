import { moveKeptCopies, refusedCopyId } from './offlineStore'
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
    'epoch' | 'actorId' | 'bytes' | 'serverHeads' | 'readOnly' | 'serverHeadsUnusable'
  > | null
  /**
   * A claim that another tab held came through. The session takes in what the record holds; if
   * it returns false, the record stays as it is and this tab keeps working without it.
   */
  onLateClaim: (existing: StoredCopy | undefined) => boolean
  /** Whether the session has no document yet: then it asks for the claim more often. */
  waiting?: () => boolean
  /** The copy was written; `durable` when it outlives this tab (see `OfflineStore.put`). */
  onPersisted?: (durable: boolean) => void
}

/** How often a session without a document asks for a claim: the text may only be in that copy. */
const WAITING_CLAIM_MS = 500

/**
 * Keeps the persisted copy of a session's document: holds the claim on its record, writes
 * changes shortly after they happen, and right away when the page is hidden or closed.
 */
export function createStoredCopy(options: StoredCopyOptions) {
  let release: (() => void) | null = null
  let resolveReleased!: () => void
  const released = new Promise<void>((resolve) => (resolveReleased = resolve))
  /** Id under which the copy is persisted; stays the old id while a rename cannot take over. */
  let storedId = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let claiming = false
  let lastClaimAt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  /** A record without an owner in use, until the server tells whose it is. */
  let unowned: { id: string; release: () => void } | null = null

  async function persist(): Promise<void> {
    if (!release) return
    const copy = options.snapshot()
    if (!copy) return
    const durable = await options.store.put({ ...copy, documentId: storedId, savedAt: Date.now() })
    options.onPersisted?.(durable)
  }

  function persistPending(): void {
    if (!timer) return
    clearTimeout(timer)
    timer = null
    void persist()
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
   * Another tab held the record when this session started (or the tree's rescue of moved copies
   * held it for a moment), and without it edits here do not survive a reload. The holder may be
   * gone by now, so ask again: once changes are to be kept, until the claim comes through. Its
   * record can hold edits that are not here yet, which only the late claim brings in.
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
      if (!claim) return
      let taken = false
      try {
        // a copy that cannot be read may be readable the next time: nothing is written over it
        const existing = closed ? undefined : await options.store.get(id, true)
        askAgain = false
        taken = !closed && options.onLateClaim(existing)
      } finally {
        if (!taken) claim()
      }
      if (!taken) return
      storedId = id
      release = claim
      schedule()
    } catch (error) {
      console.error('mkdocseditor: could not claim the local copy', error)
    } finally {
      claiming = false
      if (askAgain) retryLater()
    }
  }

  function schedule(): void {
    if (!release) {
      void retryClaim()
      return
    }
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      void persist()
    }, options.persistMs)
  }

  async function openUnowned(id: string): Promise<StoredCopy | undefined> {
    const claim = await options.unowned?.claim(id)
    if (!claim) return undefined
    const copy = closed ? undefined : await options.unowned?.get(id)
    if (!copy) {
      claim()
      return undefined
    }
    unowned = { id, release: claim }
    return copy
  }

  const onHidden = () => {
    if (globalThis.document?.visibilityState !== 'visible') persistPending()
  }

  return {
    persist,
    /** Resolves once the copy was given up, by `close` or `drop`. */
    released,
    get claimed(): boolean {
      return release !== null
    },
    isStoredAs(id: string): boolean {
      return release !== null && storedId === id
    },
    /**
     * Claims the record of `id` and returns what it holds (nothing if another tab owns it).
     * Rejects without the claim when the record cannot be read, so that nothing is written over it.
     */
    async open(id: string): Promise<StoredCopy | undefined> {
      storedId = id
      lastClaimAt = Date.now()
      const claim = await options.store.claim(id)
      if (closed) {
        claim?.()
        return undefined
      }
      release = claim
      if (!release) return undefined
      try {
        return (await options.store.get(id, true)) ?? (await openUnowned(id))
      } catch (error) {
        release?.()
        release = null
        throw error
      }
    },
    /**
     * Moves the copy to `newId`, whose claim is `claim`. The copy is written under the new id
     * before the old record goes, so a crash leaves two copies, never none.
     */
    async moveTo(newId: string, claim: () => void): Promise<void> {
      const oldId = storedId
      storedId = newId
      await persist()
      try {
        // its copies set aside move along, or "Kept copies" would not find them any more. Before
        // the old record goes, so that a crash in between leaves a sign of what is not done yet
        await moveKeptCopies(options.store, oldId, newId)
        await options.store.delete(oldId)
      } catch (error) {
        // the copy is under the new id already: the claims follow it all the same
        console.warn(`mkdocseditor: could not clean up the local copies of ${oldId}`, error)
      }
      if (closed) {
        claim()
        return
      }
      const previous = release
      release = claim
      previous?.()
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
        await persist()
        await options.unowned?.delete(record.id)
      } finally {
        record.release()
      }
    },
    /** The record belongs to someone else: it stays where it is for its owner. */
    leaveUnowned(): void {
      unowned?.release()
      unowned = null
    },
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
      return options.store.put({
        ...copy,
        documentId: refusedCopyId(storedId, copy.actorId),
        savedAt: Date.now(),
      })
    },
    watchPage(): void {
      globalThis.addEventListener?.('pagehide', persistPending)
      globalThis.addEventListener?.('beforeunload', persistPending)
      globalThis.document?.addEventListener('visibilitychange', onHidden)
    },
    /** Gives up the claim without writing the copy again: it was discarded. */
    drop(): void {
      closed = true
      if (timer) clearTimeout(timer)
      timer = null
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      release?.()
      release = null
      resolveReleased()
    },
    /** Writes the copy one last time and gives up the claim. */
    close(): void {
      closed = true
      globalThis.removeEventListener?.('pagehide', persistPending)
      globalThis.removeEventListener?.('beforeunload', persistPending)
      globalThis.document?.removeEventListener('visibilitychange', onHidden)
      if (timer) clearTimeout(timer)
      timer = null
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      void persist().finally(() => {
        release?.()
        release = null
        unowned?.release()
        unowned = null
        resolveReleased()
      })
    },
  }
}
