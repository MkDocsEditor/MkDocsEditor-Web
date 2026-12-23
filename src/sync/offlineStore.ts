import { idbStore } from './idb'

/**
 * Persists local document copies, so edits survive reloads and offline periods.
 *
 * One record per document: the Automerge bytes, the actor id of this copy, the server epoch and
 * the heads the server is known to have. Only one tab at a time owns a document's record (see
 * `claim`), because two live copies must never share an actor id.
 *
 * A copy belongs to the account that made it (`accountStore`): the server binds its actor id to
 * that account, so nobody else can publish its edits. Records of older versions have no owner
 * yet (`unownedStore`).
 */
export interface StoredCopy {
  documentId: string
  epoch: string
  actorId: string
  /** Automerge `save()` of the local copy. */
  bytes: Uint8Array
  /** Heads of the last completed sync with the server. */
  serverHeads: string[]
  /** Last known answer of the server; the editor stays read-only until it says otherwise. */
  readOnly?: boolean
  /**
   * The server heads are not in this copy (a page created here whose document lacks the heads
   * the server adopted, which should not happen): the next connection takes the server's text as
   * the base of its rebase, so the local text survives as it is.
   */
  serverHeadsUnusable?: boolean
  /** The path the page had when its oldest unsynced edits were made: their links start there. */
  path?: string
  /** When the user typed the newest unsynced edit; missing when there is none, or not known. */
  typedAt?: number
  /**
   * When the user typed the newest edit of `actorId`, also when the server has it already; missing
   * in records of older versions.
   */
  actorTypedAt?: number
  /** For display and debugging. */
  savedAt: number
}

export interface OfflineStore {
  /**
   * Whether the store writes to the browser's storage at all. When it does and a `put` resolves to
   * false, an older record elsewhere is all that outlives the tab: `movedSafely`.
   */
  readonly persistent: boolean
  /**
   * Reads a copy. Undefined without one, and also when reading failed; `strict` rejects then, for
   * callers that must not take an error for a missing copy.
   */
  get(documentId: string, strict?: boolean): Promise<StoredCopy | undefined>
  /**
   * Writes a copy. Resolves to true when the record outlives this tab, false when it is only held
   * in memory (no IndexedDB, or it failed).
   */
  put(copy: StoredCopy): Promise<boolean>
  delete(documentId: string): Promise<void>
  /**
   * Deletes a copy only while it is the one written at `savedAt`: another tab may have written a
   * newer one since it was read.
   */
  deleteVersion(documentId: string, savedAt: number): Promise<void>
  /** Ids of all stored copies. */
  keys(): Promise<string[]>
  /** Ids of the copies set aside (`refusedCopyId`) in this store. */
  keptKeys(): Promise<string[]>
  /**
   * Claims the record of a document for this tab. Resolves to a release function, or null when
   * another tab holds it (this tab then works with an unpersisted copy).
   */
  claim(documentId: string): Promise<(() => void) | null>
  /** Whether a tab holds the claim, without taking it for a moment as `claim` does. */
  isClaimed(documentId: string): Promise<boolean>
}

/**
 * Whether the record a copy was moved from can go, by what the `put` under the new id said. On a
 * full disk the new copy is only in memory, so the old record stays.
 */
export function movedSafely(store: OfflineStore, durable: boolean): boolean {
  return durable || !store.persistent
}

export function memoryStore(): OfflineStore {
  const records = new Map<string, StoredCopy>()
  const claimed = new Set<string>()
  return {
    persistent: false,
    get: async (id) => records.get(id),
    put: async (copy) => {
      records.set(copy.documentId, { ...copy, bytes: copy.bytes.slice() })
      return false
    },
    delete: async (id) => {
      records.delete(id)
    },
    deleteVersion: async (id, savedAt) => {
      if (records.get(id)?.savedAt === savedAt) records.delete(id)
    },
    keys: async () => [...records.keys()],
    keptKeys: async () => [...records.keys()].filter((key) => key.startsWith(REFUSED_PREFIX)),
    claim: async (id) => {
      if (claimed.has(id)) return null
      claimed.add(id)
      return () => claimed.delete(id)
    },
    isClaimed: async (id) => claimed.has(id),
  }
}

const ACCOUNT_PREFIX = 'account:'
const REFUSED_PREFIX = 'refused:'
const TYPED_SUFFIX = '.typed'

/**
 * Where a copy goes that was set aside: its actor was refused, or a new epoch could not take in
 * its edits. The page shows it under "Kept copies" until the user discards it.
 */
export function refusedCopyId(documentId: string, actorId: string): string {
  return `${REFUSED_PREFIX}${actorId}:${documentId}`
}

/**
 * Where a session keeps its edits while it does not have the record of the page: another tab has it,
 * or it cannot be read. "Kept copies" shows it too, but its key is its own: the session deletes it,
 * and never a copy it set aside for good.
 */
export function typedCopyId(documentId: string, actorId: string): string {
  return refusedCopyId(documentId, `${actorId}${TYPED_SUFFIX}`)
}

/** The document whose `typedCopyId` this is, or null for any other id. */
export function typedCopyOf(key: string): string | null {
  const parsed = parseRefusedCopyId(key)
  return parsed?.actorId.endsWith(TYPED_SUFFIX) ? parsed.documentId : null
}

/** The actor (with the suffix of `typedCopyId`) and document of an id of a copy set aside, or null for any other id. */
export function parseRefusedCopyId(id: string): { actorId: string; documentId: string } | null {
  if (!id.startsWith(REFUSED_PREFIX)) return null
  // the actor id has no colon, so the first one ends it; the document id may have colons itself
  const rest = id.slice(REFUSED_PREFIX.length)
  const colon = rest.indexOf(':')
  return colon < 0 ? null : { actorId: rest.slice(0, colon), documentId: rest.slice(colon + 1) }
}

/**
 * Moves the copies of `oldId` set aside in `store` to `newId`, when a new page gets another
 * id, so they stay with the page. Each is written under the new id before the old record goes.
 */
export async function moveKeptCopies(
  store: OfflineStore,
  oldId: string,
  newId: string,
): Promise<void> {
  if (oldId === newId) return
  for (const key of await store.keptKeys()) {
    const parsed = parseRefusedCopyId(key)
    if (parsed?.documentId !== oldId) continue
    const copy = await store.get(key)
    if (!copy) continue
    const durable = await store.put({
      ...copy,
      documentId: refusedCopyId(newId, parsed.actorId),
    })
    if (movedSafely(store, durable)) await store.delete(key)
  }
}

/** A copy that was set aside (`refusedCopyId`), under its key in the raw store. */
export interface KeptCopy {
  /** The key in the raw store, for `delete`. */
  key: string
  actorId: string
  savedAt: number
  bytes: Uint8Array
  epoch: string
  /** A session wrote it beside the record (`typedCopyId`), for a later one to take in. */
  typed: boolean
}

/**
 * The copies of `documentId` set aside for `account` (null: a server without login), from the
 * raw store, which holds the records of all accounts. The newest first.
 */
export async function keptCopies(
  raw: OfflineStore,
  account: string | null,
  documentId: string,
): Promise<KeptCopy[]> {
  const prefix = account === null ? '' : `${ACCOUNT_PREFIX}${encodeURIComponent(account)}:`
  const kept: KeptCopy[] = []
  for (const key of await raw.keys()) {
    if (!key.startsWith(prefix)) continue
    const parsed = parseRefusedCopyId(key.slice(prefix.length))
    if (parsed?.documentId !== documentId) continue
    const copy = await raw.get(key)
    if (!copy) continue
    const { savedAt, bytes, epoch } = copy
    const typed = parsed.actorId.endsWith(TYPED_SUFFIX)
    kept.push({ key, actorId: parsed.actorId, savedAt, bytes, epoch, typed })
  }
  return kept.sort((a, b) => b.savedAt - a.savedAt)
}

/** The copies of one account: their keys and claims are separate from all other accounts. */
export function accountStore(inner: OfflineStore, accountId: string): OfflineStore {
  const prefix = `${ACCOUNT_PREFIX}${encodeURIComponent(accountId)}:`
  return {
    persistent: inner.persistent,
    get: async (id, strict) => {
      const copy = await inner.get(prefix + id, strict)
      return copy && { ...copy, documentId: id }
    },
    put: (copy) => inner.put({ ...copy, documentId: prefix + copy.documentId }),
    delete: (id) => inner.delete(prefix + id),
    deleteVersion: (id, savedAt) => inner.deleteVersion(prefix + id, savedAt),
    keys: async () =>
      (await inner.keys())
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .filter((id) => !id.startsWith(REFUSED_PREFIX)),
    keptKeys: async () =>
      (await inner.keys())
        .filter((key) => key.startsWith(prefix + REFUSED_PREFIX))
        .map((key) => key.slice(prefix.length)),
    claim: (id) => inner.claim(prefix + id),
    isClaimed: (id) => inner.isClaimed(prefix + id),
  }
}

/** The records without an owner, under the plain document id. */
export function unownedStore(inner: OfflineStore): OfflineStore {
  return {
    ...inner,
    keys: async () =>
      (await inner.keys()).filter(
        (key) => !key.startsWith(ACCOUNT_PREFIX) && !key.startsWith(REFUSED_PREFIX),
      ),
    keptKeys: async () => (await inner.keys()).filter((key) => key.startsWith(REFUSED_PREFIX)),
  }
}

const DB_NAME = 'mkdocseditor'
const STORE = 'documents'
const lockName = (id: string) => `mkdocseditor-doc-${id}`

/**
 * IndexedDB store; falls back to memory when IndexedDB is unavailable (private mode) or a write
 * fails. A record in memory is newer than one in IndexedDB under the same id: a successful write
 * removes it from memory again.
 */
export function indexedDbStore(): OfflineStore {
  const withStore = idbStore(DB_NAME, STORE, (database) =>
    database.createObjectStore(STORE, { keyPath: 'documentId' }),
  )
  const fallback = memoryStore()
  let writes = 0
  /** Which write the copy in memory is from: one can fail while an older one is still under way. */
  const inMemory = new Map<string, number>()

  async function keys(): Promise<string[]> {
    try {
      const stored = (await withStore('readonly', (s) => s.getAllKeys())) as string[]
      return [...new Set([...stored, ...(await fallback.keys())])]
    } catch (error) {
      console.warn('mkdocseditor: could not list the local copies, using memory', error)
      return fallback.keys()
    }
  }

  return {
    persistent: true,
    async get(id, strict) {
      // a write that failed went to memory, also while reading works
      const unstored = await fallback.get(id)
      if (unstored) return unstored
      try {
        return (await withStore('readonly', (s) => s.get(id))) as StoredCopy | undefined
      } catch (error) {
        if (strict) throw error
        console.warn('mkdocseditor: could not read a local copy, using memory', error)
        return fallback.get(id)
      }
    },
    async put(copy) {
      const id = copy.documentId
      const write = ++writes
      try {
        await withStore('readwrite', (s) => s.put(copy))
      } catch (error) {
        console.warn('mkdocseditor: could not store a local copy, keeping it in memory', error)
        inMemory.set(id, write)
        await fallback.put(copy)
        return false
      }
      if ((inMemory.get(id) ?? 0) > write) return false
      inMemory.delete(id)
      await fallback.delete(id)
      return true
    },
    async delete(id) {
      inMemory.delete(id)
      await fallback.delete(id)
      try {
        await withStore('readwrite', (s) => s.delete(id))
      } catch (error) {
        console.warn('mkdocseditor: could not delete a local copy', error)
        throw error
      }
    },
    async deleteVersion(id, savedAt) {
      await fallback.deleteVersion(id, savedAt)
      await withStore('readwrite', (s) => {
        const read = s.get(id) as IDBRequest<StoredCopy | undefined>
        // in the same transaction, so that no other tab writes in between
        read.addEventListener('success', () => {
          if (read.result?.savedAt === savedAt) s.delete(id)
        })
        return read
      })
    },
    keys,
    keptKeys: async () => (await keys()).filter((key) => key.startsWith(REFUSED_PREFIX)),
    async claim(id) {
      const locks = (globalThis.navigator as Navigator | undefined)?.locks
      if (!locks) return fallback.claim(id)
      return new Promise((resolve, reject) => {
        locks
          .request(lockName(id), { ifAvailable: true }, (lock) => {
            if (!lock) {
              resolve(null)
              return
            }
            // Hold the lock until released.
            return new Promise<void>((release) => resolve(() => release()))
          })
          // refused by the browser: the caller must not wait for it forever
          .catch(reject)
      })
    },
    async isClaimed(id) {
      const locks = (globalThis.navigator as Navigator | undefined)?.locks
      if (!locks) return fallback.isClaimed(id)
      const { held } = await locks.query()
      return held?.some(({ name }) => name === lockName(id)) === true
    },
  }
}

let defaultStore: OfflineStore | null = null

export function getOfflineStore(): OfflineStore {
  defaultStore ??= typeof indexedDB === 'undefined' ? memoryStore() : indexedDbStore()
  return defaultStore
}
